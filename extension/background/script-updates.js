/* Userscript updates, Tampermonkey-compatible:
 *
 *   @updateURL   — checked for a newer @version (may be a light .meta.js)
 *   @downloadURL — where the new code is downloaded from
 *   either one set to "none" disables updates for that script.
 *
 * A script updates only when the remote @version is HIGHER than the local one.
 * The new code is written through the server (`update_script`), so it lands in
 * the .user.js file on disk and in the script's version history — every update
 * can be undone from History.
 *
 * Local edits: after an update we remember the SHA-256 of the installed code.
 * If the file no longer matches it, the script was edited locally and is not
 * overwritten unless the caller forces it.
 *
 * Private repositories: downloads that point into a configured source (see
 * sources.js) are authenticated with that source's token.
 *
 * State (chrome.storage.local, key ms_script_updates):
 *   { [filename]: { status: 'available'|'current'|'error', remoteVersion,
 *                   checkedAt, updatedAt, error, installedHash, modified, url,
 *                   source (source id or null) } }
 */

import { state } from './store.js';
import { request, waitForConnection } from './ws-client.js';
import { parseMeta, compareVersions, sha256 } from './userscript-meta.js';
import { fetchScriptText, sourceForUrl } from './sources.js';

const KEY = 'ms_script_updates';
const CONCURRENCY = 4;

/** Code already downloaded during a check (when the check URL is the install
 *  URL), so applying the update does not download it a second time. */
const prefetched = new Map(); // filename -> { url, code }

const isHttp = (u) => /^https?:\/\//i.test(u || '');

/** Where to check and where to download from, or null if not updatable. */
export function updateUrlsFor(s) {
  const dl = String(s.downloadURL || '').trim();
  const up = String(s.updateURL || '').trim();
  if (/^none$/i.test(dl) || /^none$/i.test(up)) return null;
  let install = isHttp(dl) ? dl : null;
  if (!install && isHttp(up)) {
    // Only an update URL: a .meta.js normally sits next to the .user.js.
    install = up.replace(/\.meta\.js(\?|#|$)/i, '.user.js$1');
  }
  if (!install) return null;
  return { check: isHttp(up) ? up : install, install };
}

export async function loadScriptUpdates() {
  return (await chrome.storage.local.get(KEY))[KEY] || {};
}

async function saveScriptUpdates(map) {
  await chrome.storage.local.set({ [KEY]: map });
}

async function fetchText(url) {
  return (await fetchScriptText(url)).text;
}

async function runPool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  });
  await Promise.all(workers);
}

async function isLocallyModified(s, entry) {
  if (!entry.installedHash) return false;
  return (await sha256(s.code || '')) !== entry.installedHash;
}

async function checkOne(s, map) {
  const urls = updateUrlsFor(s);
  if (!urls) {
    prefetched.delete(s.filename);
    const prev = map[s.filename];
    // Keep the link to the repository it was installed from (catalog), nothing else.
    if (prev && prev.sourcePath) map[s.filename] = { source: prev.source, sourcePath: prev.sourcePath, status: 'none' };
    else delete map[s.filename];
    return;
  }
  const entry = { ...(map[s.filename] || {}), checkedAt: Date.now(), url: urls.install, error: null };
  const match = await sourceForUrl(urls.install);
  entry.source = match ? match.src.id : null;
  try {
    const text = await fetchText(urls.check);
    const meta = parseMeta(text);
    if (!meta || !meta.version) throw new Error('no @version in the remote file');
    entry.remoteVersion = meta.version;
    const newer = compareVersions(meta.version, s.version || '0') > 0;
    entry.status = newer ? 'available' : 'current';
    if (urls.check === urls.install) {
      if (newer) prefetched.set(s.filename, { url: urls.install, code: text });
      // Same code as the remote one → remember it as the installed baseline,
      // so later local edits are detected.
      else if (!entry.installedHash && text === s.code) entry.installedHash = await sha256(text);
    }
  } catch (e) {
    entry.status = 'error';
    entry.error = String((e && e.message) || e);
  }
  entry.modified = await isLocallyModified(s, entry);
  map[s.filename] = entry;
}

function summarize(map) {
  const available = Object.keys(map).filter((fn) => map[fn].status === 'available' && state.scripts.has(fn));
  const errors = Object.keys(map).filter((fn) => map[fn].status === 'error' && state.scripts.has(fn));
  const updatable = Object.keys(map).filter((fn) => state.scripts.has(fn) && map[fn].status !== 'none').length;
  return { entries: map, available, errors, updatable };
}

/** Check the given scripts (default: all) for a newer @version. */
export async function checkScriptUpdates(filenames) {
  const map = await loadScriptUpdates();
  for (const fn of Object.keys(map)) if (!state.scripts.has(fn)) delete map[fn];
  const list = [...state.scripts.values()].filter((s) => !filenames || filenames.includes(s.filename));
  await runPool(list, CONCURRENCY, (s) => checkOne(s, map));
  await saveScriptUpdates(map);
  return summarize(map);
}

/**
 * Install the remote version of each script.
 *   force=false: skip scripts edited locally (reported in `modified`) and
 *                scripts whose remote version is not newer (reported in `current`).
 *   force=true:  overwrite anyway (the previous code stays in History).
 */
export async function applyScriptUpdates(filenames, { force = false } = {}) {
  await waitForConnection();
  const map = await loadScriptUpdates();
  const result = { updated: [], modified: [], current: [], failed: [] };

  for (const fn of filenames || []) {
    const s = state.scripts.get(fn);
    const urls = s && updateUrlsFor(s);
    if (!urls) {
      result.failed.push({ filename: fn, error: s ? 'no @downloadURL / @updateURL' : 'script not found' });
      continue;
    }
    const entry = (map[fn] = { ...(map[fn] || {}), url: urls.install });
    try {
      if (!force && (await isLocallyModified(s, entry))) {
        entry.modified = true;
        result.modified.push(fn);
        continue;
      }
      const cached = prefetched.get(fn);
      const code = cached && cached.url === urls.install ? cached.code : await fetchText(urls.install);
      const meta = parseMeta(code);
      if (!meta || !meta.name) throw new Error('the downloaded file is not a userscript (no ==UserScript== block with @name)');
      if (!force && compareVersions(meta.version || '0', s.version || '0') <= 0) {
        Object.assign(entry, { status: 'current', remoteVersion: meta.version });
        result.current.push(fn);
        continue;
      }
      await request({ action: 'update_script', filename: fn, code }, 30000);
      Object.assign(entry, {
        status: 'current', remoteVersion: meta.version, installedHash: await sha256(code),
        modified: false, error: null, updatedAt: Date.now(),
      });
      prefetched.delete(fn);
      result.updated.push({ filename: fn, from: s.version || null, to: meta.version || null });
    } catch (e) {
      entry.error = String((e && e.message) || e);
      result.failed.push({ filename: fn, error: entry.error });
    }
  }
  await saveScriptUpdates(map);
  return result;
}
