package org.babymonitor.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * After the phone restarts: start the server again and open the camera screen.
 * Android does not let apps open a screen by themselves after boot, so this uses a
 * full-screen notification, which opens the camera when the phone is locked or idle
 * (otherwise it shows a "Tap to start the camera" alert).
 */
public class BootReceiver extends BroadcastReceiver {
    private static final String CHANNEL = "restart";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        Intent svc = new Intent(context, NodeService.class);
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(svc); else context.startService(svc);

        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Start after restart", NotificationManager.IMPORTANCE_HIGH));
        }
        Intent open = new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent pi = PendingIntent.getActivity(context, 1, open, PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(context, CHANNEL) : new Notification.Builder(context);
        b.setSmallIcon(R.drawable.ic_moon)
                .setContentTitle("Baby Monitor")
                .setContentText("Tap to start the camera")
                .setContentIntent(pi)
                .setFullScreenIntent(pi, true)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_ALARM);
        nm.notify(2, b.build());
    }
}
