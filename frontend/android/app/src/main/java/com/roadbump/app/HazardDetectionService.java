package com.roadbump.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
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
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.ToneGenerator;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

import java.util.Calendar;
import java.util.Locale;

/**
 * Keeps working with the screen off or another app open: finds bumps with the motion
 * sensor, and warns about hazards ahead. Both follow the same rules as the web app.
 *
 * Battery: the motion sensor runs only while driving, its readings arrive in batches,
 * and GPS slows down while the phone is not moving.
 */
public class HazardDetectionService extends Service implements SensorEventListener, LocationListener {
    public static final String TAG = "RoadBumpService";
    public static final String PREFS = "roadbump_service";
    public static final String ACTION_HAZARD = "com.roadbump.app.HAZARD_DETECTED";
    public static final String ACTION_REPORT_SAVED = "com.roadbump.app.REPORT_SAVED";
    private static final String CHANNEL_ID = "roadbump_detection";
    private static final int NOTIF_ID = 4201;

    private static final double MIN_CONFIDENCE = 0.6;
    private static final double MOVING_KMH = 5;
    private static final long STILL_AFTER_MS = 3 * 60_000;
    private static final long RETRY_EVERY_MS = 2 * 60_000;
    private static final long LIST_MAX_AGE_MS = 5 * 60_000;
    private static final float LIST_RELOAD_M = 5000;
    private static final int LIST_RADIUS_KM = 10;
    private static final String[] SEVERITY = {"Minor", "Moderate", "Severe", "Critical"};
    private static final long[][] VIBRATION = {{0, 80}, {0, 120, 80, 120}, {0, 200, 100, 200, 100, 200}, {0, 400, 100, 400, 100, 400}};

    public static volatile boolean running = false;

    private SharedPreferences prefs;
    private SensorManager sensorManager;
    private LocationManager locationManager;
    private PowerManager.WakeLock wakeLock;
    private ConnectivityManager.NetworkCallback networkCallback;
    private HazardModel model;

    private final MotionFilter filter = new MotionFilter();
    private final BumpDetector detector = new BumpDetector();
    private final NearbyHazards hazards = new NearbyHazards();
    private int detections = 0;

    private Boolean driving; // null until the first position
    private long lastMoved = 0, lastRetry = 0, listTime = 0;
    private Location lastLocation, headingAnchor, listCenter;
    private double heading = Double.NaN;
    private final SpeedEstimator estimator = new SpeedEstimator(); // some phones give no speed
    private double speedKmh = 0;
    private long sampleTime = 0; // of the reading being processed, same clock as Location

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        try {
            model = HazardModel.load(this);
        } catch (Exception e) {
            Log.e(TAG, "Model failed to load; only warnings will work", e);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannel();
        Notification n = buildNotification(prefs.getString("textWatching", "Watching the road for hazards"));
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
            else startForeground(NOTIF_ID, n);
        } catch (Exception e) {
            // Android does not let a location service restart by itself in the background
            Log.w(TAG, "Not allowed to start now", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running) return START_STICKY;
        running = true;
        sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "roadbump:driving");
            wakeLock.setReferenceCounted(false);
        }
        lastMoved = System.currentTimeMillis();
        setDriving(true);
        watchNetwork();
        Speaker.get(this); // the speech engine needs a moment to start
        return START_STICKY;
    }

    // Send waiting reports as soon as the phone is back online (also fires once at start)
    private void watchNetwork() {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        if (cm == null) return;
        ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                ReportSender.flush(HazardDetectionService.this);
            }
        };
        try {
            cm.registerDefaultNetworkCallback(cb);
            networkCallback = cb;
        } catch (Exception e) {
            Log.w(TAG, "Cannot watch the network; reports are retried on a timer", e);
        }
    }

    @Override
    public void onDestroy() {
        running = false;
        if (sensorManager != null) sensorManager.unregisterListener(this);
        if (locationManager != null) locationManager.removeUpdates(this);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (networkCallback != null) {
            try { getSystemService(ConnectivityManager.class).unregisterNetworkCallback(networkCallback); } catch (Exception ignored) { }
            networkCallback = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ------------------------------------------------------- driving or not
    private void setDriving(boolean now) {
        if (driving != null && driving == now) return;
        driving = now;
        if (sensorManager != null) {
            sensorManager.unregisterListener(this);
            Sensor acc = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
            // 100 per second, delivered every half second so the processor can rest in between
            if (now && acc != null) sensorManager.registerListener(this, acc, 10_000, 500_000);
        }
        if (locationManager != null && ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
            try {
                locationManager.removeUpdates(this);
                locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER, now ? 1000 : 5000, 0, this, Looper.getMainLooper());
            } catch (Exception e) {
                Log.w(TAG, "GPS updates unavailable", e);
            }
        }
        if (!now && wakeLock != null && wakeLock.isHeld()) wakeLock.release();
    }

    @Override
    public void onLocationChanged(Location loc) {
        long now = System.currentTimeMillis();
        lastLocation = loc;
        double estimate = estimator.push(loc.getLatitude(), loc.getLongitude(), loc.getAccuracy(), loc.getTime());
        double reported = loc.hasSpeed() ? loc.getSpeed() * 3.6 : 0;
        speedKmh = reported > 1.5 ? reported : estimate; // many chips say 0 at walking pace
        updateHeading(loc);
        if (speedKmh() >= MOVING_KMH) {
            lastMoved = now;
            // Without it the processor sleeps with the screen off and bumps are missed
            if (wakeLock != null) wakeLock.acquire(60_000);
        }
        setDriving(now - lastMoved < STILL_AFTER_MS);
        if (now - lastRetry > RETRY_EVERY_MS) {
            lastRetry = now;
            ReportSender.flush(this);
        }
        if (!driving) return;
        loadHazards(loc, now);
        // While the app is on the screen it warns by itself
        if (!MainActivity.visible && speedKmh() >= MOVING_KMH) {
            NearbyHazards.Warning w = hazards.next(loc.getLatitude(), loc.getLongitude(), heading, speedKmh());
            if (w != null) warn(w);
        }
    }

    /** The driving direction. Below 8 km/h it is noise; it is remembered through a stop at a junction. */
    private void updateHeading(Location loc) {
        if (speedKmh() < 8) {
            if (headingAnchor != null && (headingAnchor.distanceTo(loc) > 60 || loc.getTime() - headingAnchor.getTime() > 3 * 60_000)) heading = Double.NaN;
            return;
        }
        if (loc.hasBearing()) heading = loc.getBearing();
        else if (headingAnchor != null && headingAnchor.distanceTo(loc) < Math.max(8, loc.getAccuracy())) return;
        else if (headingAnchor != null) heading = (headingAnchor.bearingTo(loc) + 360) % 360;
        headingAnchor = loc;
    }

    private double speedKmh() {
        return speedKmh;
    }

    // ------------------------------------------------------------- warnings
    private void loadHazards(Location loc, long now) {
        boolean far = listCenter == null || listCenter.distanceTo(loc) > LIST_RELOAD_M;
        if (!far && now - listTime < LIST_MAX_AGE_MS) return;
        if (now - listTime < 30_000) return; // the last try was moments ago
        listTime = now;
        String url = String.format(Locale.ROOT, "/pins?lat=%.3f&lng=%.3f&radius=%d", loc.getLatitude(), loc.getLongitude(), LIST_RADIUS_KM);
        ReportSender.get(this, url, body -> {
            try {
                hazards.load(body);
                listCenter = loc;
                Log.i(TAG, hazards.size() + " hazards loaded");
            } catch (Exception e) {
                Log.w(TAG, "Hazard list not usable, keeping the old one: " + e);
            }
        });
    }

    private void warn(NearbyHazards.Warning w) {
        int level = Math.max(1, Math.min(4, w.hazard.level));
        vibrate(level);
        String kind = w.hazard.unconfirmed ? "maybe_" : "phrase_";
        String phrase = prefs.getString(kind + w.hazard.type, prefs.getString(kind + "hazard", "Hazard ahead, {m} meters"));
        String text = phrase.replace("{m}", String.valueOf(Math.max(10, Math.round(w.distance / 10f) * 10)));
        Notices.hazardAhead(this, w.hazard.id, text);
        int hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY);
        if (prefs.getBoolean("nightFlash", true) && (hour >= 19 || hour < 6)) TorchPlugin.blink(this);
        if (quietHours()) return;
        if (!prefs.getBoolean("voice", true)) { tone(); return; }
        Speaker.get(this).speak(text, prefs.getString("speechLang", "en-IN"), spoken -> { if (!spoken) tone(); });
    }

    private boolean quietHours() {
        int start = prefs.getInt("quietStart", 22), end = prefs.getInt("quietEnd", 5), h = Calendar.getInstance().get(Calendar.HOUR_OF_DAY);
        if (start < 0) return false;
        return start > end ? h >= start || h < end : h >= start && h < end;
    }

    private void vibrate(int level) {
        Vibrator v = (Vibrator) getSystemService(VIBRATOR_SERVICE);
        if (v == null) return;
        long[] pattern = VIBRATION[level - 1];
        AudioAttributes alarm = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build(); // others are muted in the background
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) v.vibrate(VibrationEffect.createWaveform(pattern, -1), alarm);
        else v.vibrate(pattern, -1, alarm);
    }

    private void tone() {
        try {
            ToneGenerator g = new ToneGenerator(AudioManager.STREAM_MUSIC, 90);
            g.startTone(ToneGenerator.TONE_PROP_BEEP2, 400);
            new android.os.Handler(Looper.getMainLooper()).postDelayed(g::release, 700);
        } catch (Exception e) {
            Log.w(TAG, "No tone", e);
        }
    }

    // ------------------------------------------------------------ detection
    @Override
    public void onSensorChanged(SensorEvent e) {
        sampleTime = e.timestamp;
        filter.push(e.values[0], e.values[1], e.values[2], e.timestamp / 1e6, this::addSample);
    }

    private void addSample(double g) {
        BumpDetector.Bump bump = detector.push(g, filter.up, prefs.getFloat("thresholdG", 0.45f), this::classify, MIN_CONFIDENCE);
        if (bump != null && bump.accepted) report(bump.vote, bump.peak);
    }

    private BumpDetector.Vote classify(double[] window) {
        if (model == null) return null;
        double[] p = model.predict(window);
        int best = model.argmax(p);
        return new BumpDetector.Vote(model.classes[best], p[best]);
    }

    private void report(BumpDetector.Vote vote, double peak) {
        // While the app is on the screen it reports by itself
        if (MainActivity.visible || lastLocation == null || speedKmh() < prefs.getFloat("speedGateKmh", 10)) return;
        int level = peak >= 2.4 ? 4 : peak >= 1.6 ? 3 : peak >= 0.9 ? 2 : 1;
        detections++;
        String name = prefs.getString("name_" + vote.type, vote.type);
        updateNotification(prefs.getString("textCount", "{n} found. Last: {type}").replace("{n}", String.valueOf(detections)).replace("{type}", name));
        sendBroadcast(new Intent(ACTION_HAZARD).setPackage(getPackageName())
            .putExtra("type", vote.type).putExtra("confidence", vote.confidence)
            .putExtra("latitude", lastLocation.getLatitude()).putExtra("longitude", lastLocation.getLongitude()));
        double[] at = bumpPosition();
        try {
            JSONObject body = new JSONObject()
                .put("type", vote.type)
                .put("latitude", at[0])
                .put("longitude", at[1])
                .put("speed", Math.round(speedKmh() * 10) / 10.0)
                .put("severity", SEVERITY[level - 1])
                .put("severityLevel", level)
                .put("source", "background_service")
                .put("description", String.format(Locale.ROOT, "Detected by phone sensors (%.1f g)", peak))
                .put("deviceId", prefs.getString("deviceId", "android-service"));
            if (!Double.isNaN(heading)) body.put("heading", Math.round(heading));
            ReportSender.submit(this, body);
        } catch (Exception ex) {
            Log.w(TAG, "Could not build report", ex);
        }
    }

    /** Where the bump began: the last position, moved along the road by the time in between. */
    private double[] bumpPosition() {
        double lat = lastLocation.getLatitude(), lng = lastLocation.getLongitude();
        if (Double.isNaN(heading)) return new double[]{lat, lng};
        double s = (sampleTime - lastLocation.getElapsedRealtimeNanos()) / 1e9 - (BumpDetector.SIZE - BumpDetector.BEFORE) / 100.0;
        double m = speedKmh / 3.6 * Math.max(-2, Math.min(2, s)); // a phone with another sensor clock stays close
        return new double[]{
            lat + m * Math.cos(Math.toRadians(heading)) / 111195,
            lng + m * Math.sin(Math.toRadians(heading)) / (111195 * Math.cos(Math.toRadians(lat)))
        };
    }

    @Override public void onAccuracyChanged(Sensor sensor, int accuracy) { }
    @Override public void onStatusChanged(String p, int s, Bundle b) { }
    @Override public void onProviderEnabled(String p) { }
    @Override public void onProviderDisabled(String p) { }

    // --------------------------------------------------------- notification
    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, prefs.getString("textTitle", "Hazard detection"), NotificationManager.IMPORTANCE_LOW);
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text) {
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notice)
            .setContentTitle(prefs.getString("textTitle", "RoadBump detection on"))
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(Notices.open(this, null))
            .build();
    }

    private void updateNotification(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification(text));
    }
}
