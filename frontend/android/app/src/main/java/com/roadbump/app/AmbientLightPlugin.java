package com.roadbump.app;

import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.WindowManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Reports ambient light (lux) and screen brightness so the app only flashes
 * the screen for hazards when it is actually dark (brightness < 20%).
 */
@CapacitorPlugin(name = "AmbientLight")
public class AmbientLightPlugin extends Plugin {
    private static final float LOW_BRIGHTNESS = 0.20f;
    private static final float LOW_LUX = 10f;

    @PluginMethod
    public void getLightLevel(PluginCall call) {
        final float brightness = readBrightness();
        SensorManager sm = (SensorManager) getContext().getSystemService(Context.SENSOR_SERVICE);
        Sensor light = sm != null ? sm.getDefaultSensor(Sensor.TYPE_LIGHT) : null;
        if (light == null) {
            resolve(call, brightness, -1f);
            return;
        }
        final Handler main = new Handler(Looper.getMainLooper());
        final boolean[] done = {false};
        final SensorEventListener listener = new SensorEventListener() {
            @Override
            public void onSensorChanged(SensorEvent e) {
                if (done[0]) return;
                done[0] = true;
                sm.unregisterListener(this);
                resolve(call, brightness, e.values[0]);
            }

            @Override
            public void onAccuracyChanged(Sensor s, int a) { }
        };
        sm.registerListener(listener, light, SensorManager.SENSOR_DELAY_NORMAL);
        // Light sensors only report on change; don't wait forever.
        main.postDelayed(() -> {
            if (done[0]) return;
            done[0] = true;
            sm.unregisterListener(listener);
            resolve(call, brightness, -1f);
        }, 800);
    }

    private float readBrightness() {
        try {
            if (getActivity() != null) {
                WindowManager.LayoutParams lp = getActivity().getWindow().getAttributes();
                if (lp.screenBrightness >= 0) return lp.screenBrightness;
            }
            int sys = Settings.System.getInt(getContext().getContentResolver(), Settings.System.SCREEN_BRIGHTNESS);
            return sys / 255f;
        } catch (Exception e) {
            return -1f;
        }
    }

    private void resolve(PluginCall call, float brightness, float lux) {
        JSObject r = new JSObject();
        r.put("brightness", brightness);
        r.put("lux", lux);
        boolean dim = brightness >= 0 && brightness < LOW_BRIGHTNESS;
        boolean dark = lux >= 0 && lux < LOW_LUX;
        r.put("lowLight", dim || dark);
        call.resolve(r);
    }
}
