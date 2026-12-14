// Release-versioned asset URLs, so a browser never mixes files of two releases — see plan-impl.md §9.1
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';

// a relative src/href in index.html: not absolute, not a scheme like https: or data:, not a fragment
const RELATIVE_REF = /(\s(?:src|href))="(?![a-z][a-z0-9+.-]*:|\/|#)([^"]+)"/gi;

function listFiles(fs, dir, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(fs, dir, child));
    else if (entry.isFile()) out.push(child);
  }
  return out.sort();
}

/**
 * Fingerprints everything under `publicDir` once, at startup. `version` changes whenever any file
 * does; `prefix` is where this release's files are served; `indexHtml` is index.html with its own
 * references pointed there. Imports between modules are relative, so they resolve under the same
 * prefix: a page and every file it loads always come from one release, whatever a CDN caches.
 */
export function loadAssets({ publicDir, fs = nodeFs }) {
  const hash = crypto.createHash('sha256');
  for (const rel of listFiles(fs, publicDir)) {
    hash.update(rel).update('\0').update(fs.readFileSync(path.join(publicDir, rel))).update('\0');
  }
  const version = hash.digest('hex').slice(0, 12);
  const prefix = `/a/${version}`;
  const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
    .replace(RELATIVE_REF, `$1="${prefix}/$2"`);
  return Object.freeze({ version, prefix, indexHtml });
}
