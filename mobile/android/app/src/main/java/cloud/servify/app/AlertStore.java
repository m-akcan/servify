package cloud.servify.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Push alert state per signed-in server ("instance" = the app's server id), kept in the app's private preferences
 * (excluded from backups, see data_extraction_rules.xml):
 *
 *  - cfg:<instance>  {url, label, key, lastId, lastCheckAt, lastError}: what the 15-minute check needs. `key` is the
 *    phone's alerts key, which can only read this phone's alerts (not the device token, which the app lock guards).
 *  - ep:<instance>   {url, pubKey, auth, temporary} or {failed: reason}: the UnifiedPush endpoint the distributor gave,
 *    handed to Servify by the app the next time it is open (signed in).
 *  - seen:<instance> the newest alert ids already shown, so push and the check never show one twice.
 *  - launch          the alert a notification tap opened, until the app takes it.
 */
final class AlertStore {
    private static final String PREFS = "servify_alerts";
    private static final Object LOCK = new Object();
    private static final int SEEN_MAX = 200;

    private AlertStore() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static JSONObject config(Context ctx, String instance) {
        synchronized (LOCK) {
            try {
                String s = prefs(ctx).getString("cfg:" + instance, null);
                return s == null ? null : new JSONObject(s);
            } catch (Exception e) {
                return null;
            }
        }
    }

    static void putConfig(Context ctx, String instance, JSONObject cfg) {
        synchronized (LOCK) {
            prefs(ctx).edit().putString("cfg:" + instance, cfg.toString()).commit();
        }
    }

    /** Merge fields into an instance's config (only if it is configured). */
    static void update(Context ctx, String instance, JSONObject patch) {
        synchronized (LOCK) {
            JSONObject cfg = config(ctx, instance);
            if (cfg == null) return;
            try {
                for (java.util.Iterator<String> it = patch.keys(); it.hasNext(); ) {
                    String k = it.next();
                    cfg.put(k, patch.get(k));
                }
            } catch (Exception ignored) {
            }
            putConfig(ctx, instance, cfg);
        }
    }

    static void remove(Context ctx, String instance) {
        synchronized (LOCK) {
            prefs(ctx).edit().remove("cfg:" + instance).remove("ep:" + instance).remove("seen:" + instance).commit();
        }
    }

    static List<String> instances(Context ctx) {
        List<String> out = new ArrayList<>();
        for (Map.Entry<String, ?> e : prefs(ctx).getAll().entrySet()) if (e.getKey().startsWith("cfg:")) out.add(e.getKey().substring(4));
        return out;
    }

    static JSONObject endpoint(Context ctx, String instance) {
        try {
            String s = prefs(ctx).getString("ep:" + instance, null);
            return s == null ? null : new JSONObject(s);
        } catch (Exception e) {
            return null;
        }
    }

    static void putEndpoint(Context ctx, String instance, JSONObject ep) {
        if (ep == null) prefs(ctx).edit().remove("ep:" + instance).commit();
        else prefs(ctx).edit().putString("ep:" + instance, ep.toString()).commit();
    }

    /** Marks the alert as shown; false when it was shown before (or is older than everything the check has seen). */
    static boolean firstSighting(Context ctx, String instance, long id) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(ctx);
            try {
                JSONArray seen = new JSONArray(p.getString("seen:" + instance, "[]"));
                for (int i = 0; i < seen.length(); i++) if (seen.optLong(i) == id) return false;
                seen.put(id);
                JSONArray trimmed = new JSONArray();
                for (int i = Math.max(0, seen.length() - SEEN_MAX); i < seen.length(); i++) trimmed.put(seen.get(i));
                p.edit().putString("seen:" + instance, trimmed.toString()).commit();
                return true;
            } catch (Exception e) {
                return true;
            }
        }
    }

    /** Remember the newest alert id seen (push or check); the next check asks for newer ones only. */
    static void advance(Context ctx, String instance, long id) {
        synchronized (LOCK) {
            JSONObject cfg = config(ctx, instance);
            if (cfg == null) return;
            if (id > cfg.optLong("lastId", -1)) {
                try {
                    cfg.put("lastId", id);
                } catch (Exception ignored) {
                }
                putConfig(ctx, instance, cfg);
            }
        }
    }

    static void setLaunch(Context ctx, String json) {
        if (json == null) prefs(ctx).edit().remove("launch").commit();
        else prefs(ctx).edit().putString("launch", json).commit();
    }

    static String takeLaunch(Context ctx) {
        synchronized (LOCK) {
            String s = prefs(ctx).getString("launch", null);
            if (s != null) prefs(ctx).edit().remove("launch").commit();
            return s;
        }
    }
}
