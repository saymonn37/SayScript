/* Small helpers shared by the update code: ==UserScript== parsing (for code
 * that did not come through the server's MetadataParser, i.e. downloads),
 * Tampermonkey-style version comparison and SHA-256 hashing. */

/** Parse the ==UserScript== block. Returns null when there is none. */
export function parseMeta(code) {
  const m = /==UserScript==([\s\S]*?)==\/UserScript==/.exec(code || '');
  if (!m) return null;
  const all = {};
  for (const line of m[1].split(/\r\n|\r|\n/)) {
    const mm = /^\s*\/\/\s*@([\w:-]+)\s+(.*?)\s*$/.exec(line);
    if (!mm) continue;
    (all[mm[1].toLowerCase()] ||= []).push(mm[2]);
  }
  const first = (k) => (all[k] ? all[k][0] : null);
  return {
    name: first('name'),
    version: first('version'),
    updateURL: first('updateurl'),
    downloadURL: first('downloadurl') || first('installurl'),
    all,
  };
}

function splitPart(part) {
  const m = /^(\d*)(.*)$/.exec(String(part).trim());
  return { num: m[1] ? parseInt(m[1], 10) : 0, rest: m[2] || '' };
}

/** Compare dotted versions the way userscript managers do: part by part,
 *  numbers numerically (1.10 > 1.9), missing parts count as 0, and a plain
 *  number ranks above the same number with a suffix (1.0 > 1.0beta).
 *  Returns 1 if a > b, -1 if a < b, 0 if equal. */
export function compareVersions(a, b) {
  const pa = String(a ?? '').trim().split('.');
  const pb = String(b ?? '').trim().split('.');
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = splitPart(pa[i] ?? '0');
    const y = splitPart(pb[i] ?? '0');
    if (x.num !== y.num) return x.num > y.num ? 1 : -1;
    if (x.rest !== y.rest) {
      if (!x.rest) return 1;
      if (!y.rest) return -1;
      return x.rest < y.rest ? -1 : 1;
    }
  }
  return 0;
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text || ''));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
