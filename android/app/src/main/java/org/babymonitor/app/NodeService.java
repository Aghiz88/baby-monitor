package org.babymonitor.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.system.Os;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Runs the Baby Monitor server (Node.js) in its own process, as a foreground service,
 * so it keeps running with the screen off. Node can start only once per process,
 * so stopping the service ends the whole process.
 */
public class NodeService extends Service {
    static final String TAG = "BabyMonitor";
    static final int PORT = 8080;
    private static final String CHANNEL = "monitor";
    private static boolean started = false;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    static {
        System.loadLibrary("node");
        System.loadLibrary("native-lib");
    }

    private static native int startNode(String[] args, String logPath);

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Monitoring", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Shown while the baby phone is monitoring");
            nm.createNotificationChannel(ch);
        }
        startForeground(1, buildNotification());
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        return b.setSmallIcon(R.drawable.ic_moon)
                .setContentTitle("Baby Monitor is running")
                .setContentText("Tap to open the camera")
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!started) {
            started = true;
            holdLocks();
            Thread t = new Thread(null, this::runNode, "node", 16 * 1024 * 1024);
            t.start();
        }
        return START_STICKY;
    }

    private void holdLocks() {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BabyMonitor:server");
        wakeLock.acquire();
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wm != null) {
            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "BabyMonitor:wifi");
            wifiLock.acquire();
        }
    }

    private void runNode() {
        try {
            File project = unpackProject();
            File data = new File(getFilesDir(), "data");
            data.mkdirs();
            Os.setenv("APP_MODE", "android", true);
            Os.setenv("DATA_DIR", data.getAbsolutePath(), true);
            Os.setenv("PORT", String.valueOf(PORT), true);
            Os.setenv("HTTPS_PORT", "8443", true);
            Os.setenv("HOME", getFilesDir().getAbsolutePath(), true);
            Os.setenv("TMPDIR", getCacheDir().getAbsolutePath(), true);
            Os.setenv("CLOUDFLARED_BIN", getApplicationInfo().nativeLibraryDir + "/libcloudflared.so", true);
            if (!BuildConfig.DOOR_URL.isEmpty()) Os.setenv("DOOR_URL", BuildConfig.DOOR_URL, true);
            String log = new File(getFilesDir(), "server.log").getAbsolutePath();
            int code = startNode(new String[]{"node", new File(project, "server.js").getAbsolutePath()}, log);
            Log.w(TAG, "Node stopped with code " + code);
        } catch (Throwable e) {
            Log.e(TAG, "Server failed", e);
        }
        // Node cannot be started twice in one process: end the process; Android restarts the service.
        stopSelf();
        android.os.Process.killProcess(android.os.Process.myPid());
    }

    /** Unpacks the server from the APK the first time and after each app update. */
    private File unpackProject() throws Exception {
        File dir = new File(getFilesDir(), "nodejs-project");
        File stamp = new File(getFilesDir(), "nodejs-project.stamp");
        PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
        String version = pi.versionCode + ":" + pi.lastUpdateTime;
        if (dir.exists() && stamp.exists() && version.equals(new String(Files.readAllBytes(stamp.toPath()), StandardCharsets.UTF_8))) {
            return dir;
        }
        deleteTree(dir);
        dir.mkdirs();
        String root = dir.getCanonicalPath() + File.separator;
        byte[] buf = new byte[64 * 1024];
        try (InputStream in = getAssets().open("nodejs-project.zip"); ZipInputStream zip = new ZipInputStream(in)) {
            ZipEntry e;
            while ((e = zip.getNextEntry()) != null) {
                File out = new File(dir, e.getName());
                if (!out.getCanonicalPath().startsWith(root)) throw new SecurityException("Bad zip entry");
                if (e.isDirectory()) { out.mkdirs(); continue; }
                out.getParentFile().mkdirs();
                try (OutputStream os = new FileOutputStream(out)) {
                    int n;
                    while ((n = zip.read(buf)) > 0) os.write(buf, 0, n);
                }
            }
        }
        Files.write(stamp.toPath(), version.getBytes(StandardCharsets.UTF_8));
        return dir;
    }

    private static void deleteTree(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        f.delete();
    }

    @Override
    public void onDestroy() {
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        super.onDestroy();
        // Stopping the monitor: end this process (and Node with it).
        android.os.Process.killProcess(android.os.Process.myPid());
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
