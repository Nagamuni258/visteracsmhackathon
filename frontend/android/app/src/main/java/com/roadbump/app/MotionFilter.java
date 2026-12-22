package com.roadbump.app;

/** Same as MotionFilter in src/utils/motion.js: up/down movement in g at 100 samples per second, however the phone is mounted. */
final class MotionFilter {
    private static final double G = 9.80665;
    private static final double STEP_MS = 10;

    interface Sink { void sample(double g); }

    double[] up; // slow average of gravity: which way is up
    private double baseline, lastValue, lastTime = Double.NaN, next;

    void push(double x, double y, double z, double timeMs, Sink out) {
        if (up == null) up = new double[]{x, y, z};
        else {
            up[0] = 0.98 * up[0] + 0.02 * x;
            up[1] = 0.98 * up[1] + 0.02 * y;
            up[2] = 0.98 * up[2] + 0.02 * z;
        }
        double len = Math.sqrt(up[0] * up[0] + up[1] * up[1] + up[2] * up[2]);
        double vertical = (x * up[0] + y * up[1] + z * up[2]) / (len == 0 ? 1 : len);
        double t0 = lastTime, v0 = lastValue;
        lastTime = timeMs;
        lastValue = vertical;
        if (Double.isNaN(t0) || timeMs <= t0 || timeMs - t0 > 200) { // first reading or a gap
            baseline = vertical;
            next = timeMs + STEP_MS;
            return;
        }
        while (next <= timeMs) {
            double v = v0 + (vertical - v0) * ((next - t0) / (timeMs - t0));
            baseline = 0.85 * baseline + 0.15 * v;
            out.sample((v - baseline) / G);
            next += STEP_MS;
        }
    }
}
