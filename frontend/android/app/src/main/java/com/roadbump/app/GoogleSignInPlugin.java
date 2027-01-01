package com.roadbump.app;

import android.os.CancellationSignal;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.core.content.ContextCompat;
import androidx.credentials.ClearCredentialStateRequest;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.ClearCredentialException;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.NoCredentialException;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

/**
 * Android's own Google account picker.
 * signIn({ clientId }) -> { idToken }, which the server checks. Rejects with the code
 * "cancelled", "no_account" or "failed". signOut() makes the picker ask again next time.
 */
@CapacitorPlugin(name = "GoogleSignIn")
public class GoogleSignInPlugin extends Plugin {
    private static final String TAG = "RoadBumpSignIn";

    @PluginMethod
    public void signIn(PluginCall call) {
        String clientId = call.getString("clientId");
        if (clientId == null || clientId.isEmpty()) {
            call.reject("clientId is missing", "failed");
            return;
        }
        GetCredentialRequest request = new GetCredentialRequest.Builder()
            .addCredentialOption(new GetSignInWithGoogleOption.Builder(clientId).build())
            .build();
        getActivity().runOnUiThread(() -> {
            try {
                CredentialManager.create(getContext()).getCredentialAsync(getActivity(), request, new CancellationSignal(), ContextCompat.getMainExecutor(getContext()),
                    new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                        @Override
                        public void onResult(GetCredentialResponse response) {
                            finish(call, response.getCredential());
                        }

                        @Override
                        public void onError(@NonNull GetCredentialException e) {
                            Log.w(TAG, e.getType() + ": " + e.getMessage());
                            String said = String.valueOf(e.getMessage());
                            // Play services also says "cancelled" when the Google Cloud project does not know this app's signature
                            boolean notSetUp = said.contains("reauth") || said.contains("[16]") || said.contains("[28444]");
                            call.reject(said, e instanceof NoCredentialException ? "no_account" : e instanceof GetCredentialCancellationException && !notSetUp ? "cancelled" : "failed");
                        }
                    });
            } catch (Exception e) {
                Log.w(TAG, "Account picker not available", e);
                call.reject(String.valueOf(e.getMessage()), "failed");
            }
        });
    }

    private void finish(PluginCall call, Credential credential) {
        String type = credential.getType();
        if (credential instanceof CustomCredential && (GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(type) || GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_SIWG_CREDENTIAL.equals(type))) {
            try {
                JSObject r = new JSObject();
                r.put("idToken", GoogleIdTokenCredential.createFrom(credential.getData()).getIdToken());
                call.resolve(r);
                return;
            } catch (Exception e) {
                Log.w(TAG, "Unreadable answer from Google", e);
            }
        }
        call.reject("Unexpected answer from Google", "failed");
    }

    @PluginMethod
    public void signOut(PluginCall call) {
        try {
            CredentialManager.create(getContext()).clearCredentialStateAsync(new ClearCredentialStateRequest(), new CancellationSignal(), ContextCompat.getMainExecutor(getContext()),
                new CredentialManagerCallback<Void, ClearCredentialException>() {
                    @Override
                    public void onResult(Void nothing) {
                        call.resolve();
                    }

                    @Override
                    public void onError(@NonNull ClearCredentialException e) {
                        call.resolve(); // signed out of RoadBump all the same
                    }
                });
        } catch (Exception e) {
            call.resolve();
        }
    }
}
