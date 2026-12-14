// Banner catalog: pre-uploaded images in a server folder, listed on demand
import nodeFs from 'node:fs';
import path from 'node:path';
import { BANNER_NAME } from './validate.js';

export const MAX_BANNER_BYTES = 1024 * 1024;

const TYPES = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' });

const typeOf = (name) => TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];

/**
 * Lists the banner images in `dir`. The folder is read on every call, so files
 * an admin adds or removes show up without a restart. Only regular files with a
 * safe name, a png/jpg/webp extension and a size up to 1 MB are offered; symlinks,
 * subfolders and everything else are ignored. A `null` dir means no banners.
 */
export function createBannerCatalog({ dir, fs = nodeFs }) {
  if (dir !== null) {
    let stat = null;
    try { stat = fs.statSync(dir); } catch { /* reported below */ }
    if (!stat?.isDirectory()) throw new Error(`Banner folder not found: BANNER_DIR=${JSON.stringify(dir)}`);
  }

  function list() {
    if (dir === null) return [];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const banners = [];
    for (const entry of entries) {
      if (!entry.isFile() || !BANNER_NAME.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      let size;
      try { size = fs.statSync(file).size; } catch { continue; }
      if (size > 0 && size <= MAX_BANNER_BYTES) banners.push({ name: entry.name, path: file, type: typeOf(entry.name), size });
    }
    return banners.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  const resolve = (name) => (typeof name === 'string' ? list().find((b) => b.name === name) ?? null : null);

  return { list, resolve };
}
