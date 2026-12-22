package com.roadbump.app;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.LinkedHashSet;
import java.util.Set;

/**
 * About every half hour, when there is internet, asks the server whether anything happened to
 * the hazards this phone reported or commented on. Works with the app closed.
 */
public class NewsJob extends JobService {
    private static final int JOB_ID = 4301;
    private static final long EVERY_MS = 30 * 60_000;
    private static final int MAX_IDS = 100;

    static void schedule(Context ctx) {
        JobScheduler jobs = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (jobs == null) return;
        if (!prefs(ctx).getBoolean("notify", true) || watched(ctx).isEmpty()) { jobs.cancel(JOB_ID); return; }
        if (jobs.getPendingJob(JOB_ID) != null) return; // scheduling again would restart the half hour
        jobs.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(ctx, NewsJob.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPeriodic(EVERY_MS).setPersisted(true).build());
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(HazardDetectionService.PREFS, Context.MODE_PRIVATE);
    }

    /** Newest first: what the app knows, plus background reports it has not collected yet. */
    private static Set<String> watched(Context ctx) {
        Set<String> ids = new LinkedHashSet<>(ReportKeys.all(ctx).keySet());
        try {
            JSONArray a = new JSONArray(prefs(ctx).getString("watch", "[]"));
            for (int i = 0; i < a.length(); i++) ids.add(a.getString(i));
        } catch (Exception e) {
            Log.w("RoadBumpNews", "Watch list not readable", e);
        }
        return ids;
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        SharedPreferences p = prefs(this);
        JSONArray ids = new JSONArray();
        for (String id : watched(this)) if (ids.length() < MAX_IDS) ids.put(id);
        if (ids.length() == 0 || !Notices.allowed(this)) return false;
        try {
            JSONObject body = new JSONObject().put("ids", ids).put("deviceId", p.getString("deviceId", ""));
            if (p.contains("newsSince")) body.put("since", p.getString("newsSince", ""));
            ReportSender.request(this, "/updates", body, answer -> {
                try {
                    if (answer != null) show(new JSONObject(answer));
                } catch (Exception e) {
                    Log.w("RoadBumpNews", "Answer not usable: " + e);
                }
                jobFinished(params, false);
            });
            return true;
        } catch (Exception e) {
            Log.w("RoadBumpNews", "Could not ask for news", e);
            return false;
        }
    }

    private void show(JSONObject answer) throws Exception {
        if (!answer.optBoolean("success")) return;
        JSONArray data = answer.getJSONArray("data");
        for (int i = 0; i < data.length(); i++) {
            JSONObject n = data.getJSONObject(i);
            Notices.news(this, n.getString("id"), n.optString("type"), n.getString("kind"), n.optString("text"));
        }
        // The server's own clock, so nothing is missed or told twice when the phone's is wrong
        prefs(this).edit().putString("newsSince", answer.getString("now")).apply();
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false; // the next one asks from the same moment
    }
}
