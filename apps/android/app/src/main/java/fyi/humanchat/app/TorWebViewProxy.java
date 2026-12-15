package fyi.humanchat.app;

import android.os.Build;
import android.util.Log;
import android.webkit.WebView;

import org.chromium.support_lib_boundary.ProxyControllerBoundaryInterface;
import org.chromium.support_lib_boundary.WebViewProviderFactoryBoundaryInterface;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.concurrent.Executor;

/**
 * Applies a process-wide WebView proxy override pointing at the local Tor
 * SOCKS5 listener. Uses the same Chromium support-library boundary that
 * AndroidX WebKit's ProxyController uses, without pulling in AndroidX.
 *
 * The rule list contains ONLY the loopback SOCKS5 proxy; no DIRECT rule is
 * added, so WebView traffic (fetch, XHR, WebSocket) cannot fall back to
 * clearnet when Tor is down.
 */
final class TorWebViewProxy {
    private static final String TAG = "HumanchatTor";

    private TorWebViewProxy() {}

    static boolean applySocksProxy(final int torSocksPort, final Runnable onApplied, final Executor callbackExecutor) {
        if (torSocksPort <= 0) return false;
        try {
            ClassLoader webViewClassLoader = webViewClassLoader();
            Class<?> util = Class.forName(
                    "org.chromium.support_lib_glue.SupportLibReflectionUtil",
                    false,
                    webViewClassLoader);
            Method create = util.getDeclaredMethod("createWebViewProviderFactory");
            create.setAccessible(true);
            InvocationHandler factoryHandler = (InvocationHandler) create.invoke(null);
            if (factoryHandler == null) return false;

            WebViewProviderFactoryBoundaryInterface factory =
                    (WebViewProviderFactoryBoundaryInterface) Proxy.newProxyInstance(
                            WebViewProviderFactoryBoundaryInterface.class.getClassLoader(),
                            new Class<?>[] {WebViewProviderFactoryBoundaryInterface.class},
                            factoryHandler);

            boolean supported = false;
            String[] features = factory.getSupportedFeatures();
            if (features != null) {
                for (String feature : features) {
                    if ("PROXY_OVERRIDE".equals(feature)
                            || "PROXY_OVERRIDE:3".equals(feature)
                            || "PROXY_OVERRIDE_REVERSE_BYPASS".equals(feature)) {
                        supported = true;
                        break;
                    }
                }
            }
            if (!supported) return false;

            InvocationHandler controllerHandler = factory.getProxyController();
            if (controllerHandler == null) return false;
            ProxyControllerBoundaryInterface controller =
                    (ProxyControllerBoundaryInterface) Proxy.newProxyInstance(
                            ProxyControllerBoundaryInterface.class.getClassLoader(),
                            new Class<?>[] {ProxyControllerBoundaryInterface.class},
                            controllerHandler);

            String[][] rules = new String[][] {
                    new String[] {"*", "socks5://127.0.0.1:" + torSocksPort}
            };
            String[] bypass = new String[0];
            controller.setProxyOverride(rules, bypass, onApplied, callbackExecutor);
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "WebView Tor proxy override unavailable: " + t.getClass().getSimpleName());
            return false;
        }
    }

    private static ClassLoader webViewClassLoader() throws Exception {
        if (Build.VERSION.SDK_INT >= 28) {
            return WebView.getWebViewClassLoader();
        }
        Method getFactory = WebView.class.getDeclaredMethod("getFactory");
        getFactory.setAccessible(true);
        Object factory = getFactory.invoke(null);
        return factory.getClass().getClassLoader();
    }
}
