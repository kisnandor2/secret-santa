import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer } from './helpers/server.js';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const jsDir = path.join(root, 'js');
const jsFiles = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js'));
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

describe('static files', () => {
  let srv;

  before(async () => {
    srv = await startTestServer();
  });

  after(() => srv.close());

  it('GET / returns index.html with security headers, never cached, pointing at this release', async () => {
    const res = await fetch(`${srv.base}/`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.toLowerCase().includes('<!doctype html>'));
    assert.ok(res.headers.get('content-security-policy'));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { prefix } = srv.app.assets;
    assert.ok(body.includes(`src="${prefix}/js/main.js"`));
    assert.ok(body.includes(`href="${prefix}/style.css"`));
    assert.ok(body.includes(`src="${prefix}/vendor/confetti.browser.min.js"`));
  });

  it('/index.html is the same page as /', async () => {
    const [a, b] = await Promise.all([fetch(`${srv.base}/`), fetch(`${srv.base}/index.html`)]);
    assert.equal(await b.text(), await a.text());
    assert.equal(b.headers.get('cache-control'), 'no-store');
  });

  it('this release serves its files under its prefix, cacheable for good', async () => {
    const res = await fetch(`${srv.base}${srv.app.assets.prefix}/js/main.js`);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').startsWith('text/javascript'));
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.ok(res.headers.get('content-security-policy'));
  });

  it('another release prefix, or a missing file under this one, is a 404, never the page', async () => {
    for (const url of ['/a/000000000000/js/main.js', `${srv.app.assets.prefix}/js/nope.js`, '/a/']) {
      const res = await fetch(`${srv.base}${url}`);
      assert.equal(res.status, 404, url);
      assert.ok(!(await res.text()).toLowerCase().includes('<!doctype html>'), url);
    }
  });

  it('unversioned files still answer, but are never cached', async () => {
    const res = await fetch(`${srv.base}/js/main.js`);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').startsWith('text/javascript'));
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('unknown GET returns the SPA index, never cached', async () => {
    const res = await fetch(`${srv.base}/unknown-path`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.toLowerCase().includes('<!doctype html>'));
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('deep link returns the SPA index', async () => {
    const res = await fetch(`${srv.base}/some/deep/path`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.toLowerCase().includes('<!doctype html>'));
  });

  it('static files have security headers', async () => {
    const res = await fetch(`${srv.base}/style.css`);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-security-policy'));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });
});

describe('frontend safety', () => {
  it('public/js has modules', () => {
    assert.ok(jsFiles.length > 0);
  });

  it('no unsafe DOM sinks in public/js', () => {
    for (const f of jsFiles) {
      const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
      for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
        assert.ok(!src.includes(bad), `${f} must not contain ${bad}`);
      }
    }
  });

  it('index.html is CSP-clean', () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
    assert.ok(scripts.length > 0);
    for (const m of scripts) assert.match(m[1], /\bsrc\s*=/, `inline script: ${m[0]}`);
    assert.doesNotMatch(html, /\sstyle\s*=/i, 'inline style attribute');
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'inline event handler attribute');
  });

  it('index.html references the main module and the vendored confetti', () => {
    assert.match(html, /<script\b[^>]*type="module"[^>]*src="js\/main\.js"|<script\b[^>]*src="js\/main\.js"[^>]*type="module"/);
    assert.match(html, /<script\b[^>]*src="vendor\/confetti\.browser\.min\.js"/);
  });

  it('every relative import in public/js resolves', () => {
    const re = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    for (const f of jsFiles) {
      const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
      for (const m of src.matchAll(re)) {
        const spec = m[1];
        if (!spec.startsWith('.')) continue;
        assert.ok(fs.existsSync(path.resolve(jsDir, spec)), `${f} imports missing ${spec}`);
      }
    }
  });
});
