package org.babymonitor.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;

/**
 * The baby phone screen: shows the camera page served by the local Baby Monitor server.
 * The screen stays on but goes dark by itself (the page asks for minimum brightness).
 */
public class MainActivity extends Activity {
    private static final String BASE = "http://127.0.0.1:" + NodeService.PORT;
    private WebView web;
    private TextView status;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private boolean loaded = false;
    private long startedAt;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 27) setShowWhenLocked(true);
        else getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(0x16, 0x15, 0x2b));
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(0x16, 0x15, 0x2b));
        web.setVisibility(View.INVISIBLE);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        status = new TextView(this);
        status.setTextColor(Color.rgb(0xec, 0xe7, 0xf6));
        status.setTextSize(18);
        status.setGravity(Gravity.CENTER);
        status.setPadding(48, 48, 48, 48);
        status.setText("Starting Baby Monitor…");
        root.addView(status, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);

        setupWebView();
        askPermissions();
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void setupWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        web.addJavascriptInterface(new Bridge(), "BMApp");
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                // Camera and microphone only for the local Baby Monitor pages.
                if ("127.0.0.1".equals(request.getOrigin().getHost())) request.grant(request.getResources());
                else request.deny();
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if ("127.0.0.1".equals(u.getHost())) return false;
                // Other websites open in the normal browser, never inside the camera app.
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                web.setVisibility(View.VISIBLE);
                status.setVisibility(View.GONE);
            }
        });
    }

    private void askPermissions() {
        List<String> need = new ArrayList<>();
        need.add(Manifest.permission.CAMERA);
        need.add(Manifest.permission.RECORD_AUDIO);
        if (Build.VERSION.SDK_INT >= 33) need.add(Manifest.permission.POST_NOTIFICATIONS);
        List<String> missing = new ArrayList<>();
        for (String p : need) if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) missing.add(p);
        if (missing.isEmpty()) start();
        else requestPermissions(missing.toArray(new String[0]), 1);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED ||
                checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            status.setText("Baby Monitor needs the camera and microphone.\n\nOpen Settings → Apps → Baby Monitor → Permissions, allow both, then open the app again.");
            return;
        }
        start();
    }

    private void start() {
        Intent svc = new Intent(this, NodeService.class);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(svc); else startService(svc);
        askBatteryExemption();
        startedAt = System.currentTimeMillis();
        waitForServer();
    }

    /** Keeps Android from pausing the monitor to save battery. */
    @SuppressLint("BatteryLife")
    private void askBatteryExemption() {
        PowerManager pm = getSystemService(PowerManager.class);
        if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
            try {
                startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) { }
        }
    }

    private void waitForServer() {
        new Thread(() -> {
            while (!isFinishing()) {
                try {
                    JSONObject info = new JSONObject(get(BASE + "/api/setup"));
                    String cam = info.optString("localCamera", "");
                    if (!cam.isEmpty()) {
                        ui.post(() -> { loaded = true; web.loadUrl(BASE + cam); });
                        return;
                    }
                } catch (Exception ignored) { }
                long secs = (System.currentTimeMillis() - startedAt) / 1000;
                ui.post(() -> status.setText(secs < 15 ? "Starting Baby Monitor…"
                        : "Starting Baby Monitor…\n\nThe first start can take a minute on an older phone."));
                try { Thread.sleep(1000); } catch (InterruptedException e) { return; }
            }
        }).start();
    }

    private static String get(String address) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(address).openConnection();
        c.setConnectTimeout(1500);
        c.setReadTimeout(5000);
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = in.read(b)) > 0) out.write(b, 0, n);
            return out.toString("UTF-8");
        } finally { c.disconnect(); }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else Toast.makeText(this, "Monitoring keeps running. To stop it, open settings and tap Stop the monitor.", Toast.LENGTH_LONG).show();
    }

    @Override
    protected void onDestroy() {
        web.destroy();
        super.onDestroy();
    }

    /** Called from the camera page as window.BMApp. */
    private class Bridge {
        @JavascriptInterface
        public void setDim(boolean dim) {
            ui.post(() -> {
                WindowManager.LayoutParams lp = getWindow().getAttributes();
                lp.screenBrightness = dim ? 0.01f : WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
                getWindow().setAttributes(lp);
            });
        }

        @JavascriptInterface
        public void stop() {
            ui.post(() -> {
                stopService(new Intent(MainActivity.this, NodeService.class));
                finishAndRemoveTask();
            });
        }

        @JavascriptInterface
        public String version() { return BuildConfig.VERSION_NAME; }
    }
}
