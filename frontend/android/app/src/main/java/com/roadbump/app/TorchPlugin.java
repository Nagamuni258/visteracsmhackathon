package com.roadbump.app;

import android.content.Context;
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

/** Night flash: blinks the phone's light for a hazard ahead. Needs no permission. blink() -> { shown } */
@CapacitorPlugin(name = "Torch")
public class TorchPlugin extends Plugin {
    private static final int BLINKS = 3;
    private static final long HALF_MS = 220; // about two a second: slower than what can trigger seizures
    private static boolean busy = false;

    @PluginMethod
    public void blink(PluginCall call) {
        JSObject r = new JSObject();
        r.put("shown", blink(getContext()));
        call.resolve(r);
    }

    /** False when there is no light, or the camera is using it. */
    static synchronized boolean blink(Context context) {
        if (busy) return true;
        CameraManager m = (CameraManager) context.getApplicationContext().getSystemService(Context.CAMERA_SERVICE);
        String id = light(m);
        if (id == null) return false;
        try {
            m.setTorchMode(id, true);
        } catch (Exception e) {
            return false;
        }
        busy = true;
        Handler h = new Handler(Looper.getMainLooper());
        for (int i = 1; i < BLINKS * 2; i++) {
            boolean on = i % 2 == 0, last = i == BLINKS * 2 - 1;
            h.postDelayed(() -> {
                try { m.setTorchMode(id, on); } catch (Exception e) { Log.w("RoadBumpTorch", "Light not available: " + e); }
                if (last) busy = false;
            }, i * HALF_MS);
        }
        return true;
    }

    private static String light(CameraManager m) {
        if (m == null) return null;
        try {
            for (String id : m.getCameraIdList()) {
                CameraCharacteristics c = m.getCameraCharacteristics(id);
                Integer facing = c.get(CameraCharacteristics.LENS_FACING);
                if (Boolean.TRUE.equals(c.get(CameraCharacteristics.FLASH_INFO_AVAILABLE)) && facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) return id;
            }
        } catch (Exception e) {
            Log.w("RoadBumpTorch", "No light", e);
        }
        return null;
    }
}
