import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBannerCatalog, MAX_BANNER_BYTES } from '../src/banners.js';

describe('createBannerCatalog with null dir', () => {
  it('returns empty list', () => {
    const catalog = createBannerCatalog({ dir: null });
    assert.deepEqual(catalog.list(), []);
  });

  it('resolve returns null for any name', () => {
    const catalog = createBannerCatalog({ dir: null });
    assert.equal(catalog.resolve('any.png'), null);
  });
});

describe('createBannerCatalog with missing dir', () => {
  it('throws if dir does not exist', () => {
    assert.throws(
      () => createBannerCatalog({ dir: '/nonexistent/path' }),
      /Banner folder not found/
    );
  });

  it('throws if dir is not a directory', () => {
    const tmpFile = path.join(os.tmpdir(), 'not-a-dir.txt');
    fs.writeFileSync(tmpFile, 'content');
    after(() => fs.unlinkSync(tmpFile));
    assert.throws(
      () => createBannerCatalog({ dir: tmpFile }),
      /Banner folder not found/
    );
  });
});

describe('createBannerCatalog with real directory', () => {
  let tmpDir;

  after(() => {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true });
      } catch {}
    }
  });

  it('lists only png/jpg/webp regular files with safe names up to 1 MB', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    fs.writeFileSync(path.join(tmpDir, 'a.png'), Buffer.alloc(100));
    fs.writeFileSync(path.join(tmpDir, 'b.jpg'), Buffer.alloc(200));
    fs.writeFileSync(path.join(tmpDir, 'c.webp'), Buffer.alloc(300));
    fs.writeFileSync(path.join(tmpDir, 'd.jpeg'), Buffer.alloc(400));
    fs.writeFileSync(path.join(tmpDir, 'ignore.txt'), Buffer.alloc(100));
    fs.mkdirSync(path.join(tmpDir, 'subdir'));

    const catalog = createBannerCatalog({ dir: tmpDir });
    const list = catalog.list();
    assert.equal(list.length, 4);
    const names = list.map((b) => b.name).sort();
    assert.deepEqual(names, ['a.png', 'b.jpg', 'c.webp', 'd.jpeg']);
  });

  it('excludes zero-size files', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    fs.writeFileSync(path.join(tmpDir, 'empty.png'), Buffer.alloc(0));
    fs.writeFileSync(path.join(tmpDir, 'valid.png'), Buffer.alloc(100));

    const catalog = createBannerCatalog({ dir: tmpDir });
    const list = catalog.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'valid.png');
  });

  it('excludes files over 1 MB', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    fs.writeFileSync(path.join(tmpDir, 'big.png'), Buffer.alloc(MAX_BANNER_BYTES + 1));
    fs.writeFileSync(path.join(tmpDir, 'small.png'), Buffer.alloc(100));

    const catalog = createBannerCatalog({ dir: tmpDir });
    const list = catalog.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'small.png');
  });

  it('excludes files with unsafe names', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    fs.writeFileSync(path.join(tmpDir, '.hidden.png'), Buffer.alloc(100));
    fs.writeFileSync(path.join(tmpDir, 'valid.png'), Buffer.alloc(100));

    const catalog = createBannerCatalog({ dir: tmpDir });
    const list = catalog.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'valid.png');
  });

  it('sorts banners alphabetically by name', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    fs.writeFileSync(path.join(tmpDir, 'z.png'), Buffer.alloc(100));
    fs.writeFileSync(path.join(tmpDir, 'a.png'), Buffer.alloc(100));
    fs.writeFileSync(path.join(tmpDir, 'm.png'), Buffer.alloc(100));

    const catalog = createBannerCatalog({ dir: tmpDir });
    const list = catalog.list();
    assert.deepEqual(list.map((b) => b.name), ['a.png', 'm.png', 'z.png']);
  });

  it('includes path and size for each banner', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    fs.writeFileSync(path.join(tmpDir, 'test.png'), Buffer.alloc(500));

    const catalog = createBannerCatalog({ dir: tmpDir });
    const list = catalog.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'test.png');
    assert.equal(list[0].path, path.join(tmpDir, 'test.png'));
    assert.equal(list[0].size, 500);
  });
});

describe('createBannerCatalog readdir failure', () => {
  it('returns empty list if readdir fails', () => {
    const fakeFs = {
      statSync: () => ({ isDirectory: () => true }),
      readdirSync: () => { throw new Error('read error'); },
    };
    const catalog = createBannerCatalog({ dir: '/fake', fs: fakeFs });
    assert.deepEqual(catalog.list(), []);
  });
});

describe('createBannerCatalog stat failure', () => {
  it('skips entry if stat fails', () => {
    const fakeFs = {
      statSync: (p) => {
        if (p === '/fake') return { isDirectory: () => true };
        throw new Error('stat error');
      },
      readdirSync: () => [{ name: 'fail.png', isFile: () => true }],
    };
    const catalog = createBannerCatalog({ dir: '/fake', fs: fakeFs });
    assert.deepEqual(catalog.list(), []);
  });
});

describe('resolve', () => {
  let tmpDir;

  after(() => {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true });
      } catch {}
    }
  });

  it('returns banner for a listed name', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    fs.writeFileSync(path.join(tmpDir, 'found.png'), Buffer.alloc(100));

    const catalog = createBannerCatalog({ dir: tmpDir });
    const banner = catalog.resolve('found.png');
    assert.ok(banner);
    assert.equal(banner.name, 'found.png');
  });

  it('returns null for unknown name', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    const catalog = createBannerCatalog({ dir: tmpDir });
    assert.equal(catalog.resolve('nonexistent.png'), null);
  });

  it('returns null for non-string input', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banners-'));
    const catalog = createBannerCatalog({ dir: tmpDir });
    assert.equal(catalog.resolve(null), null);
    assert.equal(catalog.resolve(123), null);
    assert.equal(catalog.resolve({}), null);
  });
});
