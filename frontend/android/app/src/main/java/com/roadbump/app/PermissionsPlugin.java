package com.roadbump.app;

import android.Manifest;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Runtime permissions for onboarding and recovery screens.
 *   check()                    -> { location, camera, notifications }  ("granted" | "denied" | "prompt" | ...)
 *   request({ permissions })   -> same shape, after the system dialog
 *   openAppSettings()          -> opens this app's page in Android settings
 */
@CapacitorPlugin(
    name = "RoadBumpPermissions",
    permissions = {
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }),
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }),
        @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" })
    }
)
public class PermissionsPlugin extends Plugin {

    private JSObject states() {
        JSObject r = new JSObject();
        r.put("location", getPermissionState("location").toString());
        r.put("camera", getPermissionState("camera").toString());
        // Before Android 13 apps may always post notifications
        r.put("notifications", Build.VERSION.SDK_INT >= 33 ? getPermissionState("notifications").toString() : PermissionState.GRANTED.toString());
        return r;
    }

    @PluginMethod
    public void check(PluginCall call) {
        call.resolve(states());
    }

    @PluginMethod
    public void request(PluginCall call) {
        java.util.List<String> wanted = new java.util.ArrayList<>();
        try {
            org.json.JSONArray arr = call.getArray("permissions", new com.getcapacitor.JSArray());
            for (int i = 0; i < arr.length(); i++) {
                String a = arr.getString(i);
                if ("notifications".equals(a) && Build.VERSION.SDK_INT < 33) continue;
                if (getPermissionState(a) != PermissionState.GRANTED) wanted.add(a);
            }
        } catch (Exception e) {
            call.reject("Invalid permissions list");
            return;
        }
        if (wanted.isEmpty()) {
            call.resolve(states());
            return;
        }
        requestPermissionForAliases(wanted.toArray(new String[0]), call, "afterRequest");
    }

    @PermissionCallback
    private void afterRequest(PluginCall call) {
        call.resolve(states());
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getContext().getPackageName(), null));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }
}
