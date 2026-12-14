import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers/server.js';

describe('static files', () => {
  let srv;

  before(async () => {
    srv = await startTestServer();
  });

  after(() => srv.close());

  it('GET / returns index.html with security headers', async () => {
    const res = await fetch(`${srv.base}/`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.toLowerCase().includes('<!doctype html>'));
    assert.ok(res.headers.get('content-security-policy'));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  it('a file under public/js is served', async () => {
    const res = await fetch(`${srv.base}/js/main.js`);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').startsWith('text/javascript'));
  });

  it('unknown GET returns the SPA index', async () => {
    const res = await fetch(`${srv.base}/unknown-path`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.toLowerCase().includes('<!doctype html>'));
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
