package com.roadbump.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Background hazard detection: 100 Hz accelerometer + GPS in a foreground
 * service, so detection keeps running with the screen off or the app in the
 * background (the web sensorEngine stops when the WebView is paused).
 *
 * Pipeline mirrors sensorEngine.js: high-pass vertical axis -> 50-sample
 * window -> RMS gate -> HazardModel (same JSON weights) -> POST /api/pins.
 * Only runs detection above MIN_SPEED_KMH so walking / handling the phone
 * doesn't create reports.
 */
public class HazardDetectionService extends Service implements SensorEventListener, LocationListener {
    public static final String TAG = "RoadBumpService";
    public static final String PREFS = "roadbump_service";
    public static final String ACTION_HAZARD = "com.roadbump.app.HAZARD_DETECTED";
    public static final String ACTION_REPORT_SAVED = "com.roadbump.app.REPORT_SAVED";
    private static final String CHANNEL_ID = "roadbump_detection";
    private static final int NOTIF_ID = 4201;

    private static final double ALPHA = 0.85;          // gravity low-pass (same as JS highPassAlpha)
    private static final double RMS_GATE_G = 0.35;      // same as JS thresholdG
    private static final double MIN_CONFIDENCE = 0.6;
    private static final double MIN_SPEED_KMH = 10.0;
    private static final long COOLDOWN_MS = 1500;

    public static volatile boolean running = false;

    private SensorManager sensorManager;
    private LocationManager locationManager;
    private HazardModel model;
    private final ExecutorService net = Executors.newSingleThreadExecutor();

    private final double[] window = new double[50];
    private int filled = 0;
    private double gravityZ = 9.80665;
    private long lastTrigger = 0;
    private Location lastLocation;
    private Location headingAnchor;
    private double heading = Double.NaN;
    private int detections = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        try {
            model = HazardModel.load(this);
            Log.i(TAG, "Model loaded: " + model.dataSource);
        } catch (Exception e) {
            Log.e(TAG, "Model failed to load, service will not classify", e);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannel();
        Notification n = buildNotification("Watching the road for hazards");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(NOTIF_ID, n);
        }

        sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
        Sensor acc = sensorManager != null ? sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) : null;
        if (acc != null) sensorManager.registerListener(this, acc, 10_000); // 100 Hz

        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                && locationManager != null) {
            try {
                locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000, 0, this, Looper.getMainLooper());
            } catch (Exception e) {
                Log.w(TAG, "GPS updates unavailable", e);
            }
        }
        running = true;
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (sensorManager != null) sensorManager.unregisterListener(this);
        if (locationManager != null) locationManager.removeUpdates(this);
        net.shutdown();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ---------------------------------------------------------------- sensors
    @Override
    public void onSensorChanged(SensorEvent e) {
        double z = e.values[2];
        gravityZ = ALPHA * gravityZ + (1 - ALPHA) * z;
        double filtered = (z - gravityZ) / 9.80665;
        System.arraycopy(window, 1, window, 0, window.length - 1);
        window[window.length - 1] = filtered;
        if (filled < window.length) { filled++; return; }

        double sumSq = 0;
        for (double v : window) sumSq += v * v;
        double rms = Math.sqrt(sumSq / window.length);
        long now = System.currentTimeMillis();
        if (rms < RMS_GATE_G || now - lastTrigger < COOLDOWN_MS) return;
        if (speedKmh() < MIN_SPEED_KMH) return;
        lastTrigger = now;
        classifyAndReport(window.clone(), rms);
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) { }

    private double speedKmh() {
        return lastLocation != null && lastLocation.hasSpeed() ? lastLocation.getSpeed() * 3.6 : 0;
    }

    private void classifyAndReport(double[] w, double rms) {
        if (model == null || lastLocation == null) return;
        double[] p = model.predict(w);
        int best = model.argmax(p);
        String type = model.classes[best];
        if ("flat-road".equals(type) || p[best] < MIN_CONFIDENCE) return;

        double peak = 0;
        for (double v : w) peak = Math.max(peak, Math.abs(v));
        int level = peak >= 2.4 ? 4 : peak >= 1.6 ? 3 : peak >= 0.9 ? 2 : 1;
        String[] labels = {"Minor", "Moderate", "Severe", "Critical"};

        detections++;
        updateNotification(detections + " hazard(s) detected this trip. Last: " + type);

        Intent local = new Intent(ACTION_HAZARD).setPackage(getPackageName());
        local.putExtra("type", type);
        local.putExtra("confidence", p[best]);
        local.putExtra("latitude", lastLocation.getLatitude());
        local.putExtra("longitude", lastLocation.getLongitude());
        sendBroadcast(local);

        try {
            JSONObject body = new JSONObject();
            body.put("type", type);
            body.put("latitude", lastLocation.getLatitude());
            body.put("longitude", lastLocation.getLongitude());
            body.put("speed", Math.round(speedKmh() * 10) / 10.0);
            if (!Double.isNaN(heading)) body.put("heading", Math.round(heading));
            body.put("severity", labels[level - 1]);
            body.put("severityLevel", level);
            body.put("confidence", Math.round(p[best] * 100) / 100.0);
            body.put("rmsVibration", Math.round(rms * 100) / 100.0);
            body.put("source", "background_service");
            body.put("description", "Detected by background sensor service (" + model.dataSource + " model)");
            SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
            body.put("deviceId", prefs.getString("deviceId", "android-service"));
            postPin(prefs.getString("apiBase", ""), prefs.getString("token", ""), body);
        } catch (Exception ex) {
            Log.w(TAG, "Could not build report", ex);
        }
    }

    private void postPin(String apiBase, String token, JSONObject body) {
        if (apiBase.isEmpty()) return;
        net.execute(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(apiBase + "/pins").openConnection();
                c.setRequestMethod("POST");
                c.setConnectTimeout(15_000);
                c.setReadTimeout(75_000); // the server can take up to a minute to wake
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                if (!token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
                try (OutputStream os = c.getOutputStream()) {
                    os.write(body.toString().getBytes(StandardCharsets.UTF_8));
                }
                int status = c.getResponseCode();
                Log.i(TAG, "Reported hazard, HTTP " + status);
                if (status == HttpURLConnection.HTTP_CREATED) {
                    String[] k = ReportKeys.parse(readBody(c));
                    if (k != null) {
                        ReportKeys.save(this, k[0], k[1]);
                        sendBroadcast(new Intent(ACTION_REPORT_SAVED).setPackage(getPackageName()));
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Report failed (offline?)", e);
            } finally {
                if (c != null) c.disconnect();
            }
        });
    }

    private static String readBody(HttpURLConnection c) throws java.io.IOException {
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            for (int n; (n = in.read(buf)) > 0 && out.size() < 65_536; ) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    // --------------------------------------------------------------- location
    @Override
    public void onLocationChanged(Location loc) {
        if (loc.hasBearing() && loc.hasSpeed() && loc.getSpeed() > 1.0f) {
            heading = loc.getBearing();
            headingAnchor = loc;
        } else if (headingAnchor == null) {
            headingAnchor = loc;
        } else if (headingAnchor.distanceTo(loc) >= 8) {
            heading = (headingAnchor.bearingTo(loc) + 360) % 360;
            headingAnchor = loc;
        }
        lastLocation = loc;
    }

    @Override public void onStatusChanged(String p, int s, Bundle b) { }
    @Override public void onProviderEnabled(String p) { }
    @Override public void onProviderDisabled(String p) { }

    // ----------------------------------------------------------- notification
    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Hazard detection", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Shown while RoadBump watches the road in the background");
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("RoadBump detection on")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(pi)
            .build();
    }

    private void updateNotification(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification(text));
    }
}
