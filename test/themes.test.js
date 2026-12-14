import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { THEMES, DEFAULT_THEME, themeById } from '../src/themes.js';

const HEX = /^#[0-9a-f]{6}$/;

describe('themes', () => {
  it('ids are unique lowercase slugs with a label', () => {
    assert.ok(THEMES.length > 0);
    assert.equal(new Set(THEMES.map((t) => t.id)).size, THEMES.length);
    for (const t of THEMES) {
      assert.match(t.id, /^[a-z][a-z0-9-]*$/);
      assert.equal(typeof t.label, 'string');
      assert.ok(t.label.length > 0);
    }
  });

  it('every theme has a complete email palette of hex colours', () => {
    for (const t of THEMES) {
      assert.deepEqual(Object.keys(t.email).sort(), ['accent', 'background', 'muted', 'surface', 'text']);
      for (const [key, colour] of Object.entries(t.email)) assert.match(colour, HEX, `${t.id}.${key}`);
    }
  });

  it('the list, each theme and each palette are frozen', () => {
    assert.ok(Object.isFrozen(THEMES));
    for (const t of THEMES) {
      assert.ok(Object.isFrozen(t));
      assert.ok(Object.isFrozen(t.email));
    }
  });

  it('the default theme exists', () => {
    assert.equal(themeById(DEFAULT_THEME).id, DEFAULT_THEME);
  });

  it('themeById finds every theme and returns null otherwise', () => {
    for (const t of THEMES) assert.equal(themeById(t.id), t);
    for (const bad of ['', 'Classic', 'nope', undefined, null, 5]) assert.equal(themeById(bad), null);
  });
});
