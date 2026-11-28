package cloud.servify.app;

import android.Manifest;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;
import org.unifiedpush.android.connector.UnifiedPush;

import java.lang.ref.WeakReference;
import java.util.List;

/**
 * Push alerts for the web layer: UnifiedPush registration (a distributor app such as ntfy, no Google), the 15-minute
 * check (AlertCheckWorker), Android 13+'s notification permission, and the alert a notification tap opened.
 * Everything is kept per server ("instance" = the app's server id).
 */
@CapacitorPlugin(name = "PushAlerts", permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") })
public class PushAlertsPlugin extends Plugin {
    private static WeakReference<PushAlertsPlugin> live = new WeakReference<>(null);

    @Override
    public void load() {
        live = new WeakReference<>(this);
        AlertNotifier.ensureChannels(getContext());
        if (getActivity() != null) takeIntent(getActivity().getIntent(), false);
        if (!AlertStore.instances(getContext()).isEmpty()) AlertCheckWorker.schedule(getContext());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        takeIntent(intent, true);
    }

    private void takeIntent(Intent intent, boolean announce) {
        if (intent == null || !AlertNotifier.ACTION_OPEN.equals(intent.getAction())) return;
        String json = intent.getStringExtra(AlertNotifier.EXTRA_ALERT);
        intent.removeExtra(AlertNotifier.EXTRA_ALERT);
        intent.setAction(Intent.ACTION_MAIN);
        if (json == null) return;
        AlertStore.setLaunch(getContext(), json);
        if (announce) notifyListeners("opened", new JSObject(), true);
    }

    /** From the push service and the worker (any thread): tell the open app, if any. */
    static void emit(String event, String instance, String detail) {
        PushAlertsPlugin p = live.get();
        if (p == null) return;
        JSObject o = new JSObject();
        if (instance != null) o.put("instance", instance);
        if (detail != null) o.put("detail", detail);
        p.notifyListeners(event, o);
    }

    private String permission() {
        if (Build.VERSION.SDK_INT < 33) return androidx.core.app.NotificationManagerCompat.from(getContext()).areNotificationsEnabled() ? "granted" : "denied";
        PermissionState s = getPermissionState("notifications");
        if (s == PermissionState.GRANTED) return androidx.core.app.NotificationManagerCompat.from(getContext()).areNotificationsEnabled() ? "granted" : "denied";
        return s == PermissionState.DENIED ? "denied" : "prompt";
    }

    private String labelOf(String pkg) {
        try {
            PackageManager pm = getContext().getPackageManager();
            ApplicationInfo ai = pm.getApplicationInfo(pkg, 0);
            return String.valueOf(pm.getApplicationLabel(ai));
        } catch (Exception e) {
            return pkg;
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        String instance = call.getString("instance");
        JSObject ret = new JSObject();
        ret.put("permission", permission());
        JSArray ds = new JSArray();
        List<String> list = UnifiedPush.getDistributors(getContext());
        for (String d : list) {
            if (d.equals(getContext().getPackageName())) continue;
            JSObject o = new JSObject();
            o.put("id", d);
            o.put("name", labelOf(d));
            ds.put(o);
        }
        ret.put("distributors", ds);
        String ack = UnifiedPush.getAckDistributor(getContext());
        ret.put("distributor", ack);
        ret.put("distributorName", ack == null ? null : labelOf(ack));
        if (instance != null) {
            JSONObject ep = AlertStore.endpoint(getContext(), instance);
            if (ep != null && ep.has("failed")) ret.put("failed", ep.optString("failed"));
            else if (ep != null && ep.has("url")) {
                JSObject e = new JSObject();
                e.put("url", ep.optString("url"));
                e.put("pubKey", ep.optString("pubKey", null));
                e.put("auth", ep.optString("auth", null));
                e.put("temporary", ep.optBoolean("temporary"));
                ret.put("endpoint", e);
            }
            JSONObject cfg = AlertStore.config(getContext(), instance);
            JSObject chk = new JSObject();
            chk.put("configured", cfg != null);
            chk.put("hasKey", cfg != null && !cfg.optString("key", "").isEmpty());
            if (cfg != null) {
                chk.put("lastCheckAt", cfg.has("lastCheckAt") ? cfg.optLong("lastCheckAt") : null);
                chk.put("lastError", cfg.isNull("lastError") ? null : cfg.optString("lastError", null));
                chk.put("lastId", cfg.optLong("lastId", -1));
            }
            ret.put("check", chk);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED) {
            JSObject r = new JSObject();
            r.put("permission", permission());
            call.resolve(r);
            return;
        }
        requestPermissionForAlias("notifications", call, "permissionAnswered");
    }

    @PermissionCallback
    private void permissionAnswered(PluginCall call) {
        JSObject r = new JSObject();
        r.put("permission", permission());
        call.resolve(r);
    }

    /** Use this distributor and register: the endpoint arrives later ("endpoint" event, then status()). */
    @PluginMethod
    public void register(PluginCall call) {
        String instance = call.getString("instance");
        String distributor = call.getString("distributor");
        if (instance == null) {
            call.reject("instance missing");
            return;
        }
        try {
            if (distributor != null) UnifiedPush.saveDistributor(getContext(), distributor);
            else if (UnifiedPush.getAckDistributor(getContext()) == null && UnifiedPush.getSavedDistributor(getContext()) == null) {
                call.reject("no distributor", "no_distributor");
                return;
            }
            JSONObject prev = AlertStore.endpoint(getContext(), instance);
            if (prev != null && prev.has("failed")) AlertStore.putEndpoint(getContext(), instance, null); // try again
            UnifiedPush.register(getContext(), instance, "Servify alerts" + (call.getString("label") != null ? " from " + call.getString("label") : ""), call.getString("vapid"));
            call.resolve();
        } catch (Exception e) {
            call.reject("Couldn't register with the distributor: " + e.getMessage(), "register_failed");
        }
    }

    @PluginMethod
    public void unregister(PluginCall call) {
        String instance = call.getString("instance");
        if (instance != null) {
            try {
                UnifiedPush.unregister(getContext(), instance);
            } catch (Exception ignored) {
            }
            AlertStore.putEndpoint(getContext(), instance, null);
        }
        call.resolve();
    }

    /** Turn the 15-minute check on for a server (and remember what it needs). alertsKey left out keeps the old one. */
    @PluginMethod
    public void configure(PluginCall call) {
        String instance = call.getString("instance");
        String url = call.getString("url");
        if (instance == null || url == null) {
            call.reject("instance and url needed");
            return;
        }
        JSONObject cfg = AlertStore.config(getContext(), instance);
        try {
            if (cfg == null) cfg = new JSONObject();
            cfg.put("url", url);
            cfg.put("label", call.getString("label", ""));
            String key = call.getString("alertsKey");
            if (key != null) cfg.put("key", key);
            Long lastId = call.getLong("lastId");
            if (lastId != null && (!cfg.has("lastId") || cfg.optLong("lastId", -1) < 0)) cfg.put("lastId", lastId);
            AlertStore.putConfig(getContext(), instance, cfg);
        } catch (Exception e) {
            call.reject(e.getMessage());
            return;
        }
        AlertCheckWorker.schedule(getContext());
        call.resolve();
    }

    /** Alerts off for a server on this phone (or signed out): forget its push setup and stop checking it. */
    @PluginMethod
    public void forget(PluginCall call) {
        String instance = call.getString("instance");
        if (instance != null) {
            try {
                UnifiedPush.unregister(getContext(), instance);
            } catch (Exception ignored) {
            }
            AlertStore.remove(getContext(), instance);
        }
        if (AlertStore.instances(getContext()).isEmpty()) AlertCheckWorker.cancel(getContext());
        call.resolve();
    }

    @PluginMethod
    public void checkNow(PluginCall call) {
        AlertCheckWorker.runNow(getContext());
        call.resolve();
    }

    /** The alert a notification tap opened (once), or null. */
    @PluginMethod
    public void takeLaunchTarget(PluginCall call) {
        String s = AlertStore.takeLaunch(getContext());
        JSObject r = new JSObject();
        try {
            r.put("target", s == null ? null : new JSObject(s));
        } catch (Exception e) {
            r.put("target", null);
        }
        call.resolve(r);
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }
}
