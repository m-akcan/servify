package cloud.servify.app;

import android.util.Log;

import androidx.annotation.NonNull;

import org.json.JSONObject;
import org.unifiedpush.android.connector.FailedReason;
import org.unifiedpush.android.connector.PushService;
import org.unifiedpush.android.connector.data.PublicKeySet;
import org.unifiedpush.android.connector.data.PushEndpoint;
import org.unifiedpush.android.connector.data.PushMessage;

import java.nio.charset.StandardCharsets;

/**
 * What the UnifiedPush distributor (e.g. the ntfy app) delivers. The connector library has already decrypted the
 * message with this app's Web Push keys (RFC 8291), so the push server only ever saw ciphertext. A new endpoint is
 * stored and handed to Servify by the app the next time it is open; meanwhile the 15-minute check keeps alerts coming.
 */
public class AlertPushService extends PushService {
    private static final String TAG = "PushAlerts";

    @Override
    public void onNewEndpoint(@NonNull PushEndpoint endpoint, @NonNull String instance) {
        try {
            JSONObject ep = new JSONObject();
            ep.put("url", endpoint.getUrl());
            PublicKeySet keys = endpoint.getPubKeySet();
            if (keys != null) {
                ep.put("pubKey", keys.getPubKey());
                ep.put("auth", keys.getAuth());
            }
            ep.put("temporary", endpoint.getTemporary());
            ep.put("ts", System.currentTimeMillis());
            AlertStore.putEndpoint(this, instance, ep);
            PushAlertsPlugin.emit("endpoint", instance, null);
        } catch (Exception e) {
            Log.w(TAG, "could not store the new endpoint: " + e.getMessage());
        }
    }

    @Override
    public void onMessage(@NonNull PushMessage message, @NonNull String instance) {
        if (!message.getDecrypted()) {
            Log.w(TAG, "dropped a push message that could not be decrypted");
            return;
        }
        try {
            JSONObject a = new JSONObject(new String(message.getContent(), StandardCharsets.UTF_8));
            if (AlertStore.config(this, instance) == null) return; // signed out of that server on this phone
            AlertNotifier.show(this, instance, a);
            PushAlertsPlugin.emit("alert", instance, null);
        } catch (Exception e) {
            Log.w(TAG, "unreadable push message: " + e.getMessage());
        }
    }

    @Override
    public void onRegistrationFailed(@NonNull FailedReason reason, @NonNull String instance) {
        try {
            JSONObject ep = new JSONObject();
            ep.put("failed", reason.name());
            ep.put("ts", System.currentTimeMillis());
            AlertStore.putEndpoint(this, instance, ep);
        } catch (Exception ignored) {
        }
        PushAlertsPlugin.emit("registrationFailed", instance, reason.name());
    }

    @Override
    public void onUnregistered(@NonNull String instance) {
        AlertStore.putEndpoint(this, instance, null);
        PushAlertsPlugin.emit("unregistered", instance, null);
    }
}
