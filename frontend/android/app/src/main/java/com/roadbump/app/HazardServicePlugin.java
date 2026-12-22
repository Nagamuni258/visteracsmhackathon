package com.roadbump.app;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.Iterator;
import java.util.Map;

/**
 * JS bridge for HazardDetectionService.
 *   start(config)  configure(config)  stop()  isRunning()  speak({ text, lang })  share({ title, text })
 *   testNotification() -> { shown }   addListener('openPin', cb) -> { id }  a notification was tapped
 *   addListener('hazard', cb)  -> { type, confidence, latitude, longitude }
 *   addListener('reportSaved', cb)  a report was accepted; collect its delete key
 *   getReportKeys() -> { keys: { pinId: deleteKey } }   removeReportKeys({ ids })
 */
@CapacitorPlugin(name = "HazardService")
public class HazardServicePlugin extends Plugin {
    private BroadcastReceiver receiver;

    @Override
    public void load() {
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context ctx, Intent i) {
                if (HazardDetectionService.ACTION_REPORT_SAVED.equals(i.getAction())) {
                    notifyListeners("reportSaved", new JSObject());
                    return;
                }
                JSObject d = new JSObject();
                d.put("type", i.getStringExtra("type"));
                d.put("confidence", i.getDoubleExtra("confidence", 0));
                d.put("latitude", i.getDoubleExtra("latitude", 0));
                d.put("longitude", i.getDoubleExtra("longitude", 0));
                notifyListeners("hazard", d);
            }
        };
        IntentFilter f = new IntentFilter(HazardDetectionService.ACTION_HAZARD);
        f.addAction(HazardDetectionService.ACTION_REPORT_SAVED);
        ContextCompat.registerReceiver(getContext(), receiver, f, ContextCompat.RECEIVER_NOT_EXPORTED);
        if (getActivity() != null) openFrom(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        openFrom(intent);
    }

    private void openFrom(Intent intent) {
        String id = intent == null ? null : intent.getStringExtra(Notices.EXTRA_PIN);
        if (id == null) return;
        intent.removeExtra(Notices.EXTRA_PIN); // once, not again when the screen is rebuilt
        JSObject d = new JSObject();
        d.put("id", id);
        notifyListeners("openPin", d, true); // kept until the web app has started
    }

    // Opening the app also sends reports left over from an offline drive
    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        ReportSender.flush(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        try { getContext().unregisterReceiver(receiver); } catch (Exception ignored) { }
    }

    private void saveConfig(PluginCall call) {
        SharedPreferences.Editor e = getContext().getSharedPreferences(HazardDetectionService.PREFS, Context.MODE_PRIVATE).edit()
            .putString("apiBase", call.getString("apiBase", ""))
            .putString("deviceId", call.getString("deviceId", "android-service"))
            .putString("token", call.getString("token", ""))
            .putBoolean("nightFlash", Boolean.TRUE.equals(call.getBoolean("nightFlash", true)))
            .putBoolean("notify", Boolean.TRUE.equals(call.getBoolean("notify", true)))
            .putString("watch", call.getArray("watch", new JSArray()).toString())
            .putBoolean("voice", Boolean.TRUE.equals(call.getBoolean("voice", true)))
            .putInt("quietStart", call.getInt("quietStart", 22))
            .putInt("quietEnd", call.getInt("quietEnd", 5))
            .putString("speechLang", call.getString("speechLang", "en-IN"))
            .putFloat("speedGateKmh", call.getDouble("speedGateKmh", 10.0).floatValue())
            .putFloat("thresholdG", call.getDouble("thresholdG", 0.45).floatValue());
        // Texts in the app's language: phrase_pothole, name_pothole, textTitle, ...
        JSObject texts = call.getObject("texts", new JSObject());
        for (Iterator<String> it = texts.keys(); it.hasNext(); ) {
            String k = it.next();
            e.putString(k, texts.optString(k));
        }
        e.apply();
        NewsJob.schedule(getContext());
    }

    /** Settings changed while the service is running; it reads them on every use. */
    @PluginMethod
    public void configure(PluginCall call) {
        saveConfig(call);
        call.resolve();
    }

    @PluginMethod
    public void testNotification(PluginCall call) {
        JSObject r = new JSObject();
        r.put("shown", Notices.test(getContext()));
        call.resolve(r);
    }

    /** { text, lang } -> { spoken }: false when the phone has no voice for the language. */
    @PluginMethod
    public void speak(PluginCall call) {
        new Handler(Looper.getMainLooper()).post(() ->
            Speaker.get(getContext()).speak(call.getString("text", ""), call.getString("lang", "en-IN"), spoken -> {
                JSObject r = new JSObject();
                r.put("spoken", spoken);
                call.resolve(r);
            }));
    }

    /** Android's share menu: { title, text } */
    @PluginMethod
    public void share(PluginCall call) {
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain")
            .putExtra(Intent.EXTRA_SUBJECT, call.getString("title", ""))
            .putExtra(Intent.EXTRA_TEXT, call.getString("text", ""));
        getActivity().startActivity(Intent.createChooser(send, call.getString("title", "")));
        call.resolve();
    }

    @PluginMethod
    public void start(PluginCall call) {
        Context ctx = getContext();
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            if (getActivity() != null) {
                ActivityCompat.requestPermissions(getActivity(), new String[]{Manifest.permission.ACCESS_FINE_LOCATION}, 7101);
            }
            call.reject("Location permission is needed for background detection. Allow it and try again.");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && getActivity() != null
                && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(getActivity(), new String[]{Manifest.permission.POST_NOTIFICATIONS}, 7102);
        }
        saveConfig(call);
        ContextCompat.startForegroundService(ctx, new Intent(ctx, HazardDetectionService.class));
        JSObject r = new JSObject();
        r.put("running", true);
        call.resolve(r);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), HazardDetectionService.class));
        JSObject r = new JSObject();
        r.put("running", false);
        call.resolve(r);
    }

    @PluginMethod
    public void getReportKeys(PluginCall call) {
        JSObject keys = new JSObject();
        for (Map.Entry<String, ?> e : ReportKeys.all(getContext()).entrySet()) keys.put(e.getKey(), String.valueOf(e.getValue()));
        JSObject r = new JSObject();
        r.put("keys", keys);
        call.resolve(r);
    }

    @PluginMethod
    public void removeReportKeys(PluginCall call) {
        try {
            JSArray ids = call.getArray("ids", new JSArray());
            ReportKeys.remove(getContext(), ids.<String>toList());
            call.resolve();
        } catch (Exception e) {
            call.reject("Invalid ids");
        }
    }

    @PluginMethod
    public void isRunning(PluginCall call) {
        JSObject r = new JSObject();
        r.put("running", HazardDetectionService.running);
        call.resolve(r);
    }
}
