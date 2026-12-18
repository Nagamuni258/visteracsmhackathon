// Classifier tests: run with `npm test` in frontend/.
// The model JSON carries a fixture produced by ml/train_classifier.py; the JS
// feature code must reproduce it exactly or the deployed model is wrong.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractFeatures, verifyModel, setHazardModel, classifyWindow } from '../src/ml/hazardClassifier.js';

const model = JSON.parse(readFileSync(new URL('../public/models/hazardModel.json', import.meta.url), 'utf8'));
setHazardModel(model);

// Deterministic pseudo-random noise so the tests never flake
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 - 0.5; };
}

test('model file is complete', () => {
  assert.deepEqual(model.classes, ['pothole', 'speed-breaker', 'metal-plate', 'flat-road']);
  assert.equal(model.windowSize, 50);
  assert.equal(model.featureMean.length, model.featureNames.length);
  assert.equal(model.W1.length, model.featureNames.length);
  assert.equal(model.W2[0].length, model.classes.length);
});

test('JS features match the Python training code exactly', () => {
  const f = extractFeatures(model.selfTest.window);
  model.selfTest.features.forEach((expected, i) => {
    assert.ok(Math.abs(f[i] - expected) < 1e-4, `feature ${model.featureNames[i]}: ${f[i]} vs ${expected}`);
  });
  assert.equal(verifyModel(model), true);
});

test('self-test window is classified as Python predicted', () => {
  assert.equal(classifyWindow(model.selfTest.window).type, model.selfTest.predicted);
});

test('a quiet road is classified as flat road', () => {
  const r = rng(1);
  const w = Array.from({ length: 50 }, () => r() * 0.08);
  assert.equal(classifyWindow(w).type, 'flat-road');
});

test('a sharp dip then hard rebound is a pothole', () => {
  const w = new Array(50).fill(0);
  for (let i = 10; i < 16; i++) w[i] = -1.0;
  w[16] = 2.6; w[17] = -1.4; w[18] = 1.0; w[19] = -0.5; w[20] = 0.3;
  assert.equal(classifyWindow(w).type, 'pothole');
});

test('probabilities are a valid distribution', () => {
  const r = rng(7);
  const out = classifyWindow(Array.from({ length: 50 }, () => r() * 2));
  const sum = Object.values(out.probabilities).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(out.confidence > 0 && out.confidence <= 1);
});

test('wrong window size is refused rather than guessed', () => {
  assert.equal(classifyWindow(new Array(10).fill(0)), null);
});
