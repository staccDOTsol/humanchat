package fyi.humanchat.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Executor;

/**
 * Thin WebView shell around the humanchat web UI.
 *
 * The web UI ships inside the APK (assets/public) and is served to the WebView
 * at its real origin, https://humanchat.fyi, so that cookies, same-origin fetch,
 * WebSocket upgrades and WebAuthn (RP ID humanchat.fyi) behave exactly as they
 * do in a browser.
 *
 * All WebView network traffic (API, WebSocket, anything not served from bundled
 * assets) is forced through the bundled Tor process's loopback SOCKS5 listener.
 * Until Tor is bootstrapped and the WebView proxy override is active, the app
 * shows a "Tor is required" screen and never loads the chat over clearnet.
 */
public class MainActivity extends Activity {
    private static final String HOST = "humanchat.fyi";
    private static final String ORIGIN = "https://" + HOST;
    private static final String ASSET_ROOT = "public";
    private static final int BG = 0xFF0B0F14;

    private WebView webView;
    private FrameLayout torOverlay;
    private TextView torStatusView;
    private Button torRetryButton;
    private TorManager torManager;
    private Bundle pendingSavedState;
    private volatile boolean torReady;
    private volatile int torSocksPort;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        pendingSavedState = savedInstanceState;
        configureWindow();
        setContentView(createRoot());
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    new OnBackInvokedCallback() {
                        @Override
                        public void onBackInvoked() {
                            handleBack();
                        }
                    });
        }

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, false);

        startTor();
    }

    private void configureWindow() {
        Window window = getWindow();
        View decor = window.getDecorView();
        window.setBackgroundDrawable(new ColorDrawable(BG));
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
                | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 29) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
            WindowInsetsController controller = decor.getWindowInsetsController();
            if (controller != null) {
                controller.setSystemBarsAppearance(
                        0,
                        WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
        } else {
            window.getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
    }

    @SuppressWarnings("deprecation")
    private View createRoot() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int left;
                int top;
                int right;
                int bottom;
                if (Build.VERSION.SDK_INT >= 30) {
                    android.graphics.Insets bars = insets.getInsets(
                            WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                    left = bars.left;
                    top = bars.top;
                    right = bars.right;
                    bottom = Math.max(bars.bottom, ime.bottom);
                } else {
                    left = insets.getSystemWindowInsetLeft();
                    top = insets.getSystemWindowInsetTop();
                    right = insets.getSystemWindowInsetRight();
                    bottom = Math.max(insets.getSystemWindowInsetBottom(), insets.getStableInsetBottom());
                }
                v.setPadding(left, top, right, bottom);
                return insets;
            }
        });

        webView = new WebView(this);
        webView.setBackgroundColor(BG);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setWebContentsDebuggingEnabled(false);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setGeolocationEnabled(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setSupportZoom(false);
        settings.setTextZoom(100);
        settings.setDefaultTextEncodingName("utf-8");
        settings.setSafeBrowsingEnabled(true);

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new ShellClient());

        webView.setVisibility(View.GONE);
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));

        root.addView(createTorOverlay(), new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        return root;
    }

    private View createTorOverlay() {
        torOverlay = new FrameLayout(this);
        torOverlay.setBackgroundColor(BG);
        torOverlay.setClickable(true);

        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER_HORIZONTAL);
        int pad = dp(28);
        panel.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("Tor is required");
        title.setTextColor(0xFFF2F6FA);
        title.setTextSize(24);
        title.setGravity(Gravity.CENTER);
        panel.addView(title, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        torStatusView = new TextView(this);
        torStatusView.setText("Starting Tor…");
        torStatusView.setTextColor(0xFFA8B4C0);
        torStatusView.setTextSize(15);
        torStatusView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        statusParams.topMargin = dp(12);
        panel.addView(torStatusView, statusParams);

        torRetryButton = new Button(this);
        torRetryButton.setText("Retry Tor");
        torRetryButton.setAllCaps(false);
        torRetryButton.setVisibility(View.GONE);
        torRetryButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                startTor();
            }
        });
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        buttonParams.topMargin = dp(20);
        panel.addView(torRetryButton, buttonParams);

        FrameLayout.LayoutParams panelParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        panelParams.gravity = Gravity.CENTER;
        torOverlay.addView(panel, panelParams);
        return torOverlay;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void startTor() {
        torReady = false;
        torSocksPort = 0;
        if (torManager != null) {
            torManager.stop();
            torManager = null;
        }
        if (webView != null) {
            webView.stopLoading();
            if (webView.getUrl() != null) {
                webView.loadUrl("about:blank");
            }
            webView.setVisibility(View.GONE);
        }
        showTorState("Starting Tor…", false);
        torManager = new TorManager(this, new TorManager.Listener() {
            @Override
            public void onTorProgress(String message) {
                if (!torReady) showTorState(message, false);
            }

            @Override
            public void onTorReady(final int socksPort) {
                torSocksPort = socksPort;
                boolean applied = TorWebViewProxy.applySocksProxy(
                        socksPort,
                        new Runnable() {
                            @Override
                            public void run() {
                                onTorProxyApplied(socksPort);
                            }
                        },
                        new Executor() {
                            @Override
                            public void execute(Runnable command) {
                                runOnUiThread(command);
                            }
                        });
                if (!applied) {
                    torSocksPort = 0;
                    showTorState("Tor is required. This WebView cannot enforce the Tor-only proxy. Clearnet is blocked.", true);
                }
            }

            @Override
            public void onTorStopped() {
                onTorLost("Tor stopped. Clearnet is blocked.");
            }

            @Override
            public void onTorFailed(String reason) {
                onTorLost(reason + " Clearnet is blocked.");
            }
        });
        torManager.start();
    }

    private void onTorProxyApplied(int socksPort) {
        if (isFinishing() || isDestroyed()) return;
        if (torSocksPort != socksPort) return;
        if (!TorPolicy.mayLoadTor(ORIGIN + "/", true, socksPort)) {
            onTorLost("Tor is required. Clearnet is blocked.");
            return;
        }
        torReady = true;
        if (torOverlay != null) torOverlay.setVisibility(View.GONE);
        if (webView != null) webView.setVisibility(View.VISIBLE);
        boolean restored = false;
        if (pendingSavedState != null && webView != null) {
            restored = webView.restoreState(pendingSavedState) != null;
        }
        pendingSavedState = null;
        if (!restored) loadApp();
    }

    private void loadApp() {
        if (!TorPolicy.mayLoadTor(ORIGIN + "/", torReady, torSocksPort)) {
            onTorLost("Tor is required. Clearnet is blocked.");
            return;
        }
        webView.loadUrl(ORIGIN + "/");
    }

    private void onTorLost(String message) {
        torReady = false;
        torSocksPort = 0;
        if (webView != null) {
            webView.stopLoading();
            webView.loadUrl("about:blank");
            webView.setVisibility(View.GONE);
        }
        showTorState(message, true);
    }

    private void showTorState(String message, boolean showRetry) {
        if (torStatusView != null) torStatusView.setText(message);
        if (torRetryButton != null) {
            torRetryButton.setVisibility(showRetry ? View.VISIBLE : View.GONE);
        }
        if (torOverlay != null) torOverlay.setVisibility(View.VISIBLE);
    }

    private final class ShellClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return handleUri(request.getUrl());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return handleUri(Uri.parse(url));
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            String method = request.getMethod();
            if (method != null && !"GET".equalsIgnoreCase(method) && !"HEAD".equalsIgnoreCase(method)) {
                return null;
            }
            return serveLocal(request.getUrl());
        }
    }

    private boolean handleUri(Uri uri) {
        if (uri == null) return true;
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if ("https".equalsIgnoreCase(scheme) && HOST.equalsIgnoreCase(host)) {
            return !TorPolicy.mayLoadTor(uri.toString(), torReady, torSocksPort);
        }
        if (("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme))
                && ("www." + HOST).equalsIgnoreCase(host)) {
            Uri target = uri.buildUpon().scheme("https").authority(HOST).build();
            if (TorPolicy.mayLoadTor(target.toString(), torReady, torSocksPort)) {
                webView.loadUrl(target.toString());
            } else {
                onTorLost("Tor is required. Clearnet is blocked.");
            }
            return true;
        }
        if ("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme)) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (ActivityNotFoundException ignored) {
                // No browser installed; keep the WebView on the current screen.
            }
            return true;
        }
        return true;
    }

    private WebResourceResponse serveLocal(Uri uri) {
        if (uri == null) return null;
        if (!"https".equalsIgnoreCase(uri.getScheme()) || !HOST.equalsIgnoreCase(uri.getHost())) {
            return null;
        }
        String path = uri.getPath();
        if (path == null || path.isEmpty()) path = "/";

        // Backend endpoints are never served locally.
        if (path.startsWith("/api/") || path.equals("/ws") || path.equals("/forks.json")
                || path.startsWith("/.well-known/")) {
            return null;
        }

        if (path.equals("/") || path.equals("/index.html") || path.equals("/login")
                || path.equals("/interview") || path.equals("/dispute") || path.equals("/chat")
                || path.equals("/doors") || path.equals("/doors/")
                || path.startsWith("/v/")) {
            return asset("index.html", "text/html");
        }
        if (path.equals("/downloads") || path.equals("/downloads/")
                || path.equals("/downloads.html")) {
            return asset("downloads.html", "text/html");
        }
        if (path.equals("/downloads.js")) return asset("downloads.js", "application/javascript");
        if (path.equals("/app.js")) return asset("app.js", "application/javascript");
        if (path.equals("/style.css")) return asset("style.css", "text/css");
        if (path.equals("/favicon.svg")) return asset("favicon.svg", "image/svg+xml");

        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers,
                new ByteArrayInputStream(new byte[0]));
    }

    private WebResourceResponse asset(String name, String mime) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-cache");
        headers.put("X-Content-Type-Options", "nosniff");
        try {
            InputStream in = getAssets().open(ASSET_ROOT + "/" + name);
            return new WebResourceResponse(mime, "utf-8", 200, "OK", headers, in);
        } catch (IOException e) {
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers,
                    new ByteArrayInputStream(new byte[0]));
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        if (webView != null) webView.saveState(outState);
        super.onSaveInstanceState(outState);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    private void handleBack() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        finish();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        handleBack();
    }

    @Override
    protected void onDestroy() {
        if (torManager != null) {
            torManager.stop();
            torManager = null;
        }
        if (webView != null) {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) parent.removeView(webView);
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
