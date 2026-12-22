// The bump classifier and its model file. How well the whole detector works on simulated
// drives is checked in motion.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractFeatures, verifyModel, setHazardModel, classifyWindow } from '../src/ml/hazardClassifier.js';
import { BumpDetector } from '../src/utils/motion.js';

const model = JSON.parse(readFileSync(new URL('../public/models/hazardModel.json', import.meta.url), 'utf8'));
setHazardModel(model);
const SIZE = new BumpDetector().size;

// Deterministic pseudo-random noise so the tests never flake
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 - 0.5; };
}

test('model file is complete', () => {
  assert.deepEqual(model.classes, ['pothole', 'speed-breaker', 'metal-plate', 'flat-road']);
  assert.equal(model.windowSize, SIZE);
  assert.equal(extractFeatures(model.selfTest.window).length, model.featureMean.length);
  assert.equal(model.W1.length, model.featureMean.length);
  assert.equal(model.W2[0].length, model.classes.length);
});

test('the model file and the feature code belong together', () => {
  assert.equal(verifyModel(model), true);
  assert.equal(verifyModel({ ...model, selfTest: { ...model.selfTest, features: model.selfTest.features.map(v => v + 0.1) } }), false);
});

test('strength does not change the shape features', () => {
  const a = extractFeatures(model.selfTest.window), b = extractFeatures(model.selfTest.window.map(v => v * 0.5));
  a.forEach((v, i) => i !== 10 && assert.ok(Math.abs(v - b[i]) < 1e-9, `feature ${i}`));
});

test('a quiet road is classified as flat road', () => {
  const r = rng(1);
  assert.equal(classifyWindow(Array.from({ length: SIZE }, () => r() * 0.08)).type, 'flat-road');
});

test('probabilities are a valid distribution', () => {
  const r = rng(7);
  const out = classifyWindow(Array.from({ length: SIZE }, () => r() * 2));
  const sum = Object.values(out.probabilities).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(out.confidence > 0 && out.confidence <= 1);
});

test('wrong window size is refused rather than guessed', () => {
  assert.equal(classifyWindow(new Array(10).fill(0)), null);
});
