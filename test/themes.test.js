import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { THEMES, themeById } from '../src/themes.js';

describe('THEMES', () => {
  it('has id and label for each theme', () => {
    assert.ok(THEMES.length > 0);
    for (const theme of THEMES) {
      assert.ok(typeof theme.id === 'string' && theme.id.length > 0);
      assert.ok(typeof theme.label === 'string' && theme.label.length > 0);
    }
  });

  it('is frozen', () => {
    assert.throws(() => { THEMES.push({ id: 'fake', label: 'Fake' }); });
  });
});

describe('themeById', () => {
  it('returns the theme for a known id', () => {
    const classic = themeById('classic');
    assert.ok(classic);
    assert.equal(classic.id, 'classic');
    assert.equal(classic.label, 'Classic Christmas');
  });

  it('returns null for unknown id', () => {
    assert.equal(themeById('nonexistent'), null);
  });

  it('returns null for non-string input', () => {
    assert.equal(themeById(null), null);
    assert.equal(themeById(123), null);
    assert.equal(themeById({}), null);
  });
});
