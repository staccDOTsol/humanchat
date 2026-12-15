package org.chromium.support_lib_boundary;

import java.util.concurrent.Executor;

/** Minimal copy of the WebView support-library boundary interface used for proxy override. */
public interface ProxyControllerBoundaryInterface {
    void setProxyOverride(
            String[][] proxyRules,
            String[] bypassRules,
            Runnable callback,
            Executor executor);

    void setProxyOverride(
            String[][] proxyRules,
            String[] bypassRules,
            Runnable callback,
            Executor executor,
            boolean reverseBypass);

    void clearProxyOverride(Runnable callback, Executor executor);
}
