package com.roadbump.app;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/** The same cases as in test/geo.test.mjs. */
public class SpeedEstimatorTest {
    private static final double M = 1 / 111195.0;

    @Test
    public void drivingStandingAndJumps() {
        SpeedEstimator e = new SpeedEstimator();
        double v = 0;
        for (int s = 0; s <= 10; s++) v = e.push(17.44 + s * 10 * M, 78.38, 8, s * 1000L); // 10 m/s
        assertEquals(36, v, 0.5);
        assertEquals("a jump keeps the last speed", 36, e.push(17.44 + 5000 * M, 78.38, 8, 11_000), 0.5);
        for (int s = 1; s <= 3; s++) v = e.push(17.44 + (5000 + s * 5) * M, 78.38, 4, 11_000 + s * 1000L);
        assertEquals("and it recovers within 3 s", 18, v, 0.5);

        e = new SpeedEstimator();
        for (int s = 0; s <= 20; s++) v = e.push(17.44 + (s % 3) * 3 * M, 78.38, 12, s * 1000L);
        assertEquals("wander while standing", 0, v, 0);

        e = new SpeedEstimator();
        for (int s = 0; s <= 5; s++) e.push(17.44 + s * 10 * M, 78.38, 8, s * 1000L);
        assertEquals("nothing is known after a gap", 0, e.push(17.44 + 9000 * M, 78.38, 8, 600_000), 0);
    }
}
