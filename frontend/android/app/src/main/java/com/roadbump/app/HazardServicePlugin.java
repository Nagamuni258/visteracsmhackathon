package com.roadbump.app;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.Map;

/**
 * JS bridge for HazardDetectionService.
 *   start({ apiBase, deviceId, token })  stop()  isRunning()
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
        ctx.getSharedPreferences(HazardDetectionService.PREFS, Context.MODE_PRIVATE).edit()
            .putString("apiBase", call.getString("apiBase", ""))
            .putString("deviceId", call.getString("deviceId", "android-service"))
            .putString("token", call.getString("token", ""))
            .apply();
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
