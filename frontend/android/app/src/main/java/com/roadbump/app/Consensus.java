package com.roadbump.app;

import java.util.ArrayList;
import java.util.List;

/** Same as Consensus in src/utils/motion.js: a bump counts only when two of three looks at it agree. */
final class Consensus {
    static final class Vote {
        final String type;
        final double confidence;
        Vote(String type, double confidence) { this.type = type; this.confidence = confidence; }
    }

    interface Classifier { Vote classify(); }

    private static final int[] OFFSETS = {10, 20, 30};
    private final List<Vote> votes = new ArrayList<>();
    private int count;
    boolean active;
    /** Set when step() returns true: the agreed vote, or null when there is none. */
    Vote result;

    void begin() {
        active = true;
        count = 0;
        votes.clear();
        result = null;
    }

    /** Call once per sample; returns true when the decision is made. */
    boolean step(Classifier c, double minConfidence) {
        if (!active) return false;
        count++;
        if (count != OFFSETS[votes.size()]) return false;
        votes.add(c.classify());
        if (votes.size() < OFFSETS.length) return false;
        active = false;
        for (Vote v : votes) {
            int same = 0;
            Vote best = v;
            if (!good(v, minConfidence)) continue;
            for (Vote o : votes) {
                if (!good(o, minConfidence) || !o.type.equals(v.type)) continue;
                same++;
                if (o.confidence > best.confidence) best = o;
            }
            if (same >= 2) { result = best; break; }
        }
        return true;
    }

    private static boolean good(Vote v, double min) {
        return v != null && !"flat-road".equals(v.type) && v.confidence >= min;
    }
}
