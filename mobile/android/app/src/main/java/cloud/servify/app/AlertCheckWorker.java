package cloud.servify.app;

import android.content.Context;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * The 15-minute alert check (Android's minimum interval for background work): for every server with alerts on, ask
 * Servify for this phone's new alerts (GET /api/push/feed with the phone's alerts key, never the device token) and
 * show them. Without a UnifiedPush distributor this is how alerts arrive; with one it catches up on anything a push
 * missed (the phone was off, the push server dropped the subscription). Alerts already shown are skipped by id.
 *
 * TLS like the rest of the app: the system's trust first, then only the CA pinned for exactly that host and port.
 */
public class AlertCheckWorker extends Worker {
    private static final String TAG = "PushAlerts";
    static final String PERIODIC = "servify-alert-check";
    static final String NOW = "servify-alert-check-now";

    public AlertCheckWorker(@NonNull Context ctx, @NonNull WorkerParameters params) {
        super(ctx, params);
    }

    static void schedule(Context ctx) {
        Constraints c = new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
        PeriodicWorkRequest req = new PeriodicWorkRequest.Builder(AlertCheckWorker.class, 15, TimeUnit.MINUTES).setConstraints(c).build();
        WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, req);
    }

    static void cancel(Context ctx) {
        WorkManager.getInstance(ctx).cancelUniqueWork(PERIODIC);
    }

    static void runNow(Context ctx) {
        Constraints c = new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
        WorkManager.getInstance(ctx).enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE, new OneTimeWorkRequest.Builder(AlertCheckWorker.class).setConstraints(c).build());
    }

    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        int shown = 0;
        for (String instance : AlertStore.instances(ctx)) {
            try {
                shown += check(ctx, instance);
            } catch (Exception e) {
                Log.w(TAG, "check failed: " + e.getMessage());
            }
        }
        if (shown > 0) PushAlertsPlugin.emit("alert", null, null);
        return Result.success();
    }

    private static int check(Context ctx, String instance) throws Exception {
        JSONObject cfg = AlertStore.config(ctx, instance);
        if (cfg == null) return 0;
        String base = cfg.optString("url", "");
        String key = cfg.optString("key", "");
        if (base.isEmpty() || key.isEmpty()) return 0;
        long lastId = cfg.optLong("lastId", -1);
        String url = base.replaceAll("/+$", "") + "/api/push/feed" + (lastId >= 0 ? "?since=" + lastId : "");
        JSONObject patch = new JSONObject();
        patch.put("lastCheckAt", System.currentTimeMillis());
        int shown = 0;
        HttpURLConnection c = null;
        try {
            c = open(ctx, url);
            c.setRequestProperty("X-Servify-Alerts-Key", key);
            c.setRequestProperty("Accept", "application/json");
            int status = c.getResponseCode();
            if (status == 401) {
                patch.put("lastError", "signed_out");
                AlertStore.update(ctx, instance, patch);
                return 0;
            }
            if (status != 200) {
                patch.put("lastError", "HTTP " + status);
                AlertStore.update(ctx, instance, patch);
                return 0;
            }
            JSONObject feed = new JSONObject(read(c.getInputStream()));
            long latest = feed.optLong("latestId", lastId);
            JSONArray alerts = feed.optJSONArray("alerts");
            long max = latest;
            if (alerts != null && lastId >= 0) {
                for (int i = 0; i < alerts.length(); i++) {
                    JSONObject a = alerts.getJSONObject(i);
                    max = Math.max(max, a.optLong("id", 0));
                    if (AlertNotifier.show(ctx, instance, a)) shown++;
                }
            }
            AlertStore.advance(ctx, instance, max);
            patch.put("lastError", JSONObject.NULL);
            AlertStore.update(ctx, instance, patch);
            return shown;
        } catch (java.io.IOException e) {
            patch.put("lastError", "unreachable");
            AlertStore.update(ctx, instance, patch);
            return shown;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static HttpURLConnection open(Context ctx, String url) throws Exception {
        URL u = new URL(url);
        String scheme = u.getProtocol();
        if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme)) throw new java.io.IOException("bad address");
        HttpURLConnection c = (HttpURLConnection) u.openConnection();
        if (c instanceof HttpsURLConnection) {
            X509Certificate pinned = ServerTrust.pinned(ctx, ServerTrust.origin(url));
            SSLContext tls = SSLContext.getInstance("TLS");
            tls.init(null, new TrustManager[] { new PinnedTrust(systemTrust(), pinned, ServerTrust.host(url)) }, null);
            ((HttpsURLConnection) c).setSSLSocketFactory(tls.getSocketFactory());
        }
        c.setInstanceFollowRedirects(false); // the alerts key goes nowhere else
        c.setConnectTimeout(15_000);
        c.setReadTimeout(20_000);
        c.setUseCaches(false);
        return c;
    }

    private static String read(InputStream in) throws java.io.IOException {
        try (InputStream s = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = s.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > 2 * 1024 * 1024) throw new java.io.IOException("answer too large");
            }
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    /** System trust first; if that fails, only the CA pinned for this origin (the WebView's rule). */
    private static final class PinnedTrust implements X509TrustManager {
        private final X509TrustManager system;
        private final X509Certificate pinned;
        private final String host;

        PinnedTrust(X509TrustManager system, X509Certificate pinned, String host) {
            this.system = system;
            this.pinned = pinned;
            this.host = host;
        }

        @Override
        public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            try {
                system.checkServerTrusted(chain, authType);
            } catch (CertificateException e) {
                if (pinned == null) throw e;
                String why = ServerTrust.verify(chain == null || chain.length == 0 ? null : chain[0], pinned, host);
                if (why != null) throw new CertificateException(why);
            }
        }

        @Override
        public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            throw new CertificateException("not a server");
        }

        @Override
        public X509Certificate[] getAcceptedIssuers() {
            return system.getAcceptedIssuers();
        }
    }

    private static X509TrustManager systemTrust() throws Exception {
        TrustManagerFactory f = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        f.init((KeyStore) null);
        for (TrustManager tm : f.getTrustManagers()) if (tm instanceof X509TrustManager) return (X509TrustManager) tm;
        throw new IllegalStateException("no system trust manager");
    }
}
