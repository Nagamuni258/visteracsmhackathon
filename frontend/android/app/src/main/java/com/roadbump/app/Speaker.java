package com.roadbump.app;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import java.util.Locale;

/** Spoken warnings, like a navigation app: music gets quieter while speaking. Use on the main thread. */
final class Speaker {
    interface Result { void done(boolean spoken); }

    private static Speaker instance;
    private final AudioManager audio;
    private final AudioAttributes attributes = new AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
    private AudioFocusRequest focus;
    private TextToSpeech tts;
    private Boolean ready; // null while the speech engine starts
    private Runnable pending;

    static synchronized Speaker get(Context ctx) {
        if (instance == null) instance = new Speaker(ctx.getApplicationContext());
        return instance;
    }

    private Speaker(Context ctx) {
        audio = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        Handler main = new Handler(Looper.getMainLooper());
        tts = new TextToSpeech(ctx, status -> main.post(() -> {
            ready = status == TextToSpeech.SUCCESS;
            if (ready) {
                tts.setAudioAttributes(attributes);
                tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override public void onStart(String id) { }
                    @Override public void onDone(String id) { main.post(Speaker.this::releaseFocus); }
                    @Override public void onError(String id) { main.post(Speaker.this::releaseFocus); }
                });
            }
            if (pending != null) pending.run();
            pending = null;
        }));
    }

    /** result.done(false) when the phone has no voice for this language, so the caller can play a tone instead. */
    void speak(String text, String languageTag, Result result) {
        if (ready == null) {
            pending = () -> speak(text, languageTag, result);
            return;
        }
        if (!ready || tts.setLanguage(Locale.forLanguageTag(languageTag)) < TextToSpeech.LANG_AVAILABLE) {
            result.done(false);
            return;
        }
        requestFocus();
        boolean ok = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "warning") == TextToSpeech.SUCCESS;
        if (!ok) releaseFocus();
        result.done(ok);
    }

    private void requestFocus() {
        if (audio == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (focus == null) focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK).setAudioAttributes(attributes).build();
        audio.requestAudioFocus(focus);
    }

    private void releaseFocus() {
        if (audio != null && focus != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) audio.abandonAudioFocusRequest(focus);
    }
}
