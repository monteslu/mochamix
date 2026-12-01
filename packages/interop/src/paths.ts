/**
 * File path helpers shared by the format modules. The neutral model stores
 * absolute paths; Windows paths are normalized to forward slashes with the
 * drive letter kept ("C:/Music/a.mp3").
 */

const WIN_DRIVE = /^[A-Za-z]:/;

export function isWindowsPath(p: string): boolean {
  return WIN_DRIVE.test(p);
}

/** Normalize separators: backslashes to "/" for drive-letter and UNC paths. */
export function normalizePath(p: string): string {
  if (isWindowsPath(p) || p.startsWith('\\\\')) return p.replace(/\\/g, '/');
  return p;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    // Malformed escapes: decode what can be decoded, keep the rest literally.
    return s.replace(/(%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

/**
 * file:// URL to an absolute path. Accepts file://localhost/..., file:///...,
 * Windows drive URLs (file://localhost/C:/..., file:///C:/...) and UNC hosts
 * (file://server/share/... becomes //server/share/...). A non-URL input is
 * returned normalized as-is.
 */
export function fileUrlToPath(url: string): string {
  const m = /^file:\/\/([^/]*)(\/.*)?$/i.exec(url.trim());
  if (!m) return normalizePath(url);
  const host = m[1] ?? '';
  let p = safeDecode(m[2] ?? '/');
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  else if (/^\/[A-Za-z]\|/.test(p)) p = `${p[1]}:${p.slice(3)}`;
  if (host && host.toLowerCase() !== 'localhost') {
    return `//${safeDecode(host)}${p}`;
  }
  return p;
}

// Characters left unescaped in a path URL. Everything else (including space,
// %, #, ?, non-ASCII) is percent-encoded as UTF-8, matching rekordbox/iTunes.
const URL_SAFE = /[A-Za-z0-9\-._~!$&'()*+,;=:@/]/;

export function encodePathForUrl(p: string): string {
  let out = '';
  for (const ch of p) {
    if (URL_SAFE.test(ch)) out += ch;
    else {
      for (const b of new TextEncoder().encode(ch))
        out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

/** Absolute path to file://localhost/ URL (the form rekordbox and iTunes write). */
export function pathToFileUrl(path: string, host = 'localhost'): string {
  const p = normalizePath(path);
  if (p.startsWith('//')) {
    // UNC: //server/share/x
    const rest = p.slice(2);
    const slash = rest.indexOf('/');
    const server = slash < 0 ? rest : rest.slice(0, slash);
    const tail = slash < 0 ? '/' : rest.slice(slash);
    return `file://${server}${encodePathForUrl(tail)}`;
  }
  const withSlash = isWindowsPath(p) ? `/${p}` : p.startsWith('/') ? p : `/${p}`;
  return `file://${host}${encodePathForUrl(withSlash)}`;
}

export function basename(p: string): string {
  const n = normalizePath(p);
  const i = n.lastIndexOf('/');
  return i < 0 ? n : n.slice(i + 1);
}

export function dirname(p: string): string {
  const n = normalizePath(p);
  const i = n.lastIndexOf('/');
  return i < 0 ? '' : n.slice(0, i + 1);
}

/** File name without extension. */
export function stem(p: string): string {
  const b = basename(p);
  const dot = b.lastIndexOf('.');
  return dot > 0 ? b.slice(0, dot) : b;
}
