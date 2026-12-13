package dev.aork.mobile;

import android.content.Context;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;

import java.io.Closeable;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLSocket;
import okhttp3.Cookie;
import okhttp3.CookieJar;
import okhttp3.Headers;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okio.BufferedSource;
import okio.Okio;

/**
 * Gives WebView a loopback secure context without trusting a self-signed CA in
 * Android. One instance reaches exactly one pinned Host. The ephemeral listener
 * accepts only authenticated requests from the current WebView, never a proxy
 * URL or a CONNECT. No Host cookie is exposed to localhost.
 */
final class LanGateway implements Closeable {

    private final ServerSocket listener;
    private final String target;
    private final LanTls upstream;
    private final LanRequest localRequests;
    private final Set<Socket> active = ConcurrentHashMap.newKeySet();
    // Two workers per event stream plus concurrent page requests and asset loads.
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(
            0, 80, 20, TimeUnit.SECONDS, new SynchronousQueue<>());

    static LanGateway open(Context context, String origin, String pin) throws IOException {
        return new LanGateway(origin, pin, LanSession.get(context, origin, pin));
    }

    static void forget(Context context, String origin, String pin) {
        LanSession.forget(context, origin, pin);
    }

    LanGateway(String origin, String pin, CookieJar jar) throws IOException {
        this.target = origin;
        this.upstream = new LanTls(origin, pin, jar);
        this.listener = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
        this.localRequests = new LanRequest(listener.getLocalPort());
        new Thread(this::accept, "Aork-LAN").start();
    }

    String origin() { return localRequests.origin(); }
    OkHttpClient client() { return upstream.client; }
    boolean hasSession() { return !client().cookieJar().loadForRequest(HttpUrl.get(target)).isEmpty(); }

    String browserCookie() { return localRequests.browserCookie(); }

    void authorize(ValueCallback<Boolean> onReady) {
        CookieManager.getInstance().setCookie(origin() + "/", browserCookie(),
                ok -> {
                    if (listener.isClosed()) clearAuthorization();
                    else onReady.onReceiveValue(Boolean.TRUE.equals(ok));
                });
    }

    // The Activity owns WebView cleanup. close() also runs on non-UI threads.
    void clearAuthorization() {
        CookieManager.getInstance().setCookie(origin() + "/", localRequests.expiredCookie(), null);
    }

    Request.Builder newRequest(String path) {
        if (!LanRequest.allowedPath(path)) throw new IllegalArgumentException("Invalid Host path");
        return new Request.Builder().url(target + path).header("Origin", target);
    }

    @Override public void close() {
        // Closing the listener is synchronous. Its own thread performs TLS
        // teardown since an Activity may dispose this gateway on the UI thread.
        shutdown(listener);
    }

    private static void shutdown(Closeable closeable) {
        try { closeable.close(); } catch (IOException ignored) { }
    }

    private void accept() {
        while (!listener.isClosed()) {
            try {
                Socket local = listener.accept();
                active.add(local);
                try {
                    workers.execute(() -> serve(local));
                } catch (RejectedExecutionException full) {
                    active.remove(local);
                    shutdown(local);
                }
            } catch (IOException error) {
                close();
            }
        }
        workers.shutdownNow();
        for (Socket socket : active) shutdown(socket);
        client().dispatcher().cancelAll();
        client().connectionPool().evictAll();
    }

    private void serve(Socket local) {
        try (local) {
            local.setSoTimeout(10000);
            BufferedSource input = Okio.buffer(Okio.source(local.getInputStream()));
            OutputStream output = local.getOutputStream();
            String[] line = input.readUtf8LineStrict(LanRequest.MAX_HEAD).split(" ", -1);
            Headers headers = LanRequest.readHeaders(input);
            if (line.length != 3 || !line[2].equals("HTTP/1.1") || !LanRequest.allowedPath(line[1])
                    || !localRequests.authorized(line[0], headers)) {
                reject(output, 403);
                return;
            }
            if (headers.get("Upgrade") != null) {
                if (!line[1].startsWith("/api/events?") || !line[0].equals("GET")
                        || !"websocket".equalsIgnoreCase(headers.get("Upgrade"))
                        || !"13".equals(headers.get("Sec-WebSocket-Version"))
                        || headers.get("Sec-WebSocket-Key") == null
                        || !headers.get("Sec-WebSocket-Key").matches("[A-Za-z0-9+/]{22}==")) {
                    reject(output, 400);
                    return;
                }
                events(local, input, output, line[1], headers.get("Sec-WebSocket-Key"));
                return;
            }
            Request request = LanRequest.toUpstream(line[0], newRequest(line[1]), headers, input);
            if (request == null) {
                reject(output, 400);
                return;
            }
            Response response;
            try {
                response = client().newCall(request).execute();
            } catch (IOException failed) {
                reject(output, 502);
                return;
            }
            try (response) {
                // One request per connection. Never relay an upstream Set-Cookie,
                // redirect or hop-by-hop header to the WebView.
                StringBuilder head = new StringBuilder("HTTP/1.1 ").append(response.code())
                        .append(" Response\r\nConnection: close\r\nCache-Control: no-store\r\n");
                for (String name : new String[] {"Content-Type", "Content-Length", "Content-Disposition",
                        "Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy"}) {
                    if (response.header(name) != null)
                        head.append(name).append(": ").append(response.header(name)).append("\r\n");
                }
                write(output, head.append("\r\n").toString());
                if (response.body() != null) copy(response.body().source(), output);
            }
        } catch (IOException | IllegalArgumentException | RejectedExecutionException ignored) {
            // Invalid or disconnected clients are closed. Never replay a command.
        } finally {
            active.remove(local);
        }
    }

    /** Let WebView and the Host's existing WebSocket implementation handle all
     * RFC 6455 framing. Only the authenticated HTTP upgrade is reconstructed. */
    private void events(Socket local, BufferedSource input, OutputStream output, String path, String key)
            throws IOException {
        try (SSLSocket remote = upstream.events()) {
            active.add(remote);
            try {
                if (listener.isClosed()) return;
                StringBuilder request = new StringBuilder("GET ").append(path).append(" HTTP/1.1\r\nHost: ")
                        .append(target.substring("https://".length())).append("\r\nOrigin: ").append(target)
                        .append("\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ")
                        .append(key).append("\r\n");
                for (Cookie cookie : client().cookieJar().loadForRequest(HttpUrl.get(target + path)))
                    request.append("Cookie: ").append(cookie.name()).append('=').append(cookie.value()).append("\r\n");
                OutputStream toHost = remote.getOutputStream();
                write(toHost, request.append("\r\n").toString());
                BufferedSource fromHost = Okio.buffer(Okio.source(remote.getInputStream()));
                String status = fromHost.readUtf8LineStrict(256);
                Headers response = LanRequest.readHeaders(fromHost);
                String accept = response.get("Sec-WebSocket-Accept");
                if (!status.startsWith("HTTP/1.1 101 ") || accept == null) {
                    reject(output, 403);
                    return;
                }
                write(output, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
                        + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n");
                remote.setSoTimeout(0);
                local.setSoTimeout(0);
                workers.execute(() -> {
                    try { copy(input, toHost); }
                    catch (IOException ignored) { }
                    finally { shutdown(remote); }
                });
                copy(fromHost, output);
            } finally {
                active.remove(remote);
            }
        }
    }

    private static void copy(BufferedSource source, OutputStream out) throws IOException {
        byte[] bytes = new byte[16384];
        int n;
        while ((n = source.read(bytes)) != -1) out.write(bytes, 0, n);
    }

    private static void write(OutputStream output, String line) throws IOException {
        output.write(line.getBytes(StandardCharsets.US_ASCII));
        output.flush();
    }

    private static void reject(OutputStream output, int status) throws IOException {
        write(output, "HTTP/1.1 " + status + " Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
}
