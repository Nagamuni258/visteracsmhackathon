package com.roadbump.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

/** The notifications: hazard ahead (pops up while driving) and news about the user's reports. */
final class Notices {
    static final String EXTRA_PIN = "pinId";
    private static final String WARNINGS = "roadbump_warnings", NEWS = "roadbump_news";
    private static final int WARNING_ID = 4202, TEST_ID = 4203;
    private static final int COLOR = 0xFFF97316;

    private Notices() { }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(HazardDetectionService.PREFS, Context.MODE_PRIVATE);
    }

    /** Wanted in the app's settings and allowed by Android. */
    static boolean allowed(Context ctx) {
        return prefs(ctx).getBoolean("notify", true) && NotificationManagerCompat.from(ctx).areNotificationsEnabled();
    }

    private static void createChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        NotificationChannel warnings = new NotificationChannel(WARNINGS, prefs(ctx).getString("noticeWarnings", "Hazard ahead"), NotificationManager.IMPORTANCE_HIGH);
        warnings.setSound(null, null); // the warning is already spoken and felt
        warnings.enableVibration(false);
        warnings.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(warnings);
        nm.createNotificationChannel(new NotificationChannel(NEWS, prefs(ctx).getString("noticeNews", "Your reports"), NotificationManager.IMPORTANCE_DEFAULT));
    }

    /** Opens the app, on the hazard when there is one. */
    static PendingIntent open(Context ctx, String pinId) {
        Intent i = new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (pinId != null) i.putExtra(EXTRA_PIN, pinId);
        return PendingIntent.getActivity(ctx, pinId == null ? 0 : pinId.hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static NotificationCompat.Builder builder(Context ctx, String channel, String pinId, String title, String text) {
        createChannels(ctx);
        return new NotificationCompat.Builder(ctx, channel)
            .setSmallIcon(R.drawable.ic_notice).setColor(COLOR)
            .setContentTitle(title).setContentText(text)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(open(ctx, pinId)).setAutoCancel(true);
    }

    private static boolean show(Context ctx, String tag, int id, Notification n) {
        if (!allowed(ctx)) return false;
        try {
            NotificationManagerCompat.from(ctx).notify(tag, id, n);
            return true;
        } catch (SecurityException e) {
            return false; // permission taken away a moment ago
        }
    }

    static void hazardAhead(Context ctx, String pinId, String text) {
        show(ctx, null, WARNING_ID, builder(ctx, WARNINGS, pinId, text, prefs(ctx).getString("noticeTap", "Tap to see it on the map"))
            .setPriority(NotificationCompat.PRIORITY_HIGH).setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC).setTimeoutAfter(45_000).build());
    }

    /** kind: comment, verified or repaired. Newer news about the same hazard replaces the older. */
    static void news(Context ctx, String pinId, String type, String kind, String comment) {
        SharedPreferences p = prefs(ctx);
        String name = p.getString("name_" + type, p.getString("name_hazard", "Hazard"));
        String title = p.getString("news_" + kind, "News about your report: {type}").replace("{type}", name);
        show(ctx, kind + pinId, 1, builder(ctx, NEWS, pinId, title, comment.isEmpty() ? p.getString("noticeTap", "Tap to see it on the map") : comment).build());
    }

    static boolean test(Context ctx) {
        SharedPreferences p = prefs(ctx);
        return show(ctx, null, TEST_ID, builder(ctx, WARNINGS, null, p.getString("noticeTest", "RoadBump"), p.getString("noticeTestBody", "Notifications work."))
            .setPriority(NotificationCompat.PRIORITY_HIGH).build());
    }
}
