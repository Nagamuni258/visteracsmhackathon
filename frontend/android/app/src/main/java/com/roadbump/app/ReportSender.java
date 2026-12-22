package com.roadbump.app;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Sends background reports. Each one is stored on the phone first and removed
 * only when the server has answered, so reports made without internet go out later.
 * One thread for the whole process: reports are never sent twice in parallel.
 */
final class ReportSender {
    private static final String TAG = "RoadBumpSender";
    private static final String PREFS = "roadbump_report_queue";
    private static final ExecutorService NET = Executors.newSingleThreadExecutor();
    // Separate, so a slow upload does not hold up the list used for warnings
    private static final ExecutorService READ = Executors.newSingleThreadExecutor();

    private ReportSender() { }

    static void submit(Context context, JSONObject body) {
        Context ctx = context.getApplicationContext();
        NET.execute(() -> {
            try {
                // Made here, not on the server: a repeated send carries the same key, so the
                // server recognises it instead of counting the hazard twice.
                body.put("deleteKey", newKey());
            } catch (Exception e) {
                Log.w(TAG, "Could not add delete key", e);
            }
            ReportQueue.add(store(ctx), body, System.currentTimeMillis());
            drain(ctx);
        });
    }

    static void flush(Context context) {
        Context ctx = context.getApplicationContext();
        NET.execute(() -> drain(ctx));
    }

    interface Body { void received(String body); }

    /** GET from the API. Failures are ignored. */
    static void get(Context context, String path, Body to) {
        request(context, path, null, body -> { if (body != null) to.received(body); });
    }

    /** GET, or POST when there is something to send. Runs off the main thread, answers on it; null when it failed. */
    static void request(Context context, String path, JSONObject send, Body to) {
        SharedPreferences cfg = context.getApplicationContext().getSharedPreferences(HazardDetectionService.PREFS, Context.MODE_PRIVATE);
        String apiBase = cfg.getString("apiBase", ""), token = cfg.getString("token", "");
        READ.execute(() -> {
            String answer = null;
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(apiBase + path).openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(15_000);
                c.setReadTimeout(75_000);
                if (send != null) {
                    c.setRequestMethod("POST");
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", "application/json");
                    if (!token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
                    try (OutputStream os = c.getOutputStream()) { os.write(send.toString().getBytes(StandardCharsets.UTF_8)); }
                }
                if (c.getResponseCode() == 200) answer = read(c.getInputStream(), 4_000_000);
            } catch (Exception e) {
                Log.w(TAG, path + " failed: " + e);
            } finally {
                if (c != null) c.disconnect();
            }
            String result = answer;
            new Handler(Looper.getMainLooper()).post(() -> to.received(result));
        });
    }

    private static void drain(Context ctx) {
        ReportQueue.Store store = store(ctx);
        if (ReportQueue.size(store) == 0) return;
        SharedPreferences cfg = ctx.getSharedPreferences(HazardDetectionService.PREFS, Context.MODE_PRIVATE);
        String apiBase = cfg.getString("apiBase", "");
        String token = cfg.getString("token", "");
        if (apiBase.isEmpty()) return;
        int sent = ReportQueue.drain(store, body -> post(ctx, apiBase, token, body), System.currentTimeMillis());
        Log.i(TAG, "Sent " + sent + " report(s), " + ReportQueue.size(store) + " waiting");
    }

    private static ReportQueue.Result post(Context ctx, String apiBase, String token, JSONObject body) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(apiBase + "/pins").openConnection();
            c.setRequestMethod("POST");
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(15_000);
            c.setReadTimeout(75_000); // the server can take up to a minute to wake
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            if (!token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
            try (OutputStream os = c.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int status = c.getResponseCode();
            String response = status >= 200 && status < 300 ? read(c.getInputStream(), 65_536) : "";
            ReportQueue.Result result = ReportQueue.judge(status, response);
            Log.i(TAG, "Report answered: HTTP " + status + " " + result);
            String[] k = ReportKeys.parse(response);
            if (k != null) {
                ReportKeys.save(ctx, k[0], k[1]);
                ctx.sendBroadcast(new Intent(HazardDetectionService.ACTION_REPORT_SAVED).setPackage(ctx.getPackageName()));
            }
            return result;
        } catch (Exception e) {
            Log.w(TAG, "Not sent, will retry: " + e);
            return ReportQueue.Result.STOP;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static String read(InputStream stream, int max) throws IOException {
        try (InputStream in = stream) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            for (int n; (n = in.read(buf)) > 0 && out.size() < max; ) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static String newKey() {
        byte[] b = new byte[24];
        new SecureRandom().nextBytes(b);
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(Character.forDigit((x >> 4) & 15, 16)).append(Character.forDigit(x & 15, 16));
        return s.toString();
    }

    private static ReportQueue.Store store(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return new ReportQueue.Store() {
            @Override public String load() { return p.getString("queue", "[]"); }
            // commit(): must be on disk before we rely on it; always called off the main thread
            @Override public void save(String json) { p.edit().putString("queue", json).commit(); }
        };
    }
}
