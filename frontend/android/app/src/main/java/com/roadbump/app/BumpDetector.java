package com.roadbump.app;

import java.util.Arrays;

/**
 * Same as BumpDetector in src/utils/motion.js: finds single jolts that stand out from how the
 * road and engine shake anyway, waits until the bump is over, then lets the classifier name it.
 */
final class BumpDetector {
    static final class Vote {
        final String type;
        final double confidence;
        Vote(String type, double confidence) { this.type = type; this.confidence = confidence; }
    }
    static final class Bump {
        Vote vote; // null without a model
        double peak;
        boolean handled, accepted;
    }
    interface Classifier { Vote classify(double[] window); }

    static final int SIZE = 80, BEFORE = 12;

    final double[] window = new double[SIZE];
    private double power = 0.0025; // running average of g squared: the normal shaking
    private long seen = 0;
    private int wait = 0, rest = 0;
    private double[] upBefore;

    /** The jolt needed right now: the chosen sensitivity, or more on a road that shakes a lot. */
    double level(double threshold) { return Math.max(threshold, Math.min(1.5, 4 * Math.sqrt(power))); }

    /** One 100 Hz sample. Returns the bump that just ended, or null. */
    Bump push(double g, double[] up, double threshold, Classifier classifier, double minConfidence) {
        System.arraycopy(window, 1, window, 0, SIZE - 1);
        window[SIZE - 1] = g;
        seen++;
        if (wait > 0) {
            if (--wait > 0) return null;
            Bump b = new Bump();
            for (double v : window) b.peak = Math.max(b.peak, Math.abs(v));
            b.vote = classifier.classify(window);
            b.handled = angle(up, upBefore) > 20; // somebody turned the phone: not the road
            b.accepted = !b.handled && b.vote != null && !"flat-road".equals(b.vote.type) && b.vote.confidence >= minConfidence;
            rest = b.accepted ? 60 : 10; // the same bump must not count twice
            return b;
        }
        // One jolt must not raise the average much, a rough road within a second should
        power += (Math.min(g * g, 9 * power) - power) / 200;
        if (rest > 0) { rest--; return null; }
        if (seen > SIZE && Math.abs(g) >= level(threshold)) {
            wait = SIZE - BEFORE;
            upBefore = Arrays.copyOf(up, 3);
        }
        return null;
    }

    private static double angle(double[] a, double[] b) {
        double len = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) * Math.sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2]);
        double cos = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (len == 0 ? 1 : len);
        return Math.toDegrees(Math.acos(Math.max(-1, Math.min(1, cos))));
    }
}
