/* ==========================================================================
 * SayScript — background service worker (MV3, module entry point).
 *
 * Wires the focused modules together:
 *   - store         — in-memory state + chrome.storage persistence + GM values
 *   - matching      — which scripts apply to a URL
 *   - registration  — chrome.userScripts (un)registration
 *   - badge         — per-tab badge counts
 *   - gm-bridge     — GM_* messages + CORS-free fetch
 *   - ws-client     — WebSocket to the PHP server
 *   - script-updates — @updateURL/@downloadURL checks + installs
 *   - app-update    — self-update of SayScript (server + extension)
 *   - sources       — tokens for scripts in private GitHub repositories
 *   - subscriptions — a source's repository as a catalog (browse/install)
 *
 * This file owns the message routers, the dashboard/popup control API, the tab
 * badge listeners, and boot.
 * ======================================================================== */

import { state, loadState, persistEnabled } from './store.js';
import { scriptsForUrl } from './matching.js';
import { syncRegistrations, applyOneRegistration } from './registration.js';
import { updateTabBadge, updateBadge } from './badge.js';
import { handleGmMessage } from './gm-bridge.js';
import { connect } from './ws-client.js';
import { checkScriptUpdates, applyScriptUpdates, loadScriptUpdates } from './script-updates.js';
import {
  checkAppUpdate, applyAppUpdate, getAppStatus, getUpdateSettings, setUpdateSettings,
  finishAppUpdateReload,
} from './app-update.js';
import { listSources, saveSource, deleteSource, testSource, expiringSources } from './sources.js';
import { scanSource, sourceCatalog, catalogSummary, installFromSource, setIgnored } from './subscriptions.js';

/* -------------------------- message routers ------------------------------ */

// GM bridge messages from the USER_SCRIPT world DO NOT arrive on
// chrome.runtime.onMessage — the userScripts messaging API dispatches them to
// a dedicated channel: chrome.runtime.onUserScriptMessage. This is what makes
// GM_xmlhttpRequest (CORS-free fetch), GM_setValue, etc. work.
function gmListener(msg, sender, sendResponse) {
  if (!msg || !msg.__sayscript) return false;
  handleGmMessage(msg)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
  return true; // async
}

if (chrome.runtime.onUserScriptMessage) {
  chrome.runtime.onUserScriptMessage.addListener(gmListener);
} else {
  console.error('[SayScript] chrome.runtime.onUserScriptMessage is unavailable — ' +
    'GM_* messaging (GM_xmlhttpRequest, GM_setValue, …) cannot work. Update Chrome to 120+.');
}

// Control messages from the dashboard / options page arrive on onMessage.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.__ms_control) {
    handleControl(msg)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
    return true;
  }
});

async function handleControl(msg) {
  switch (msg.action) {
    case 'get_status':
      return {
        connected: state.connected,
        count: state.scripts.size,
        enabled: state.enabled,
      };
    case 'set_enabled':
      state.enabled[msg.filename] = !!msg.value;
      await persistEnabled();
      // Incremental: (un)register just THIS script — O(1), near-instant —
      // instead of rebuilding all registrations (O(n), 1-3s for hundreds).
      await applyOneRegistration(msg.filename, !!msg.value);
      return { enabled: state.enabled };
    case 'set_enabled_bulk':
      // msg.map: { filename: bool } — applied in one pass + a single resync.
      for (const [fn, val] of Object.entries(msg.map || {})) {
        state.enabled[fn] = !!val;
      }
      await persistEnabled();
      await syncRegistrations();
      return { enabled: state.enabled };
    case 'get_active_scripts':
      // Scripts that apply to a given URL (for the toolbar popup).
      return { scripts: scriptsForUrl(msg.url || ''), connected: state.connected };
    case 'resync':
      await syncRegistrations();
      return true;

    /* ----- updates ----- */
    case 'updates_get_state':
      return {
        app: await getAppStatus(),
        scripts: await loadScriptUpdates(),
        settings: await getUpdateSettings(),
        sources: await listSources(),
      };
    case 'sources_list':
      return listSources();
    case 'sources_save': {
      const id = await saveSource(msg.source || {});
      // Validate a new/changed token straight away (also records its expiry).
      if (msg.source && typeof msg.source.token === 'string' && msg.source.token.trim()) await testSource(id);
      return { id, sources: await listSources() };
    }
    case 'sources_delete':
      await deleteSource(msg.id);
      return listSources();
    case 'catalog_scan':
      return scanSource(msg.id);
    case 'catalog_get':
      return sourceCatalog(msg.id);
    case 'catalog_summary':
      return catalogSummary();
    case 'catalog_install':
      return installFromSource(msg.id, msg.paths || []);
    case 'catalog_ignore':
      return setIgnored(msg.id, msg.path, !!msg.ignored);
    case 'sources_test':
      await testSource(msg.id);
      return listSources();
    case 'updates_set_settings': {
      const settings = await setUpdateSettings(msg.settings);
      await scheduleUpdateAlarm();
      return settings;
    }
    case 'scripts_update_check':
      return checkScriptUpdates(Array.isArray(msg.filenames) ? msg.filenames : undefined);
    case 'scripts_update_apply':
      return applyScriptUpdates(msg.filenames || [], { force: !!msg.force });
    case 'app_update_check':
      return checkAppUpdate();
    case 'app_update_apply':
      return applyAppUpdate();
    default:
      throw new Error('Unknown control action: ' + msg.action);
  }
}

/* -------------------------- badge tab listeners -------------------------- */

// Re-badge tabs as they navigate / become active.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' || changeInfo.url) {
    updateTabBadge(tabId, changeInfo.url || tab.url);
  }
});
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try { const tab = await chrome.tabs.get(tabId); updateTabBadge(tabId, tab.url); } catch {}
});

/* The toolbar action shows popup.html (set in manifest); the popup lists the
 * scripts running on the current tab and links to the dashboard. */

/* -------------------------- background update checks -------------------- */

const UPDATE_ALARM = 'sayscript-update-check';

async function scheduleUpdateAlarm() {
  const s = await getUpdateSettings();
  if (!s.autoApp && !s.autoScripts) { await chrome.alarms.clear(UPDATE_ALARM); return; }
  const period = s.intervalHours * 60;
  const existing = await chrome.alarms.get(UPDATE_ALARM);
  if (existing && existing.periodInMinutes === period) return;
  await chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: period });
}

function notify(id, title, message) {
  chrome.notifications.create(id, {
    type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message, priority: 0,
  }).catch(() => {});
}

/** Periodic check; notifies once per new SayScript commit / script version. */
async function runAutoChecks() {
  const s = await getUpdateSettings();
  const notified = (await chrome.storage.local.get('ms_update_notified')).ms_update_notified || { app: null, scripts: [] };

  if (s.autoApp) {
    const st = await checkAppUpdate();
    if (st.available && st.latest !== notified.app) {
      notify('sayscript-app-update', 'SayScript update available',
        (st.totalCommits ? `${st.totalCommits} new change(s). ` : '') + 'Open the dashboard to update.');
      notified.app = st.latest;
    }
  }

  if (s.autoScripts) {
    const r = await checkScriptUpdates();
    const keys = r.available.map((fn) => `${fn}@${r.entries[fn].remoteVersion}`);
    const fresh = keys.filter((k) => !notified.scripts.includes(k));
    if (fresh.length) {
      const one = r.available.length === 1 && state.scripts.get(r.available[0]);
      notify('sayscript-script-updates', 'Userscript updates available',
        one ? `${one.name || one.filename} → v${r.entries[one.filename].remoteVersion}`
            : `${r.available.length} scripts can be updated. Open the dashboard → Update all.`);
    }
    notified.scripts = keys;

    // Subscribed repositories: notify about scripts not installed yet.
    for (const src of await listSources()) await scanSource(src.id).catch(() => {});
    notified.newScripts = notified.newScripts || [];
    for (const sum of await catalogSummary()) {
      const fresh = sum.newPaths.filter((p) => !notified.newScripts.includes(`${sum.id}:${p}`));
      if (!fresh.length) continue;
      notify('sayscript-new-' + sum.id, `New scripts in ${sum.name}`,
        `${fresh.length} script(s) you have not installed yet. Open the dashboard to review.`);
      notified.newScripts.push(...fresh.map((p) => `${sum.id}:${p}`));
    }
  }

  // Tokens about to expire: one notification per source and expiry date.
  notified.expiry = notified.expiry || [];
  for (const src of await expiringSources()) {
    const k = `${src.id}@${src.expiresAt}`;
    if (notified.expiry.includes(k)) continue;
    const days = Math.ceil((src.expiresAt - Date.now()) / 864e5);
    notify('sayscript-token-' + src.id, 'Script source token expiring',
      `${src.name}: ${days > 0 ? `the token expires in ${days} day(s)` : 'the token has expired'}. ` +
      'Create a new one and paste it in Settings → Script sources.');
    notified.expiry.push(k);
  }
  await chrome.storage.local.set({ ms_update_notified: notified });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === UPDATE_ALARM) runAutoChecks().catch((e) => console.warn('[SayScript] update check failed', e));
});

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith('sayscript-')) return;
  chrome.notifications.clear(id);
  chrome.runtime.openOptionsPage();
});

/* -------------------------- boot ----------------------------------------- */

// onInstalled, onStartup and the top-level call can all fire for one SW
// instance — run the actual boot only once.
let bootPromise = null;
function boot() {
  if (!bootPromise) {
    bootPromise = (async () => {
      await loadState();
      await syncRegistrations(); // register from cached state immediately
      connect();
      scheduleUpdateAlarm().catch(() => {});
      finishAppUpdateReload().catch(() => {});
    })();
  }
  return bootPromise;
}

chrome.runtime.onInstalled.addListener(() => boot());
chrome.runtime.onStartup.addListener(() => boot());
boot(); // also run when the SW spins up on demand
