package com.roadbump.app;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Reports waiting to be sent, oldest first, as a JSON array of {at, body}.
 * No Android classes here, so the rules can be unit tested.
 */
final class ReportQueue {
    static final int MAX_REPORTS = 200;
    // Unconfirmed hazards fade after 7 days on the server, so older ones are not worth sending
    static final long MAX_AGE_MS = 7L * 24 * 3600 * 1000;
    private static final int MAX_FAILURES_PER_RUN = 3;

    enum Result { SENT, REJECTED, RETRY, STOP }

    interface Store { String load(); void save(String json); }
    interface Sender { Result send(JSONObject body); }

    private ReportQueue() { }

    static void add(Store store, JSONObject body, long now) {
        JSONArray q = read(store);
        try {
            q.put(new JSONObject().put("at", now).put("body", body));
        } catch (Exception e) {
            return;
        }
        while (q.length() > MAX_REPORTS) q.remove(0);
        store.save(q.toString());
    }

    static int size(Store store) {
        return read(store).length();
    }

    /** Sends what it can. The store is updated after every report, so being killed midway loses nothing. */
    static int drain(Store store, Sender sender, long now) {
        JSONArray q = read(store);
        int sent = 0, failures = 0, i = 0;
        while (i < q.length()) {
            JSONObject item = q.optJSONObject(i);
            JSONObject body = item == null ? null : item.optJSONObject("body");
            Result r = body == null || now - item.optLong("at") > MAX_AGE_MS ? Result.REJECTED : sender.send(body);
            if (r == Result.STOP) break;
            if (r == Result.RETRY) {
                // Keep it, but do not let one bad report block the ones behind it
                if (++failures >= MAX_FAILURES_PER_RUN) break;
                i++;
                continue;
            }
            if (r == Result.SENT) sent++;
            q.remove(i);
            store.save(q.toString());
        }
        return sent;
    }

    /** What to do with a report after the server (or a Wi-Fi login page) answered. */
    static Result judge(int status, String response) {
        if (status >= 200 && status < 300) {
            try {
                if (new JSONObject(response).optBoolean("success")) return Result.SENT;
            } catch (Exception ignored) { /* not our server */ }
            return Result.STOP;
        }
        if (status == 429 || (status >= 300 && status < 400)) return Result.STOP;
        if (status == 401 || status == 408 || status >= 500) return Result.RETRY;
        return Result.REJECTED;
    }

    private static JSONArray read(Store store) {
        try {
            return new JSONArray(store.load());
        } catch (Exception e) {
            return new JSONArray();
        }
    }
}
