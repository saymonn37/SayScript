/* Script sources: credentials for userscripts kept in PRIVATE GitHub repositories.
 *
 * A source = { id, name, repo: 'owner/repo', token, tokenHint, expiresAt, lastTest }.
 * When a script's @updateURL / @downloadURL points into a source's repository
 * (raw.githubusercontent.com, github.com/…/raw|blob/…, or the contents API), the
 * download goes through the GitHub contents API with the source's token
 * (uncached, unlike raw.githubusercontent.com, so a fresh push is seen at once).
 *
 * Security model:
 *   - Tokens live only in chrome.storage.local (key ms_sources) of this browser
 *     profile: never in scripts, never in the server/scripts folder, never in
 *     backups (the export does not include this key).
 *   - Userscripts cannot read chrome.storage, and GM_xmlhttpRequest never adds
 *     these credentials. The dashboard only ever gets a masked hint, not the token.
 *   - Recommended token: fine-grained PAT, ONE repository, Contents: Read-only,
 *     with an expiry date.
 */

const KEY = 'ms_sources';
const API = 'https://api.github.com';
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const EXPIRY_WARN_DAYS = 14;

async function loadRaw() {
  const list = (await chrome.storage.local.get(KEY))[KEY];
  return Array.isArray(list) ? list : [];
}

async function saveRaw(list) {
  await chrome.storage.local.set({ [KEY]: list });
}

/** Sources without their tokens — safe to hand to the dashboard. */
export async function listSources() {
  return (await loadRaw()).map(({ token, ...rest }) => ({ ...rest, hasToken: !!token }));
}

function normalizeRepo(repo) {
  let r = String(repo || '').trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  r = r.split('/').slice(0, 2).join('/');
  if (!REPO_RE.test(r) || r.includes('..')) throw new Error('Repository must look like owner/repo');
  return r;
}

/** Create or update a source. token: undefined = keep the stored one, '' = remove it. */
export async function saveSource(input) {
  const list = await loadRaw();
  const repo = normalizeRepo(input.repo);
  const name = String(input.name || '').trim().slice(0, 60) || repo;
  let src = input.id ? list.find((s) => s.id === input.id) : null;
  if (input.id && !src) throw new Error('Source not found');
  const dup = list.find((s) => s.repo.toLowerCase() === repo.toLowerCase() && s !== src);
  if (dup) throw new Error(`${repo} is already configured as "${dup.name}"`);
  if (!src) {
    src = { id: crypto.randomUUID(), createdAt: Date.now() };
    list.push(src);
  }
  if (src.repo && src.repo.toLowerCase() !== repo.toLowerCase()) src.lastTest = null;
  Object.assign(src, { name, repo });
  if (typeof input.token === 'string') {
    const token = input.token.trim();
    if (token && !/^[A-Za-z0-9_]{20,255}$/.test(token)) throw new Error('That does not look like a GitHub token');
    src.token = token || null;
    src.tokenHint = token ? '…' + token.slice(-4) : null;
    src.expiresAt = null;
    src.lastTest = null;
  }
  await saveRaw(list);
  return src.id;
}

export async function deleteSource(id) {
  await saveRaw((await loadRaw()).filter((s) => s.id !== id));
}

/** "2027-03-17 10:00:00 +0100" / "… UTC" → epoch ms (null if absent/unparseable). */
function parseExpiry(header) {
  if (!header) return null;
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)\s*(?:(UTC|Z)|([+-]\d\d):?(\d\d))?/.exec(header.trim());
  if (!m) return null;
  const zone = m[4] ? `${m[4]}:${m[5]}` : 'Z';
  const t = Date.parse(`${m[1]}T${m[2]}${zone}`);
  return Number.isFinite(t) ? t : null;
}

function authHeaders(token, accept) {
  return {
    Accept: accept,
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/**
 * Recognise GitHub file URLs:
 *   https://raw.githubusercontent.com/OWNER/REPO/REF/PATH   (REF may be refs/heads/NAME)
 *   https://github.com/OWNER/REPO/raw|blob/REF/PATH
 *   https://api.github.com/repos/OWNER/REPO/contents/PATH?ref=REF
 * Returns { repo, ref, path } or null. A REF containing "/" is only supported in
 * the refs/heads/… form (otherwise the first segment is taken as the ref).
 */
export function parseGithubFileUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const seg = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  let owner, repo, rest;
  if (u.hostname === 'raw.githubusercontent.com' && seg.length >= 4) {
    [owner, repo, ...rest] = seg;
  } else if (u.hostname === 'github.com' && seg.length >= 5 && (seg[2] === 'raw' || seg[2] === 'blob')) {
    [owner, repo] = seg; rest = seg.slice(3);
  } else if (u.hostname === 'api.github.com' && seg[0] === 'repos' && seg[3] === 'contents' && seg.length >= 5) {
    return { repo: `${seg[1]}/${seg[2]}`, ref: u.searchParams.get('ref') || null, path: seg.slice(4).join('/') };
  } else {
    return null;
  }
  let ref;
  if (rest[0] === 'refs' && rest[1] === 'heads' && rest.length >= 4) { ref = rest[2]; rest = rest.slice(3); }
  else { ref = rest[0]; rest = rest.slice(1); }
  if (!rest.length) return null;
  return { repo: `${owner}/${repo}`, ref, path: rest.join('/') };
}

/** The source (with token) whose repository this URL points into, or null. */
export async function sourceForUrl(url) {
  const gh = parseGithubFileUrl(url);
  if (!gh) return null;
  const src = (await loadRaw()).find((s) => s.token && s.repo.toLowerCase() === gh.repo.toLowerCase());
  return src ? { src, gh } : null;
}

async function rememberExpiry(id, res, lastTest) {
  const expiresAt = parseExpiry(res.headers.get('github-authentication-token-expiration'));
  if (!expiresAt && !lastTest) return;
  const list = await loadRaw();
  const s = list.find((x) => x.id === id);
  if (!s) return;
  if (expiresAt) s.expiresAt = expiresAt;
  if (lastTest) s.lastTest = lastTest;
  await saveRaw(list);
}

function explainStatus(status, repo) {
  if (status === 401) return 'the token was rejected (expired or revoked?)';
  if (status === 403) return 'access denied or API rate limit reached';
  if (status === 404) return `not found — or the token has no access to ${repo}`;
  return `HTTP ${status}`;
}

/**
 * Download a userscript. Goes through a source (authenticated contents API)
 * when the URL belongs to one; otherwise a plain anonymous fetch.
 * Returns { text, sourceId }.
 */
export async function fetchScriptText(url) {
  const match = await sourceForUrl(url);
  if (match) {
    const { src, gh } = match;
    const api = `${API}/repos/${gh.repo}/contents/${gh.path.split('/').map(encodeURIComponent).join('/')}` +
      (gh.ref ? `?ref=${encodeURIComponent(gh.ref)}` : '');
    const res = await fetch(api, {
      headers: authHeaders(src.token, 'application/vnd.github.raw+json'),
      cache: 'no-store', credentials: 'omit',
    });
    rememberExpiry(src.id, res).catch(() => {});
    if (!res.ok) throw new Error(`${src.name}: ${explainStatus(res.status, src.repo)}`);
    return { text: await res.text(), sourceId: src.id };
  }
  const res = await fetch(url, { cache: 'no-store', credentials: 'omit', redirect: 'follow' });
  if (!res.ok) {
    const gh = parseGithubFileUrl(url);
    const hint = gh && res.status === 404
      ? ` — if ${gh.repo} is private, add it in Settings → Script sources`
      : '';
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}${hint}`);
  }
  return { text: await res.text(), sourceId: null };
}

/** Full source record INCLUDING the token — for background modules only. */
export async function getSourceSecret(id) {
  return (await loadRaw()).find((s) => s.id === id) || null;
}

/** Merge fields into a stored source (background bookkeeping, e.g. ignored paths). */
export async function patchSource(id, patch) {
  const list = await loadRaw();
  const s = list.find((x) => x.id === id);
  if (!s) throw new Error('Source not found');
  Object.assign(s, patch);
  await saveRaw(list);
}

/** GitHub API call on behalf of a source (authenticated when it has a token). */
export async function sourceApi(src, path, accept = 'application/vnd.github+json') {
  const headers = src.token ? authHeaders(src.token, accept)
    : { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
  const res = await fetch(API + path, { headers, cache: 'no-store', credentials: 'omit' });
  if (src.token) rememberExpiry(src.id, res).catch(() => {});
  if (!res.ok) throw new Error(`${src.name}: ${explainStatus(res.status, src.repo)}`);
  return res;
}

/** Check that the token can read the repository; stores and returns the result. */
export async function testSource(id) {
  const src = (await loadRaw()).find((s) => s.id === id);
  if (!src) throw new Error('Source not found');
  let result;
  if (!src.token) {
    result = { ok: false, at: Date.now(), message: 'no token set' };
    await rememberExpiry(id, new Response(null), result);
    return result;
  }
  try {
    const res = await fetch(`${API}/repos/${src.repo}`, {
      headers: authHeaders(src.token, 'application/vnd.github+json'), cache: 'no-store', credentials: 'omit',
    });
    if (!res.ok) {
      result = { ok: false, at: Date.now(), message: explainStatus(res.status, src.repo) };
    } else {
      const info = await res.json();
      const write = info.permissions && (info.permissions.push || info.permissions.admin);
      result = {
        ok: true, at: Date.now(),
        message: `${info.private ? 'private' : 'public'} repository, default branch ${info.default_branch}` +
          (write ? ' — note: your account can write to it; the token itself should be read-only' : ''),
      };
    }
    await rememberExpiry(id, res, result);
  } catch (e) {
    result = { ok: false, at: Date.now(), message: String((e && e.message) || e) };
    await rememberExpiry(id, new Response(null), result);
  }
  return result;
}

/** Sources whose token expires within EXPIRY_WARN_DAYS (or already expired). */
export async function expiringSources() {
  const soon = Date.now() + EXPIRY_WARN_DAYS * 864e5;
  return (await listSources()).filter((s) => s.hasToken && s.expiresAt && s.expiresAt < soon);
}
