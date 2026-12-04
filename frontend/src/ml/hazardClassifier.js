// ============================================================================
// RoadBump 4-class impact classifier (pothole / speed-breaker / metal-plate /
// flat-road). Runs the MLP trained by ml/train_classifier.py, whose weights
// live in public/models/hazardModel.json.
//
// extractFeatures() MUST match features() in ml/train_classifier.py and
// HazardModel.java -- the model JSON carries a selfTest fixture that
// verifyModel() checks on load.
// ============================================================================

let model = null;
let loading = null;

export function extractFeatures(w) {
  const n = w.length;
  let mx = -Infinity, mn = Infinity, sumAbs = 0, sumSq = 0, sum = 0;
  let amax = 0, amin = 0, maxAbs = 0, above = 0, zc = 0, firstSq = 0;
  for (let i = 0; i < n; i++) {
    const v = w[i];
    if (v > mx) { mx = v; amax = i; }
    if (v < mn) { mn = v; amin = i; }
    const a = Math.abs(v);
    sumAbs += a;
    sumSq += v * v;
    sum += v;
    if (a > maxAbs) maxAbs = a;
    if (a > 0.5) above++;
    if (i < Math.floor(n / 2)) firstSq += v * v;
    if (i > 0 && (w[i - 1] >= 0) !== (v >= 0)) zc++;
  }
  const mean = sum / n;
  let varSum = 0;
  for (let i = 0; i < n; i++) varSum += (w[i] - mean) ** 2;
  const rms = Math.sqrt(sumSq / n);
  return [
    mx, mn, mx - mn, sumAbs / n, rms, Math.sqrt(varSum / n),
    zc / (n - 1), amax / (n - 1), amin / (n - 1), (amax - amin) / (n - 1),
    firstSq / (sumSq + 1e-9), above / n, maxAbs / (rms + 1e-6)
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
