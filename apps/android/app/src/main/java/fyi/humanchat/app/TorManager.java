package fyi.humanchat.app;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Runs the bundled libtor.so as a foreground child process of this app and
 * exposes a loopback-only SOCKS5 listener. Nothing in this class ever connects
 * to the destination network directly.
 */
final class TorManager {
    private static final String TAG = "HumanchatTor";
    private static final int PREFERRED_SOCKS_PORT = 9050;
    private static final long BOOTSTRAP_TIMEOUT_MS = 120_000L;
    private static final Pattern BOOTSTRAP = Pattern.compile("Bootstrapped\\s+(\\d+)%");

    interface Listener {
        void onTorProgress(String message);
        void onTorReady(int socksPort);
        void onTorStopped();
        void onTorFailed(String reason);
    }

    private final Context context;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private Process process;
    private Thread readerThread;
    private volatile boolean stopping;
    private volatile boolean stoppingProcess;
    private boolean finished;
    private int socksPort;

    private final Runnable timeout = new Runnable() {
        @Override
        public void run() {
            if (finished || stopping) return;
            fail("Tor did not connect in time.");
        }
    };

    TorManager(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    void start() {
        stopping = false;
        stoppingProcess = false;
        finished = false;
        socksPort = choosePort();
        if (socksPort <= 0) {
            fail("Tor could not find a local port.");
            return;
        }
        mainHandler.postDelayed(timeout, BOOTSTRAP_TIMEOUT_MS);
        try {
            File files = context.getFilesDir();
            File torDir = new File(files, "tor");
            File dataDir = new File(torDir, "data");
            File cacheDir = new File(context.getCacheDir(), "tor");
            if (!dataDir.exists() && !dataDir.mkdirs()) {
                throw new IllegalStateException("Cannot create Tor data directory");
            }
            if (!cacheDir.exists() && !cacheDir.mkdirs()) {
                throw new IllegalStateException("Cannot create Tor cache directory");
            }
            File torrc = new File(torDir, "torrc");
            String config = "SocksPort 127.0.0.1:" + socksPort + "\n"
                    + "DataDirectory " + dataDir.getAbsolutePath() + "\n"
                    + "CacheDirectory " + cacheDir.getAbsolutePath() + "\n"
                    + "ClientOnly 1\n"
                    + "AvoidDiskWrites 1\n"
                    + "Log notice stdout\n";
            try (FileOutputStream out = new FileOutputStream(torrc)) {
                out.write(config.getBytes(StandardCharsets.UTF_8));
            }

            File binary = new File(context.getApplicationInfo().nativeLibraryDir, "libtor.so");
            if (!binary.isFile()) {
                throw new IllegalStateException("Bundled Tor binary is missing");
            }
            binary.setExecutable(true, true);

            ProcessBuilder pb = new ProcessBuilder(
                    binary.getAbsolutePath(),
                    "-f", torrc.getAbsolutePath());
            pb.directory(dataDir);
            pb.redirectErrorStream(true);
            pb.environment().put("HOME", torDir.getAbsolutePath());
            process = pb.start();

            final Process started = process;
            readerThread = new Thread(new Runnable() {
                @Override
                public void run() {
                    readOutput(started);
                }
            }, "tor-log");
            readerThread.setDaemon(true);
            readerThread.start();
            notifyProgress("Connecting to the Tor network…");
        } catch (Throwable t) {
            Log.w(TAG, "Tor start failed: " + t.getClass().getSimpleName());
            fail("Tor could not start on this device.");
        }
    }

    private int choosePort() {
        if (isPortFree(PREFERRED_SOCKS_PORT)) return PREFERRED_SOCKS_PORT;
        try (ServerSocket socket = new ServerSocket()) {
            socket.setReuseAddress(true);
            socket.bind(new InetSocketAddress("127.0.0.1", 0));
            return socket.getLocalPort();
        } catch (Exception e) {
            return 0;
        }
    }

    private static boolean isPortFree(int port) {
        try (ServerSocket socket = new ServerSocket()) {
            socket.setReuseAddress(false);
            socket.bind(new InetSocketAddress("127.0.0.1", port));
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void readOutput(Process started) {
        StringBuilder line = new StringBuilder();
        try (BufferedReader in = new BufferedReader(
                new InputStreamReader(started.getInputStream(), StandardCharsets.UTF_8))) {
            int ch;
            while ((ch = in.read()) != -1) {
                if (ch == '\n' || ch == '\r') {
                    handleLogLine(line.toString());
                    line.setLength(0);
                } else if (line.length() < 4096) {
                    line.append((char) ch);
                }
            }
            if (line.length() > 0) handleLogLine(line.toString());
        } catch (Exception ignored) {
            // Process exit is handled below.
        }

        try {
            started.waitFor();
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
        synchronized (TorManager.this) {
            if (stopping || stoppingProcess) return;
            if (finished) {
                // The process exited after Tor was ready: Tor is gone, refuse clearnet.
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (!stopping) listener.onTorStopped();
                    }
                });
                return;
            }
        }
        fail("Tor stopped before connecting.");
    }

    private void handleLogLine(String raw) {
        if (raw == null || raw.isEmpty()) return;
        Matcher m = BOOTSTRAP.matcher(raw);
        if (m.find()) {
            int percent = 0;
            try {
                percent = Integer.parseInt(m.group(1));
            } catch (NumberFormatException ignored) {
            }
            if (percent >= 100) {
                readyWhenListening();
            } else {
                notifyProgress("Connecting to the Tor network… " + percent + "%");
            }
        }
    }

    private void readyWhenListening() {
        final int port = socksPort;
        synchronized (this) {
            if (finished || stopping) return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                boolean ok = false;
                for (int i = 0; i < 20; i++) {
                    if (stopping) return;
                    if (socksHandshake(port)) {
                        ok = true;
                        break;
                    }
                    try {
                        Thread.sleep(150);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
                if (!ok) {
                    fail("Tor started but its SOCKS proxy did not answer.");
                    return;
                }
                synchronized (TorManager.this) {
                    if (finished || stopping) return;
                    finished = true;
                }
                mainHandler.removeCallbacks(timeout);
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (!stopping) listener.onTorReady(port);
                    }
                });
            }
        }, "tor-ready").start();
    }

    /** Verify the loopback listener actually speaks SOCKS5 (no auth). */
    private static boolean socksHandshake(int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 1000);
            socket.setSoTimeout(1000);
            OutputStream out = socket.getOutputStream();
            out.write(new byte[] {0x05, 0x01, 0x00});
            out.flush();
            int version = socket.getInputStream().read();
            int method = socket.getInputStream().read();
            return version == 0x05 && method == 0x00;
        } catch (Exception e) {
            return false;
        }
    }

    private void fail(String reason) {
        synchronized (this) {
            if (finished || stopping) return;
            finished = true;
        }
        mainHandler.removeCallbacks(timeout);
        stopProcess();
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (!stopping) listener.onTorFailed(reason);
            }
        });
    }

    private void notifyProgress(final String message) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (!stopping) listener.onTorProgress(message);
            }
        });
    }

    void stop() {
        stopping = true;
        mainHandler.removeCallbacks(timeout);
        stopProcess();
    }

    private void stopProcess() {
        stoppingProcess = true;
        Process p = process;
        process = null;
        if (p != null) {
            try {
                p.destroy();
            } catch (Exception ignored) {
            }
        }
    }
}
