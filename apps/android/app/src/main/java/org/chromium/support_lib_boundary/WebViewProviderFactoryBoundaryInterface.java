package org.chromium.support_lib_boundary;

import java.lang.reflect.InvocationHandler;

/** Minimal copy of the WebView support-library boundary interface used for proxy override. */
public interface WebViewProviderFactoryBoundaryInterface {
    InvocationHandler getProxyController();
    String[] getSupportedFeatures();
}
