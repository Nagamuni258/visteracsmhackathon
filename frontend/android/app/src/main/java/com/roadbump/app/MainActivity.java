package com.roadbump.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    /** The web app warns and reports by itself while it is on the screen. */
    static volatile boolean visible = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Native RoadBump plugins must be registered before the bridge starts
        registerPlugin(AmbientLightPlugin.class);
        registerPlugin(HazardServicePlugin.class);
        registerPlugin(PermissionsPlugin.class);
        registerPlugin(TorchPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onStart() {
        super.onStart();
        visible = true;
    }

    @Override
    public void onStop() {
        visible = false;
        super.onStop();
    }

    @Override
    public void onResume() {
        super.onResume();
        applySystemFontScale();
    }

    // WebViews ignore Android's font-size setting by default. Follow it (capped
    // at 130% so fixed-height controls stay usable) for users who need larger text.
    private void applySystemFontScale() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        float scale = getResources().getConfiguration().fontScale;
        int zoom = Math.round(Math.max(0.85f, Math.min(scale, 1.3f)) * 100);
        getBridge().getWebView().getSettings().setTextZoom(zoom);
    }
}
