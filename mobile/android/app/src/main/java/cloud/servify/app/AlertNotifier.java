package cloud.servify.app;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

/**
 * Shows Servify alerts as system notifications, one Android channel per severity so the user can tune each in the
 * system settings: problems (a crash, a failed deploy or backup, the disk filling up) interrupt, recoveries and
 * successes and other news make a normal notification (sound, no pop-up). Tapping opens the app on the alert's service (or project).
 */
final class AlertNotifier {
    private static final String TAG = "PushAlerts";
    static final String CH_PROBLEMS = "alerts_problems";
    static final String CH_GOOD = "alerts_good";
    /** "Other alerts" at normal importance. 0.3.0 made it as "alerts_info" at low importance, which Android files under
     *  Silent; a channel's importance can't be raised by the app once created, so it gets a new id and the old one goes. */
    static final String CH_INFO = "alerts_other";
    private static final String CH_INFO_OLD = "alerts_info";
    static final String ACTION_OPEN = "cloud.servify.app.OPEN_ALERT";
    static final String EXTRA_ALERT = "servify.alert";

    private AlertNotifier() {}

    static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;
        NotificationChannel problems = new NotificationChannel(CH_PROBLEMS, "Problems", NotificationManager.IMPORTANCE_HIGH);
        problems.setDescription("A service crashed, a deploy or backup failed, the disk or memory is running out");
        NotificationChannel good = new NotificationChannel(CH_GOOD, "Recoveries and successes", NotificationManager.IMPORTANCE_DEFAULT);
        good.setDescription("A service is healthy again, a deploy or backup worked");
        NotificationChannel info = new NotificationChannel(CH_INFO, "Other alerts", NotificationManager.IMPORTANCE_DEFAULT);
        info.setDescription("Updates, previews and test alerts");
        nm.createNotificationChannel(problems);
        nm.createNotificationChannel(good);
        nm.createNotificationChannel(info);
        if (nm.getNotificationChannel(CH_INFO_OLD) != null) nm.deleteNotificationChannel(CH_INFO_OLD);
    }

    static boolean permitted(Context ctx) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
        return NotificationManagerCompat.from(ctx).areNotificationsEnabled();
    }

    /**
     * Show one alert (the JSON Servify pushes, or one item of the feed) unless it was shown before. Returns whether a
     * notification was posted.
     */
    static boolean show(Context ctx, String instance, JSONObject a) {
        long id = a.optLong("id", -1);
        if (id < 0) return false;
        AlertStore.advance(ctx, instance, id);
        if (!AlertStore.firstSighting(ctx, instance, id)) return false;
        if (!permitted(ctx)) {
            Log.i(TAG, "notifications are off; alert " + id + " not shown");
            return false;
        }
        ensureChannels(ctx);
        String level = a.optString("level", "info");
        String channel = "error".equals(level) ? CH_PROBLEMS : "success".equals(level) ? CH_GOOD : CH_INFO;
        JSONObject cfg = AlertStore.config(ctx, instance);
        String label = cfg == null ? null : cfg.optString("label", null);

        JSONObject target = new JSONObject();
        try {
            target.put("instance", instance);
            target.put("id", id);
            target.put("projectId", a.opt("projectId"));
            target.put("serviceId", a.opt("serviceId"));
            target.put("projectName", a.opt("projectName"));
            target.put("serviceName", a.opt("serviceName"));
        } catch (Exception ignored) {
        }
        int nid = (instance.hashCode() * 31 + (int) (id ^ (id >>> 32))) & 0x7fffffff;
        Intent open = new Intent(ctx, MainActivity.class)
                .setAction(ACTION_OPEN)
                .putExtra(EXTRA_ALERT, target.toString())
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx, nid, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        String title = a.optString("title", "Servify");
        String message = a.optString("message", "");
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, channel)
                .setSmallIcon(R.drawable.ic_stat_servify)
                .setContentTitle(title)
                .setContentText(message)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(message))
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setCategory("error".equals(level) ? NotificationCompat.CATEGORY_ERROR : NotificationCompat.CATEGORY_STATUS)
                .setPriority("error".equals(level) ? NotificationCompat.PRIORITY_HIGH : "success".equals(level) ? NotificationCompat.PRIORITY_DEFAULT : NotificationCompat.PRIORITY_DEFAULT)
                .setColor("error".equals(level) ? 0xFFE5484D : "success".equals(level) ? 0xFF30A46C : 0xFF6E7B3A)
                .setGroup("servify:" + instance);
        long ts = a.optLong("ts", 0);
        if (ts > 0) b.setWhen(ts).setShowWhen(true);
        if (label != null && !label.isEmpty()) b.setSubText(label);
        try {
            NotificationManagerCompat.from(ctx).notify(nid, b.build());
            return true;
        } catch (SecurityException e) {
            Log.w(TAG, "not allowed to post notifications");
            return false;
        }
    }
}
