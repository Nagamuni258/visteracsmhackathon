package com.roadbump.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Which hazard to warn about. Same rules as src/utils/geo.js and services/alerts.js. */
final class NearbyHazards {
    static final class Hazard {
        String id, type;
        double lat, lng, heading;
        int level;
        boolean unconfirmed; // only a motion sensor has noticed it so far
    }
    static final class Warning {
        final Hazard hazard;
        final int distance;
        Warning(Hazard h, int d) { hazard = h; distance = d; }
    }

    private volatile List<Hazard> list = Collections.emptyList();
    private final Set<String> announced = new HashSet<>();

    int size() { return list.size(); }

    /** Takes the answer of GET /api/pins. Throws (and keeps the old list) when it is not one. */
    void load(String json) throws Exception {
        JSONObject o = new JSONObject(json);
        if (!o.optBoolean("success")) throw new IllegalArgumentException("not a hazard list");
        JSONArray data = o.getJSONArray("data");
        List<Hazard> fresh = new ArrayList<>();
        for (int i = 0; i < data.length(); i++) {
            JSONObject p = data.getJSONObject(i);
            String status = p.optString("status");
            if ("flagged".equals(status) || "faded".equals(status) || "resolved".equals(status) || "resolved".equals(p.optString("civicStatus"))) continue;
            Hazard h = new Hazard();
            h.id = p.optString("id");
            h.type = p.optString("type");
            h.lat = p.getDouble("latitude");
            h.lng = p.getDouble("longitude");
            h.heading = p.isNull("heading") ? Double.NaN : p.optDouble("heading");
            h.level = p.optInt("severityLevel", 3);
            h.unconfirmed = p.optString("source").matches("(vehicle|background).*") && p.optInt("confirmations", 1) < 2 && !"verified".equals(status) && !"approved".equals(status);
            fresh.add(h);
        }
        list = fresh;
    }

    /** The hazard to announce now, or null. Each one is announced once per approach. */
    Warning next(double lat, double lng, double heading, double speedKmh) {
        double range = alertRange(speedKmh);
        Hazard best = null;
        double bestDistance = Double.MAX_VALUE;
        for (Hazard h : list) {
            if (Math.abs(h.lat - lat) > 0.0045) { announced.remove(h.id); continue; } // 500 m
            double d = distance(lat, lng, h.lat, h.lng);
            if (d > range + 100) announced.remove(h.id);
            if (d > range || d >= bestDistance) continue;
            if (!Double.isNaN(heading)) {
                if (!Double.isNaN(h.heading) && angle(heading, h.heading) >= 120) continue; // opposite lane
                if (d >= 15 && angle(heading, bearing(lat, lng, h.lat, h.lng)) > 60) continue; // behind, or a side street
            }
            best = h;
            bestDistance = d;
        }
        return best != null && announced.add(best.id) ? new Warning(best, (int) Math.round(bestDistance)) : null;
    }

    static double alertRange(double speedKmh) {
        return Math.min(200, Math.max(50, speedKmh / 3.6 * 12));
    }

    static double distance(double lat1, double lng1, double lat2, double lng2) {
        double a = Math.pow(Math.sin(Math.toRadians(lat2 - lat1) / 2), 2)
            + Math.cos(Math.toRadians(lat1)) * Math.cos(Math.toRadians(lat2)) * Math.pow(Math.sin(Math.toRadians(lng2 - lng1) / 2), 2);
        return 2 * 6371000 * Math.asin(Math.sqrt(a));
    }

    static double bearing(double lat1, double lng1, double lat2, double lng2) {
        double p1 = Math.toRadians(lat1), p2 = Math.toRadians(lat2), d = Math.toRadians(lng2 - lng1);
        return (Math.toDegrees(Math.atan2(Math.sin(d) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(d))) + 360) % 360;
    }

    static double angle(double a, double b) {
        return Math.abs(((a - b) % 360 + 540) % 360 - 180);
    }
}
