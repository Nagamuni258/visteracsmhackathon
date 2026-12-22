package com.roadbump.app;

import java.util.ArrayDeque;

/** Same as SpeedEstimator in src/utils/geo.js: speed from positions, for phones that do not report it. */
final class SpeedEstimator {
    private final ArrayDeque<double[]> fixes = new ArrayDeque<>(); // lat, lng, time
    private double kmh = 0;

    double push(double lat, double lng, double accuracy, long timeMs) {
        fixes.removeIf(f -> timeMs - f[2] > 8000 || f[2] >= timeMs);
        double[] from = fixes.peekFirst();
        fixes.addLast(new double[]{lat, lng, timeMs});
        if (from == null) kmh = 0; // the first position, or the first after a gap
        else if (timeMs - from[2] >= 2500) {
            double d = NearbyHazards.distance(from[0], from[1], lat, lng), v = d / (timeMs - from[2]) * 3600;
            if (d <= Math.max(6, accuracy)) kmh = 0;
            else if (v < 200) kmh = v;
            else while (fixes.size() > 1) fixes.removeFirst(); // a jump is not a speed: measure again from here
        }
        return kmh;
    }
}
