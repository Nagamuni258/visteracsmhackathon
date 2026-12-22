// Names a bump: pothole, speed breaker, metal plate or just the road (flat-road). A small
// neural network trained by ml/train_classifier.mjs; weights in public/models/hazardModel.json.
// extractFeatures() has a twin in HazardModel.java; the model file carries a self-test that
// both check when they load it.

let model = null;
let loading = null;

// Describes the shape of the bump, whatever its strength, plus the strength itself
export function extractFeatures(w) {
  const n = w.length, PARTS = 8;
  let peak = 1e-9;
  for (const v of w) peak = Math.max(peak, Math.abs(v));
  let max = -Infinity, min = Infinity, sumAbs = 0, sumSq = 1e-9, amax = 0, amin = 0, above = 0, crossings = 0;
  const parts = new Array(PARTS).fill(0);
  for (let i = 0; i < n; i++) {
    const v = w[i] / peak, a = Math.abs(v);
    if (v > max) { max = v; amax = i; }
    if (v < min) { min = v; amin = i; }
    sumAbs += a;
    sumSq += v * v;
    if (a > 0.5) above++;
    if (i > 0 && (w[i - 1] >= 0) !== (v >= 0)) crossings++;
    parts[Math.floor((i * PARTS) / n)] += v * v;
  }
  return [
    max, min, max - min, sumAbs / n, crossings / (n - 1), amax / (n - 1), amin / (n - 1), (amax - amin) / (n - 1),
    above / n, 1 / Math.sqrt(sumSq / n), Math.log(peak), ...parts.map(p => p / sumSq)
  ];
}

function forward(m, feats) {
  const x = feats.map((v, i) => (v - m.featureMean[i]) / m.featureStd[i]);
  const hidden = m.b1.map((b, j) => {
    let s = b;
    for (let i = 0; i < x.length; i++) s += x[i] * m.W1[i][j];
    return Math.tanh(s);
  });
  const logits = m.b2.map((b, k) => {
    let s = b;
    for (let j = 0; j < hidden.length; j++) s += hidden[j] * m.W2[j][k];
    return s;
  });
  const max = Math.max(...logits);
  const exps = logits.map(z => Math.exp(z - max));
  const total = exps.reduce((a, b) => a + b, 0);
  return exps.map(e => e / total);
}

export function verifyModel(m) {
  const { window, features, predicted } = m.selfTest || {};
  if (!window) return true;
  const f = extractFeatures(window);
  const featOk = f.every((v, i) => Math.abs(v - features[i]) < 1e-3);
  const probs = forward(m, f);
  const cls = m.classes[probs.indexOf(Math.max(...probs))];
  return featOk && cls === predicted;
}

export async function loadHazardModel(url = 'models/hazardModel.json') {
  if (model) return model;
  if (loading) return loading;
  loading = (async () => {
    try {
      const res = await fetch(url);
      const m = await res.json();
      if (!verifyModel(m)) {
        console.warn('Hazard model self-test failed; falling back to rules');
        return null;
      }
      model = m;
      console.log(`🧠 Hazard model loaded (${m.dataSource}, test acc ${m.testAccuracy})`);
      return model;
    } catch (e) {
      console.warn('Hazard model unavailable, using rules:', e.message);
      return null;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

export function setHazardModel(m) {
  model = m;
}

// A simulated bump the model names correctly, for the test buttons
export const exampleBump = type => (model && model.examples && model.examples[type]) || null;

export function getModelInfo() {
  return model ? { dataSource: model.dataSource, testAccuracy: model.testAccuracy, trainedAt: model.trainedAt, classes: model.classes } : null;
}

export function isModelReady() {
  return !!model;
}

// Returns { type, confidence, probabilities } or null when no model is loaded.
export function classifyWindow(window) {
  if (!model || !window || window.length !== model.windowSize) return null;
  const probs = forward(model, extractFeatures(window));
  const best = probs.indexOf(Math.max(...probs));
  return {
    type: model.classes[best],
    confidence: probs[best],
    probabilities: Object.fromEntries(model.classes.map((c, i) => [c, probs[i]])),
    modelSource: model.dataSource
  };
}
