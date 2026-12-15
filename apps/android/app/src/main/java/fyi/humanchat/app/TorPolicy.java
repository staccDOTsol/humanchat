package fyi.humanchat.app;

/**
 * Pure policy checks for the Tor-only WebView. Kept free of Android imports so
 * the build check can compile and exercise it directly on the host.
 */
final class TorPolicy {
    static final String ORIGIN = "https://humanchat.fyi";

    private TorPolicy() {}

    /**
     * Remote app pages may only load when the bundled Tor proxy is bootstrapped
     * and listening on a real loopback port. There is no clearnet fallback.
     */
    static boolean mayLoad(String url, boolean torReady, int torSocksPort) {
        if (!torReady) return false;
        if (torSocksPort <= 0 || torSocksPort > 65535) return false;
        if (url == null) return false;
        return url.startsWith(ORIGIN + "/") || url.equals(ORIGIN);
    }

    static boolean mayLoadTor(String url, boolean torReady, int torSocksPort) {
        return mayLoad(url, torReady, torSocksPort);
    }
}
