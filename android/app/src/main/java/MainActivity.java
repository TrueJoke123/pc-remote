package kz.mypc.remote;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * «Мой ПК» для Android: окно-обёртка вокруг приложения на GitHub Pages.
 * Вся логика (PIN, подпись команд, связь) — в самом веб-приложении.
 */
public class MainActivity extends Activity {

    private static final String HOME = "https://truejoke123.github.io/pc-remote/";
    private static final String ORIGIN = "https://truejoke123.github.io";
    private static final int CAMERA_REQUEST = 1;
    private static final int NOTIFY_REQUEST = 2;

    private WebView web;
    private PermissionRequest pendingCamera;
    private String pendingPush;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.parseColor("#0f172a"));

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0f172a"));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);           // нужен для хранения ключа под PIN
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);

        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true);

        // Уведомления: страница просит, телефон подписывается. Чужие страницы сюда не попадают, их открывает браузер.
        web.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public String state() {
                return Push.state(MainActivity.this).toString();
            }

            @JavascriptInterface
            public void subscribe(String vapid) {
                runOnUiThread(() -> askPush(vapid));
            }

            @JavascriptInterface
            public void unsubscribe() {
                runOnUiThread(() -> Push.unsubscribe(MainActivity.this));
            }
        }, "MyPCPush");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri.toString().startsWith(HOME)) {
                    return false; // своё приложение открываем внутри
                }
                // всё чужое — во внешнем браузере
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                // камеру даём только своему приложению и только для сканера QR
                if (!request.getOrigin().toString().startsWith(ORIGIN)) {
                    request.deny();
                    return;
                }
                boolean wantsVideo = false;
                for (String r : request.getResources()) {
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) wantsVideo = true;
                }
                if (!wantsVideo) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    pendingCamera = request;
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_REQUEST);
                }
            }
        });

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            web.loadUrl(startUrl(getIntent()));
        }
    }

    private void askPush(String vapid) {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            pendingPush = vapid;
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, NOTIFY_REQUEST);
            return;
        }
        Push.subscribe(this, vapid, this::pushDone);
    }

    private void pushDone(String error) {
        String detail = org.json.JSONObject.quote(error == null ? "" : error);
        web.evaluateJavascript("dispatchEvent(new CustomEvent('native-push',{detail:" + detail + "}))", null);
    }

    private String startUrl(Intent intent) {
        if (intent != null && intent.getData() != null) {
            String u = intent.getData().toString();
            if (u.startsWith(HOME)) return u; // ссылка привязки из QR-кода
        }
        return HOME;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent != null && intent.getData() != null) {
            web.loadUrl(startUrl(intent));
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == NOTIFY_REQUEST) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) askPush(pendingPush);
            else pushDone("разрешите уведомления для «Мой ПК» в настройках телефона");
            return;
        }
        if (requestCode != CAMERA_REQUEST || pendingCamera == null) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            pendingCamera.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
        } else {
            pendingCamera.deny();
        }
        pendingCamera = null;
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
