import { test } from 'node:test';
import assert from 'node:assert/strict';
import { t, setLanguage, _keys, LANGUAGES } from '../src/i18n/index.js';

test('every language defines every English key', () => {
  const en = _keys('en');
  for (const { id } of LANGUAGES) {
    const have = new Set(_keys(id));
    const missing = en.filter(k => !have.has(k));
    assert.deepEqual(missing, [], `${id} is missing ${missing.join(', ')}`);
  }
});

test('placeholders survive translation', () => {
  for (const { id } of LANGUAGES) {
    setLanguage(id);
    assert.ok(t('map.nearby', { n: 7 }).includes('7'), id);
    assert.ok(t('voice.ahead', { type: 'X', m: 50 }).includes('50'), id);
  }
  setLanguage('en');
});

test('unknown language falls back to English', () => {
  setLanguage('zz');
  assert.equal(t('report.send'), 'Send report');
  setLanguage('en');
});
