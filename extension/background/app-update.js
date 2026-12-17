/* Self-update of SayScript itself (server + extension).
 *
 * Check: ask the server what is installed (`app_info`: install mode + commit),
 * then ask the GitHub API whether the configured branch has newer commits.
 * Apply: tell the server to update to that commit (`app_update`). The server
 * downloads it, swaps the files, verifies them (lint + self-test, rollback on
 * failure) and restarts itself. Then this extension reloads itself from the
 * updated files and re-opens the dashboard.
 *
 * The update source (owner/repo + branch) is a user setting; the default is
 * the public SayScript repository.
 */

import { request, waitForConnection } from './ws-client.js';

export const DEFAULT_SETTINGS = {
  appRepo: 'saymonn37/SayScript',
  appBranch: 'main',
  autoApp: true,        // check for SayScript updates in the background
  autoScripts: true,    // check userscripts for updates in the background
  intervalHours: 6,
};

const STATUS_KEY = 'ms_app_update';
const SETTINGS_KEY = 'ms_update_settings';
const RELOAD_KEY = 'ms_app_reload';

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;

export async function getUpdateSettings() {
  const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function setUpdateSettings(patch) {
  const next = { ...(await getUpdateSettings()), ...(patch || {}) };
  next.appRepo = String(next.appRepo || '').trim() || DEFAULT_SETTINGS.appRepo;
  next.appBranch = String(next.appBranch || '').trim() || DEFAULT_SETTINGS.appBranch;
  if (!REPO_RE.test(next.appRepo) || next.appRepo.includes('..')) throw new Error('Update source must look like owner/repo');
  if (!BRANCH_RE.test(next.appBranch) || next.appBranch.includes('..')) throw new Error('Invalid branch name');
  next.intervalHours = Math.min(168, Math.max(1, Math.round(Number(next.intervalHours) || DEFAULT_SETTINGS.intervalHours)));
  next.autoApp = !!next.autoApp;
  next.autoScripts = !!next.autoScripts;
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function getAppStatus() {
  return (await chrome.storage.local.get(STATUS_KEY))[STATUS_KEY] || null;
}

async function github(path) {
  const res = await fetch('https://api.github.com' + path, {
    headers: { Accept: 'application/vnd.github+json' },
    cache: 'no-store',
    credentials: 'omit',
  });
  if (res.status === 404) return null;
  if (res.status === 403 || res.status === 429) {
    throw new Error('GitHub API rate limit reached — try again later');
  }
  if (!res.ok) throw new Error(`GitHub API answered HTTP ${res.status}`);
  return res.json();
}

const commitSummary = (c) => ({
  sha: c.sha,
  message: String((c.commit && c.commit.message) || '').split('\n')[0],
  date: (c.commit && (c.commit.committer || c.commit.author) || {}).date || null,
});

/** Compare the installed commit with the update branch; stores and returns the status. */
export async function checkAppUpdate() {
  const settings = await getUpdateSettings();
  const { appRepo: repo, appBranch: branch } = settings;
  const status = { checkedAt: Date.now(), repo, branch, available: false, error: null };
  try {
    await waitForConnection();
    const { info } = await request({ action: 'app_info' }, 15000);
    status.local = info;
    const branchRef = encodeURIComponent(branch);
    let compared = false;

    if (info && info.commit) {
      const cmp = await github(`/repos/${repo}/compare/${info.commit}...${branchRef}`);
      if (cmp) {
        compared = true;
        const list = cmp.commits || [];
        status.relation = cmp.status;               // ahead | behind | identical | diverged
        status.latest = list.length ? list[list.length - 1].sha : info.commit;
        status.totalCommits = cmp.ahead_by || list.length;
        status.commits = list.slice(-30).reverse().map(commitSummary);
        // git checkouts only fast-forward; a copy can always be replaced.
        status.available = cmp.status === 'ahead' || (cmp.status === 'diverged' && info.mode === 'release');
      }
    }
    if (!compared) {
      // Unknown installed version (or a commit GitHub does not have).
      const head = await github(`/repos/${repo}/commits/${branchRef}`);
      if (!head) throw new Error(`${repo} (branch ${branch}) was not found on GitHub`);
      status.relation = 'unknown';
      status.latest = head.sha;
      status.totalCommits = null;
      status.commits = [commitSummary(head)];
      status.available = !!info && info.mode === 'release' && head.sha !== info.commit;
    }
  } catch (e) {
    status.error = String((e && e.message) || e);
  }
  await chrome.storage.local.set({ [STATUS_KEY]: status });
  return status;
}

/** Install the update found by the last check, then reload the extension. */
export async function applyAppUpdate() {
  const st = await getAppStatus();
  if (!st || !st.available || !st.latest) throw new Error('No SayScript update available — check again first');
  await waitForConnection();
  // Download + unpack + composer + checks can take a while on slow machines.
  const res = await request({ action: 'app_update', repo: st.repo, commit: st.latest }, 10 * 60 * 1000);
  await chrome.storage.local.set({
    [RELOAD_KEY]: { at: Date.now(), from: (st.local && st.local.commit) || null, to: res.commit },
  });
  await chrome.storage.local.remove(STATUS_KEY);
  // Let the caller receive the answer first; the reload closes extension pages.
  setTimeout(() => chrome.runtime.reload(), 400);
  return { commit: res.commit };
}

/** Called on worker boot: after a self-update, re-open the dashboard once. */
export async function finishAppUpdateReload() {
  const flag = (await chrome.storage.local.get(RELOAD_KEY))[RELOAD_KEY];
  if (!flag) return;
  await chrome.storage.local.remove(RELOAD_KEY);
  if (Date.now() - flag.at > 10 * 60 * 1000) return;
  await chrome.storage.local.set({ ms_app_notice: flag });
  try { await chrome.runtime.openOptionsPage(); } catch { /* ignore */ }
}
