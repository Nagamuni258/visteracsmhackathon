// Trains the bump classifier and measures the whole detector. Uses the app's own detector
// code, so the model sees exactly what the phone will show it.
//
//   node ml/train_classifier.mjs                    simulated drives only
//   node ml/train_classifier.mjs --real bumps.csv   adds bumps recorded in the app
//                                                   (Sensor check > Help improve detection)
//   node ml/train_classifier.mjs --report           only measures the current model
import { readFileSync, writeFileSync } from 'node:fs';
import { MotionFilter, BumpDetector, SENSITIVITY } from '../frontend/src/utils/motion.js';
import { extractFeatures, setHazardModel, classifyWindow } from '../frontend/src/ml/hazardClassifier.js';
import { simulateDrive, makeRandom, ROADS } from './simulate.mjs';

const FILE = new URL('../frontend/public/models/hazardModel.json', import.meta.url);
export const CLASSES = ['pothole', 'speed-breaker', 'metal-plate', 'flat-road'];
const HAZARDS = CLASSES.slice(0, 3);

export function detect(readings, threshold, classify) {
  const filter = new MotionFilter(), detector = new BumpDetector(), found = [];
  for (const [x, y, z, t] of readings) {
    for (const g of filter.push(x, y, z, t)) {
      const bump = detector.push(g, filter.up, threshold, classify);
      if (bump) found.push({ ...bump, startMs: t - (detector.size - detector.before) * 10 });
    }
  }
  return found;
}
// Did this bump come from the hazard (either axle), and not from the road around it?
const fromHazard = (bump, drive) => bump.startMs > drive.hazardMs - 60 && bump.startMs < drive.hazardMs + (6.5 / (drive.kmh / 3.6)) * 1000 + 250;

function dataset(drives, seed) {
  const r = makeRandom(seed), rows = [];
  for (let i = 0; i < drives; i++) {
    const type = i % 2 ? r.pick(HAZARDS) : null;
    const drive = simulateDrive(r, type ? { type } : { road: r.pick(['normal', 'rough', 'broken', 'broken']), seconds: 8 });
    detect(drive.readings, SENSITIVITY.high * r.uniform(0.9, 1.6), w => {
      rows.push({ window: [...w], label: null });
      return { type: 'flat-road', confidence: 1 };
    }).forEach((bump, k, all) => { rows[rows.length - all.length + k].label = type && fromHazard(bump, drive) ? CLASSES.indexOf(type) : 3; });
  }
  return rows;
}

function train(rows, hidden = 32, epochs = 40) {
  const r = makeRandom(1), X = rows.map(row => extractFeatures(row.window)), d = X[0].length, k = CLASSES.length;
  const mean = X[0].map((_, i) => X.reduce((s, x) => s + x[i], 0) / X.length);
  const std = X[0].map((_, i) => Math.sqrt(X.reduce((s, x) => s + (x[i] - mean[i]) ** 2, 0) / X.length) + 1e-6);
  const Z = X.map(x => x.map((v, i) => (v - mean[i]) / std[i]));
  const matrix = (a, b) => Array.from({ length: a }, () => Array.from({ length: b }, () => r.normal() / Math.sqrt(a)));
  const W1 = matrix(d, hidden), b1 = new Array(hidden).fill(0), W2 = matrix(hidden, k), b2 = new Array(k).fill(0);
  const h = new Array(hidden), p = new Array(k), steps = Z.length * epochs;
  for (let s = 0; s < steps; s++) {
    const rate = 0.02 * (1 - s / steps) + 0.0005, i = Math.floor(r.uniform(0, Z.length)), x = Z[i], y = rows[i].label;
    for (let j = 0; j < hidden; j++) { let v = b1[j]; for (let a = 0; a < d; a++) v += x[a] * W1[a][j]; h[j] = Math.tanh(v); }
    for (let c = 0; c < k; c++) { let v = b2[c]; for (let j = 0; j < hidden; j++) v += h[j] * W2[j][c]; p[c] = v; }
    const top = Math.max(...p), sum = p.reduce((t, v) => t + Math.exp(v - top), 0);
    for (let c = 0; c < k; c++) p[c] = Math.exp(p[c] - top) / sum - (c === y ? 1 : 0);
    for (let j = 0; j < hidden; j++) {
      let g = 0;
      for (let c = 0; c < k; c++) { g += p[c] * W2[j][c]; W2[j][c] -= rate * (p[c] * h[j] + 1e-4 * W2[j][c]); }
      g *= 1 - h[j] * h[j];
      b1[j] -= rate * g;
      for (let a = 0; a < d; a++) W1[a][j] -= rate * (g * x[a] + 1e-4 * W1[a][j]);
    }
    for (let c = 0; c < k; c++) b2[c] -= rate * p[c];
  }
  const round = v => (Array.isArray(v) ? v.map(round) : +v.toFixed(6));
  return { featureMean: round(mean), featureStd: round(std), W1: round(W1), b1: round(b1), W2: round(W2), b2: round(b2) };
}

// The whole detector on new drives, at every sensitivity
export function measure(seed = 99, drives = 300) {
  const out = {};
  for (const [name, threshold] of Object.entries(SENSITIVITY)) {
    const r = makeRandom(seed), row = {};
    for (const type of HAZARDS) {
      let found = 0, named = 0;
      for (let i = 0; i < drives; i++) {
        const drive = simulateDrive(r, { type }), hits = detect(drive.readings, threshold, classifyWindow).filter(b => b.accepted && fromHazard(b, drive));
        if (hits.length) found++;
        if (hits[0]?.type === type) named++;
      }
      row[type] = { found: found / drives, named: named / Math.max(1, found) };
    }
    row.falsePerHour = {};
    for (const road of Object.keys(ROADS)) {
      let wrong = 0;
      for (let i = 0; i < drives / 2; i++) wrong += detect(simulateDrive(r, { road, seconds: 12 }).readings, threshold, classifyWindow).filter(b => b.accepted).length;
      row.falsePerHour[road] = Math.round((wrong / ((drives / 2) * 10.7)) * 3600);
    }
    out[name] = row;
  }
  return out;
}

function print(report) {
  const pc = v => `${Math.round(v * 100)}%`;
  for (const [name, row] of Object.entries(report)) {
    console.log(name.padEnd(7), HAZARDS.map(h => `${h}: found ${pc(row[h].found)}, right name ${pc(row[h].named)}`).join(' | '), '| false per hour', JSON.stringify(row.falsePerHour));
  }
}

function main() {
  const real = process.argv.includes('--real') ? process.argv[process.argv.indexOf('--real') + 1] : null;
  if (!process.argv.includes('--report')) {
    const size = new BumpDetector().size, rows = dataset(24000, 1), test = dataset(4000, 2);
    let source = 'synthetic';
    if (real) {
      const recorded = readFileSync(real, 'utf8').split('\n').map(l => l.trim().split(',')).filter(c => c.length === size + 1 && CLASSES.includes(c[0]))
        .map(c => ({ label: CLASSES.indexOf(c[0]), window: c.slice(1).map(Number) }));
      if (!recorded.length) throw new Error(`No usable rows in ${real}: each needs a name and ${size} numbers`);
      const cut = Math.ceil(recorded.length * 0.8);
      for (let i = 0; i < 20; i++) rows.push(...recorded.slice(0, cut)); // real bumps weigh more than simulated ones
      test.push(...recorded.slice(cut));
      source = `synthetic+real(${recorded.length})`;
    }
    const model = { version: 2, dataSource: source, trainedAt: new Date().toISOString(), windowSize: size, sampleRateHz: 100, classes: CLASSES, ...train(rows) };
    setHazardModel(model);
    const right = test.filter(t => classifyWindow(t.window).type === CLASSES[t.label]).length;
    model.testAccuracy = +(right / test.length).toFixed(4);
    const sample = test.find(t => t.label === 0 && classifyWindow(t.window).type === 'pothole').window.map(v => +v.toFixed(5));
    model.selfTest = { window: sample, features: extractFeatures(sample).map(v => +v.toFixed(6)), predicted: 'pothole' };
    // For the test buttons in the app: bumps that every sensitivity finds and names correctly
    model.examples = Object.fromEntries(HAZARDS.map(type => {
      const good = test.find(b => CLASSES[b.label] === type && Object.values(SENSITIVITY).every(threshold => {
        const detector = new BumpDetector(), hits = [...new Array(120).fill(0), ...b.window, ...new Array(80).fill(0)].map(g => detector.push(g, [0, 0, 1], threshold, classifyWindow)).filter(Boolean);
        return hits.length === 1 && hits[0].accepted && hits[0].type === type && hits[0].confidence > 0.9;
      }));
      if (!good) throw new Error(`No clear example of a ${type}`);
      return [type, good.window.map(v => +v.toFixed(4))];
    }));
    writeFileSync(FILE, JSON.stringify(model));
    console.log(`${rows.length} bumps, accuracy on ${test.length} new ones: ${model.testAccuracy}`);
  } else setHazardModel(JSON.parse(readFileSync(FILE, 'utf8')));
  print(measure());
}

if (process.argv[1]?.endsWith('train_classifier.mjs')) main();
