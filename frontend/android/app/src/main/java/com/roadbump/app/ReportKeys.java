package com.roadbump.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.util.Map;

/**
 * Delete keys for reports sent by the background service. The WebView may not be
 * running when a report is sent, so keys wait here (app-private storage) until
 * the web app collects them and can offer "Delete my report".
 */
final class ReportKeys {
    private static final String PREFS = "roadbump_report_keys";

    private ReportKeys() { }

    /** {pinId, deleteKey} from a POST /api/pins response, or null (e.g. merged into another report). */
    static String[] parse(String response) {
        try {
            JSONObject o = new JSONObject(response);
            JSONObject data = o.optJSONObject("data");
            if (!o.optBoolean("success") || data == null) return null;
            String id = data.optString("id", "");
            String key = o.optString("deleteKey", "");
            return id.isEmpty() || !key.matches("[0-9a-f]{48}") ? null : new String[]{id, key};
        } catch (Exception e) {
            return null;
        }
    }

    static void save(Context ctx, String id, String key) {
        // commit(): the process may be killed right after the report
        prefs(ctx).edit().putString(id, key).commit();
    }

    static Map<String, ?> all(Context ctx) {
        return prefs(ctx).getAll();
    }

    static void remove(Context ctx, Iterable<String> ids) {
        SharedPreferences.Editor e = prefs(ctx).edit();
        for (String id : ids) e.remove(id);
        e.apply();
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
