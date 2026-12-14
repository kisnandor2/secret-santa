import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBannerCatalog, MAX_BANNER_BYTES } from '../src/banners.js';

let dir;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-banners-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const write = (name, bytes = 10) => fs.writeFileSync(path.join(dir, name), Buffer.alloc(bytes, 1));

describe('banners', () => {
  it('a null dir means no banners', () => {
    const catalog = createBannerCatalog({ dir: null });
    assert.deepEqual(catalog.list(), []);
    assert.equal(catalog.resolve('tree.png'), null);
  });

  it('a configured dir that does not exist fails fast, naming it', () => {
    const missing = path.join(dir, 'nope');
    assert.throws(() => createBannerCatalog({ dir: missing }), (e) => e.message.includes('BANNER_DIR') && e.message.includes(missing));
  });

  it('a configured path that is a file, not a folder, fails fast', () => {
    write('file.png');
    assert.throws(() => createBannerCatalog({ dir: path.join(dir, 'file.png') }), /BANNER_DIR/);
  });

  it('lists png, jpg, jpeg and webp files sorted by name, with type, size and path', () => {
    write('b.webp', 5);
    write('a.png', 3);
    write('c.JPG', 4);
    write('d.jpeg', 6);
    const list = createBannerCatalog({ dir }).list();
    assert.deepEqual(list.map((b) => [b.name, b.type, b.size]), [
      ['a.png', 'image/png', 3],
      ['b.webp', 'image/webp', 5],
      ['c.JPG', 'image/jpeg', 4],
      ['d.jpeg', 'image/jpeg', 6],
    ]);
    assert.equal(list[0].path, path.join(dir, 'a.png'));
  });

  it('skips unsafe names, other extensions, empty and oversized files', () => {
    for (const name of ['.hidden.png', '-dash.png', 'has space.png', 'tree.svg', 'tree.gif', 'noext', `${'a'.repeat(65)}.png`]) {
      write(name);
    }
    write('empty.png', 0);
    write('huge.png', MAX_BANNER_BYTES + 1);
    write('limit.png', MAX_BANNER_BYTES);
    assert.deepEqual(createBannerCatalog({ dir }).list().map((b) => b.name), ['limit.png']);
  });

  it('skips subfolders and symlinks, even to valid images', () => {
    write('real.png');
    fs.mkdirSync(path.join(dir, 'folder.png'));
    fs.symlinkSync(path.join(dir, 'real.png'), path.join(dir, 'link.png'));
    assert.deepEqual(createBannerCatalog({ dir }).list().map((b) => b.name), ['real.png']);
  });

  it('reads the folder on every call, so added and removed files show up', () => {
    const catalog = createBannerCatalog({ dir });
    assert.deepEqual(catalog.list(), []);
    write('new.png');
    assert.deepEqual(catalog.list().map((b) => b.name), ['new.png']);
    fs.rmSync(path.join(dir, 'new.png'));
    assert.deepEqual(catalog.list(), []);
  });

  it('a folder that disappears after startup lists as empty', () => {
    write('a.png');
    const catalog = createBannerCatalog({ dir });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(catalog.list(), []);
  });

  it('a file that vanishes between listing and stat is skipped', () => {
    write('a.png');
    write('b.png');
    const real = fs;
    const flaky = {
      statSync: (p) => {
        if (p.endsWith('a.png')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        return real.statSync(p);
      },
      readdirSync: (...args) => real.readdirSync(...args),
    };
    assert.deepEqual(createBannerCatalog({ dir, fs: flaky }).list().map((b) => b.name), ['b.png']);
  });

  it('resolve returns the listed banner, or null for unknown, unsafe and non-string names', () => {
    write('tree.png');
    const catalog = createBannerCatalog({ dir });
    assert.deepEqual(catalog.resolve('tree.png'), catalog.list()[0]);
    for (const bad of ['nope.png', '../tree.png', 'tree.PNG', '', undefined, null, 5]) assert.equal(catalog.resolve(bad), null);
  });
});
