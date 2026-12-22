package com.roadbump.app;

import android.content.Context;
import android.content.pm.PackageManager;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * The phone's flashlight. Needs no permission.
 *   set({ on })   rejects when there is none, or while the camera is in use
 *   addListener('change', cb) -> { on, available }   also when another app switches it
 */
@CapacitorPlugin(name = "Torch")
public class TorchPlugin extends Plugin {
    private CameraManager manager;
    private String cameraId;
    private boolean ours; // switched on here, so switched off when the app closes

    private final CameraManager.TorchCallback callback = new CameraManager.TorchCallback() {
        @Override public void onTorchModeChanged(String id, boolean on) { if (id.equals(cameraId)) tell(on, true); }
        @Override public void onTorchModeUnavailable(String id) { if (id.equals(cameraId)) tell(false, false); }
    };

    @Override
    public void load() {
        if (!getContext().getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)) return;
        manager = (CameraManager) getContext().getSystemService(Context.CAMERA_SERVICE);
        try {
            for (String id : manager.getCameraIdList()) {
                CameraCharacteristics c = manager.getCameraCharacteristics(id);
                boolean flash = Boolean.TRUE.equals(c.get(CameraCharacteristics.FLASH_INFO_AVAILABLE));
                Integer facing = c.get(CameraCharacteristics.LENS_FACING);
                if (flash && facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) { cameraId = id; break; }
            }
            if (cameraId != null) manager.registerTorchCallback(callback, new Handler(Looper.getMainLooper()));
        } catch (Exception e) {
            Log.w("RoadBumpTorch", "No flashlight", e);
        }
    }

    private void tell(boolean on, boolean available) {
        JSObject r = new JSObject();
        r.put("on", on);
        r.put("available", available);
        notifyListeners("change", r, true);
    }

    @PluginMethod
    public void set(PluginCall call) {
        if (cameraId == null) { call.reject("This phone has no flashlight", "none"); return; }
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        try {
            manager.setTorchMode(cameraId, on);
            ours = on;
            call.resolve();
        } catch (Exception e) {
            call.reject("The camera is in use", "busy");
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (cameraId == null) return;
        manager.unregisterTorchCallback(callback);
        if (!ours) return;
        try { manager.setTorchMode(cameraId, false); } catch (Exception ignored) { }
    }
}
