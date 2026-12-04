"""
RoadBump 4-class road-impact classifier.

Classes: pothole, speed-breaker, metal-plate, flat-road

Input:  a 0.5 s window (50 samples @ 100 Hz) of gravity-removed vertical
        acceleration in g units -- exactly what sensorEngine.js keeps in
        `waveformBuffer`.
Model:  13 hand-crafted features -> standardise -> MLP (16 tanh) -> softmax.
Output: frontend/public/models/hazardModel.json (weights + feature stats).
        The same JSON is read by the web app (JS) and the Android
        background service (Java), so feature code must stay identical in
        all three places: see FEATURE_NAMES below.

DATA IS SYNTHETIC. The waveforms are physically-motivated simulations, not
real recordings. Record real labelled drives and pass them with --real to
retrain once you have them (CSV: label,s0..s49).

Usage:
    python ml/train_classifier.py                 # synthetic only
    python ml/train_classifier.py --real data.csv # synthetic + real
"""
import argparse
import json
import os
from datetime import datetime, timezone

import numpy as np

CLASSES = ["pothole", "speed-breaker", "metal-plate", "flat-road"]
N = 50          # samples per window
FS = 100.0      # Hz
FEATURE_NAMES = [
    "max", "min", "peak_to_peak", "mean_abs", "rms", "std",
    "zero_cross_rate", "argmax_pos", "argmin_pos", "peak_order",
    "first_half_energy", "frac_above_0_5g", "crest_factor",
]

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "frontend", "public", "models", "hazardModel.json")


# ---------------------------------------------------------------- features
def features(w):
    """Must match hazardClassifier.js extractFeatures and HazardModel.java."""
    w = np.asarray(w, dtype=np.float64)
    n = len(w)
    mx, mn = w.max(), w.min()
    absw = np.abs(w)
    rms = np.sqrt(np.mean(w * w))
    mean = w.mean()
    std = np.sqrt(np.mean((w - mean) ** 2))
    zc = 0
    for i in range(1, n):
        if (w[i - 1] >= 0) != (w[i] >= 0):
            zc += 1
    amax = int(np.argmax(w))
    amin = int(np.argmin(w))
    energy = np.sum(w * w) + 1e-9
    first = np.sum(w[: n // 2] ** 2) / energy
    return np.array([
        mx, mn, mx - mn, absw.mean(), rms, std,
        zc / (n - 1), amax / (n - 1), amin / (n - 1), (amax - amin) / (n - 1),
        first, np.mean(absw > 0.5), absw.max() / (rms + 1e-6),
    ])


# ------------------------------------------------------- synthetic signals
def _noise(rng, level):
    return rng.normal(0, level, N)


def _place(rng, pulse):
    """Put a pulse at a random offset inside the 50-sample window."""
    w = np.zeros(N)
    L = len(pulse)
    start = rng.integers(0, max(1, N - L // 2))
    end = min(N, start + L)
    w[start:end] = pulse[: end - start]
    return w


def gen_pothole(rng):
    # Wheel drops into the hole (negative dip), slams the far edge (big
    # positive spike), suspension rings down.
    dur = rng.uniform(0.06, 0.16)
    k = max(4, int(dur * FS))
    depth = rng.uniform(0.4, 1.5)
    hit = rng.uniform(1.0, 3.2)
    t = np.arange(k + 25) / FS
    dip = -depth * np.sin(np.pi * np.clip(t / (k / FS), 0, 1)) * (t < k / FS)
    f = rng.uniform(8, 14)
    ring = hit * np.exp(-(t - k / FS) * rng.uniform(18, 30)) * np.cos(2 * np.pi * f * (t - k / FS))
    ring[t < k / FS] = 0
    return _place(rng, dip + ring) + _noise(rng, rng.uniform(0.03, 0.12))


def gen_speed_breaker(rng):
    # Long smooth hump: up, then down, low frequency, symmetric-ish.
    dur = rng.uniform(0.22, 0.42)
    k = int(dur * FS)
    amp = rng.uniform(0.35, 1.2)
    t = np.arange(k) / k
    pulse = amp * np.sin(2 * np.pi * t) * np.sin(np.pi * t) ** 0.5
    return _place(rng, pulse) + _noise(rng, rng.uniform(0.03, 0.1))


def gen_metal_plate(rng):
    # Short, high-frequency clatter (loose plate / expansion joint).
    k = int(rng.uniform(0.12, 0.3) * FS)
    f = rng.uniform(20, 35)  # near Nyquist -> many sign changes
    amp = rng.uniform(0.5, 1.8)
    t = np.arange(k) / FS
    env = np.exp(-t * rng.uniform(4, 12))
    pulse = amp * env * np.sin(2 * np.pi * f * t + rng.uniform(0, np.pi))
    pulse += rng.normal(0, amp * 0.25, k) * env
    return _place(rng, pulse) + _noise(rng, rng.uniform(0.03, 0.1))


def gen_flat(rng):
    # Normal road: noise + gentle body sway, occasional small bump.
    t = np.arange(N) / FS
    w = _noise(rng, rng.uniform(0.02, 0.18))
    w += rng.uniform(0, 0.15) * np.sin(2 * np.pi * rng.uniform(0.8, 3) * t + rng.uniform(0, 6))
    if rng.random() < 0.3:
        w += _place(rng, rng.uniform(0.1, 0.3) * np.hanning(rng.integers(5, 15)))
    return w


GENERATORS = [gen_pothole, gen_speed_breaker, gen_metal_plate, gen_flat]


def make_dataset(n_per_class, seed):
    rng = np.random.default_rng(seed)
    X, y = [], []
    for c, gen in enumerate(GENERATORS):
        for _ in range(n_per_class):
            X.append(features(gen(rng)))
            y.append(c)
    return np.array(X), np.array(y)


def load_real(path):
    X, y = [], []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            parts = line.strip().split(",")
            if len(parts) != N + 1 or parts[0] not in CLASSES:
                continue
            X.append(features([float(v) for v in parts[1:]]))
            y.append(CLASSES.index(parts[0]))
    return np.array(X), np.array(y)


# ---------------------------------------------------------------- the MLP
def train(X, y, hidden=16, epochs=400, lr=0.05, seed=0):
    rng = np.random.default_rng(seed)
    d, k = X.shape[1], len(CLASSES)
    W1 = rng.normal(0, np.sqrt(1 / d), (d, hidden))
    b1 = np.zeros(hidden)
    W2 = rng.normal(0, np.sqrt(1 / hidden), (hidden, k))
    b2 = np.zeros(k)
    Y = np.eye(k)[y]
    for ep in range(epochs):
        idx = rng.permutation(len(X))
        for s in range(0, len(X), 64):
            b = idx[s:s + 64]
            h = np.tanh(X[b] @ W1 + b1)
            z = h @ W2 + b2
            p = np.exp(z - z.max(1, keepdims=True))
            p /= p.sum(1, keepdims=True)
            g = (p - Y[b]) / len(b)
            gW2, gb2 = h.T @ g, g.sum(0)
            gh = (g @ W2.T) * (1 - h * h)
            gW1, gb1 = X[b].T @ gh, gh.sum(0)
            W2 -= lr * (gW2 + 1e-4 * W2)
            b2 -= lr * gb2
            W1 -= lr * (gW1 + 1e-4 * W1)
            b1 -= lr * gb1
    return W1, b1, W2, b2


def predict(params, X):
    W1, b1, W2, b2 = params
    return np.argmax(np.tanh(X @ W1 + b1) @ W2 + b2, axis=1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--real", help="CSV of real labelled windows: label,s0..s49")
    ap.add_argument("--per-class", type=int, default=2000)
    args = ap.parse_args()

    Xtr, ytr = make_dataset(args.per_class, seed=1)
    Xte, yte = make_dataset(args.per_class // 4, seed=2)
    source = "synthetic"
    if args.real:
        Xr, yr = load_real(args.real)
        if len(Xr):
            cut = int(len(Xr) * 0.8)
            Xtr, ytr = np.vstack([Xtr, Xr[:cut]]), np.concatenate([ytr, yr[:cut]])
            Xte, yte = np.vstack([Xte, Xr[cut:]]), np.concatenate([yte, yr[cut:]])
            source = f"synthetic+real({len(Xr)})"

    mu, sd = Xtr.mean(0), Xtr.std(0) + 1e-6
    params = train((Xtr - mu) / sd, ytr)
    pred = predict(params, (Xte - mu) / sd)
    acc = float(np.mean(pred == yte))
    conf = np.zeros((4, 4), dtype=int)
    for t, p in zip(yte, pred):
        conf[t, p] += 1

    print(f"Test accuracy ({source}): {acc:.3f}")
    print("Confusion (rows=true):", CLASSES)
    print(conf)

    W1, b1, W2, b2 = params
    model = {
        "version": 1,
        "dataSource": source,
        "trainedAt": datetime.now(timezone.utc).isoformat(),
        "testAccuracy": round(acc, 4),
        "windowSize": N,
        "sampleRateHz": FS,
        "classes": CLASSES,
        "featureNames": FEATURE_NAMES,
        "featureMean": mu.round(6).tolist(),
        "featureStd": sd.round(6).tolist(),
        "W1": W1.round(6).tolist(), "b1": b1.round(6).tolist(),
        "W2": W2.round(6).tolist(), "b2": b2.round(6).tolist(),
        # Fixture so the JS/Java ports can self-check their feature code.
        "selfTest": {
            "window": [round(float(v), 6) for v in gen_pothole(np.random.default_rng(7))],
        },
    }
    st = np.array(model["selfTest"]["window"])
    model["selfTest"]["features"] = features(st).round(6).tolist()
    model["selfTest"]["predicted"] = CLASSES[int(predict(params, ((features(st) - mu) / sd)[None])[0])]

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(model, fh)
    print("Wrote", os.path.relpath(OUT, ROOT))


if __name__ == "__main__":
    main()
