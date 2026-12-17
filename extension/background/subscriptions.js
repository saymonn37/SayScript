/* Repository subscriptions: every script source is also a catalog.
 *
 * scanSource() lists the *.user.js files of the source's repository (one git
 * tree call) and reads their metadata (only for files whose blob SHA changed).
 * sourceCatalog() decorates that index with what is installed locally:
 *   new | installed | update | error, plus `ignored` (hidden by the user) and
 * `removed` (installed scripts whose file is gone from the repository).
 * installFromSource() creates the scripts through the server, named like the
 * dashboard's "+ New" (from @name, de-duplicated).
 *
 * Index (chrome.storage.local, key ms_source_index):
 *   { [sourceId]: { at, branch, error, files: [{ path, sha, name, version,
 *                   description, hasUpdateUrl, error }] } }
 */

import { state } from './store.js';
import { request, waitForConnection } from './ws-client.js';
import { parseMeta, compareVersions, sha256 } from './userscript-meta.js';
import { listSources, getSourceSecret, patchSource, sourceApi, parseGithubFileUrl } from './sources.js';
import { loadScriptUpdates } from './script-updates.js';

const INDEX_KEY = 'ms_source_index';
const codeCache = new Map(); // blob sha -> code (saves a download when installing right after a scan)

async function loadIndex() {
  return (await chrome.storage.local.get(INDEX_KEY))[INDEX_KEY] || {};
}

async function runPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

async function fetchFile(src, path, branch) {
  const res = await sourceApi(src, `/repos/${src.repo}/contents/${encPath(path)}?ref=${encodeURIComponent(branch)}`,
    'application/vnd.github.raw+json');
  return res.text();
}

/** Refresh the file list + metadata of one source. */
export async function scanSource(id) {
  const src = await getSourceSecret(id);
  if (!src) throw new Error('Source not found');
  const index = await loadIndex();
  const prev = (index[id] && index[id].files) || [];
  try {
    let branch = src.branch;
    if (!branch) branch = (await (await sourceApi(src, `/repos/${src.repo}`)).json()).default_branch;
    const tree = await (await sourceApi(src, `/repos/${src.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`)).json();
    const prefix = src.path ? src.path.replace(/^\/+|\/+$/g, '') + '/' : '';
    const blobs = (tree.tree || []).filter((t) =>
      t.type === 'blob' && /\.user\.js$/i.test(t.path) && t.path.startsWith(prefix));
    const files = await runPool(blobs, 4, async (b) => {
      const old = prev.find((f) => f.sha === b.sha && f.path === b.path && !f.error);
      if (old) return old;
      try {
        const code = await fetchFile(src, b.path, branch);
        codeCache.set(b.sha, code);
        const m = parseMeta(code);
        if (!m || !m.name) return { path: b.path, sha: b.sha, name: b.path, error: 'not a userscript (no @name)' };
        return {
          path: b.path, sha: b.sha, name: m.name, version: m.version || null,
          description: (m.all.description || [null])[0], hasUpdateUrl: !!(m.downloadURL || m.updateURL), error: null,
        };
      } catch (e) {
        return { path: b.path, sha: b.sha, name: b.path, error: String((e && e.message) || e) };
      }
    });
    index[id] = { at: Date.now(), branch, files, error: null };
  } catch (e) {
    index[id] = { ...(index[id] || { files: [] }), at: Date.now(), error: String((e && e.message) || e) };
  }
  await chrome.storage.local.set({ [INDEX_KEY]: index });
  return sourceCatalog(id);
}

/** Installed script (record) that came from `repo`/`path`, if any: matched by its
 *  @downloadURL/@updateURL, or — for scripts without one — by what the catalog
 *  recorded when it installed them (ms_script_updates[filename].sourcePath). */
function installedFor(repo, path, sourceId, updates) {
  for (const [fn, e] of Object.entries(updates || {})) {
    if (e.source === sourceId && e.sourcePath === path && state.scripts.has(fn)) return state.scripts.get(fn);
  }
  for (const s of state.scripts.values()) {
    for (const u of [s.downloadURL, s.updateURL]) {
      const gh = u && parseGithubFileUrl(u);
      if (gh && gh.repo.toLowerCase() === repo.toLowerCase() && gh.path === path) return s;
    }
  }
  return null;
}

/** The source's index decorated with the local install state. */
export async function sourceCatalog(id) {
  const src = (await listSources()).find((s) => s.id === id);
  if (!src) throw new Error('Source not found');
  const entry = (await loadIndex())[id] || null;
  const ignored = new Set(src.ignored || []);
  const updates = await loadScriptUpdates();
  const files = ((entry && entry.files) || []).map((f) => {
    const s = installedFor(src.repo, f.path, id, updates);
    let status = f.error ? 'error' : s ? 'installed' : 'new';
    if (s && f.version && compareVersions(f.version, s.version || '0') > 0) status = 'update';
    return { ...f, status, ignored: ignored.has(f.path), filename: s ? s.filename : null, installedVersion: s ? s.version : null };
  });
  const paths = new Set(files.map((f) => f.path));
  const removed = [];
  if (entry && !entry.error) {
    for (const s of state.scripts.values()) {
      const gh = parseGithubFileUrl(s.downloadURL || s.updateURL || '');
      if (gh && gh.repo.toLowerCase() === src.repo.toLowerCase() && !paths.has(gh.path)) {
        removed.push({ filename: s.filename, name: s.name || s.filename });
      }
    }
  }
  const { ignored: _i, ...pub } = src;
  return { source: pub, branch: entry && entry.branch, at: entry && entry.at, error: entry && entry.error, files, removed };
}

/** Number of not-installed, not-hidden scripts per source (from the stored index). */
export async function catalogSummary() {
  const out = [];
  for (const src of await listSources()) {
    const cat = await sourceCatalog(src.id);
    out.push({
      id: src.id, name: src.name,
      newCount: cat.files.filter((f) => f.status === 'new' && !f.ignored).length,
      newPaths: cat.files.filter((f) => f.status === 'new' && !f.ignored).map((f) => f.path),
      removedCount: cat.removed.length, scannedAt: cat.at || null,
    });
  }
  return out;
}

function sanitizeBase(name) { // same rule as the dashboard's "+ New"
  return String(name).replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function uniqueFilename(filename) {
  if (!state.scripts.has(filename)) return filename;
  const base = filename.replace(/\.user\.js$/, '');
  for (let n = 1; ; n++) {
    const f = `${base} (${n}).user.js`;
    if (!state.scripts.has(f)) return f;
  }
}

/** Install the given repository paths of a source (skips ones already installed). */
export async function installFromSource(id, paths) {
  await waitForConnection();
  const src = await getSourceSecret(id);
  if (!src) throw new Error('Source not found');
  const entry = (await loadIndex())[id];
  if (!entry || !entry.files) throw new Error('Scan the source first');
  const result = { installed: [], skipped: [], failed: [] };
  const updates = await loadScriptUpdates();

  for (const path of paths || []) {
    const f = entry.files.find((x) => x.path === path);
    try {
      if (!f || f.error) throw new Error(f ? f.error : 'not in the repository');
      if (installedFor(src.repo, path, id, updates)) { result.skipped.push(path); continue; }
      const code = codeCache.get(f.sha) || await fetchFile(src, path, entry.branch);
      const meta = parseMeta(code);
      if (!meta || !meta.name) throw new Error('not a userscript (no @name)');
      const filename = uniqueFilename((sanitizeBase(meta.name) || 'script') + '.user.js');
      await request({ action: 'create_script', filename, code }, 30000);
      updates[filename] = {
        status: 'current', remoteVersion: meta.version || null, installedHash: await sha256(code),
        modified: false, error: null, checkedAt: Date.now(), updatedAt: Date.now(),
        url: meta.downloadURL || meta.updateURL || null, source: id, sourcePath: path,
      };
      result.installed.push({ path, filename, name: meta.name, autoUpdate: !!(meta.downloadURL || meta.updateURL) });
    } catch (e) {
      result.failed.push({ path, error: String((e && e.message) || e) });
    }
  }
  await chrome.storage.local.set({ ms_script_updates: updates });
  return result;
}

/** Hide (or show again) a repository script in the "new scripts" prompts. */
export async function setIgnored(id, path, ignored) {
  const src = await getSourceSecret(id);
  if (!src) throw new Error('Source not found');
  const set = new Set(src.ignored || []);
  if (ignored) set.add(path); else set.delete(path);
  await patchSource(id, { ignored: [...set] });
  return sourceCatalog(id);
}
