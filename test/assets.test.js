import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAssets } from '../src/assets.js';

const INDEX = '<link rel="stylesheet" href="style.css"><script src="vendor/x.js"></script>'
  + '<script type="module" src="js/main.js"></script><a href="https://example.com/">x</a>'
  + '<a href="/api/ping">y</a><a href="#top">z</a><img src="data:image/png;base64,AA==">';

function site(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

describe('loadAssets', () => {
  it('names the release by a 12-character content hash and serves it under /a/<version>', (t) => {
    const assets = loadAssets({ publicDir: site(t, { 'index.html': INDEX, 'js/main.js': 'a' }) });
    assert.match(assets.version, /^[0-9a-f]{12}$/);
    assert.equal(assets.prefix, `/a/${assets.version}`);
    assert.ok(Object.isFrozen(assets));
  });

  it('points relative src and href in index.html at the release prefix, and nothing else', (t) => {
    const { prefix, indexHtml } = loadAssets({ publicDir: site(t, { 'index.html': INDEX }) });
    assert.ok(indexHtml.includes(`href="${prefix}/style.css"`));
    assert.ok(indexHtml.includes(`src="${prefix}/vendor/x.js"`));
    assert.ok(indexHtml.includes(`src="${prefix}/js/main.js"`));
    assert.ok(indexHtml.includes('href="https://example.com/"'));
    assert.ok(indexHtml.includes('href="/api/ping"'));
    assert.ok(indexHtml.includes('href="#top"'));
    assert.ok(indexHtml.includes('src="data:image/png;base64,AA=="'));
  });

  it('the same files give the same version', (t) => {
    const files = { 'index.html': INDEX, 'js/main.js': 'a', 'style.css': 'b' };
    assert.equal(loadAssets({ publicDir: site(t, files) }).version, loadAssets({ publicDir: site(t, files) }).version);
  });

  it('any change in any file, in a name or in a folder gives a new version', (t) => {
    const base = { 'index.html': INDEX, 'js/main.js': 'a', 'js/deep/x.js': 'c' };
    const v = loadAssets({ publicDir: site(t, base) }).version;
    for (const changed of [
      { ...base, 'js/main.js': 'A' },
      { ...base, 'js/deep/x.js': 'C' },
      { 'index.html': INDEX, 'js/main2.js': 'a', 'js/deep/x.js': 'c' },
      { ...base, 'extra.css': '' },
    ]) {
      assert.notEqual(loadAssets({ publicDir: site(t, changed) }).version, v, JSON.stringify(Object.keys(changed)));
    }
  });

  it('fails at startup when index.html is missing', (t) => {
    assert.throws(() => loadAssets({ publicDir: site(t, { 'js/main.js': 'a' }) }), { code: 'ENOENT' });
  });
});
