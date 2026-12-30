import test from 'node:test';
import assert from 'node:assert/strict';
import { addLayer, goBack, openTab } from '../src/utils/back.js';

test('Back closes the newest layer first, tabs last, then leaves the app', () => {
  const log = [];
  const stop = {};
  const layer = (name, bottom) => { stop[name] = addLayer(() => { log.push(name); stop[name](); }, bottom); };
  layer('sheet'); layer('question'); layer('tab', true);
  assert.deepEqual([goBack(), goBack(), goBack(), goBack()], [true, true, true, false]);
  assert.deepEqual(log, ['question', 'sheet', 'tab']);
});

test('a layer can say there is nothing behind it', () => {
  const stop = addLayer(() => false);
  assert.equal(goBack(), false);
  stop();
});

test('Back goes through the visited tabs once and ends at the HUD', () => {
  assert.deepEqual(['map', 'report', 'map', 'sensor'].reduce(openTab, ['hud']), ['hud', 'report', 'map', 'sensor']);
  assert.deepEqual(openTab(['hud', 'map', 'report'], 'hud'), ['hud']);
});
