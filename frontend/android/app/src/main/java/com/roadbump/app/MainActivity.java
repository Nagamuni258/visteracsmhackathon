package com.roadbump.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Native RoadBump plugins must be registered before the bridge starts
        registerPlugin(AmbientLightPlugin.class);
        registerPlugin(HazardServicePlugin.class);
        registerPlugin(PermissionsPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
