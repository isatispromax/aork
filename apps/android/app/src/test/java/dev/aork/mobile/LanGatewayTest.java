package dev.aork.mobile;

import static org.junit.Assert.*;

import java.net.InetAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLException;
import java.net.SocketException;
import javax.net.ssl.SSLServerSocket;
import okhttp3.Cookie;
import okhttp3.CookieJar;
import okhttp3.HttpUrl;
import okio.BufferedSource;
import okio.Okio;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/** Real loopback HTTP, TLS and WebSocket traffic. No Android emulator or private key fixture required. */
public class LanGatewayTest extends LanCertificate {
    private SSLServerSocket server;
    private String origin;
    private LanGateway gateway;
    private String access;

    @Before public void open() throws Exception {
        server = (SSLServerSocket) tls.getServerSocketFactory().createServerSocket(0, 5, InetAddress.getByName("127.0.0.1"));
        server.setSoTimeout(5000);
        origin = "https://127.0.0.1:" + server.getLocalPort();
        CookieJar jar = new CookieJar() {
            volatile List<Cookie> cookies = Collections.emptyList();
            public void saveFromResponse(HttpUrl url, List<Cookie> value) { cookies = value; }
            public List<Cookie> loadForRequest(HttpUrl url) { return cookies; }
        };
        gateway = new LanGateway(origin, pin, jar);
        access = "Cookie: " + gateway.browserCookie().split(";")[0] + "\r\n";
    }

    @After public void close() throws Exception {
        if (gateway != null) gateway.close();
        if (server != null) server.close();
    }

    private static void send(Socket socket, String line) throws Exception {
        socket.getOutputStream().write(line.getBytes(StandardCharsets.US_ASCII));
        socket.getOutputStream().flush();
    }

    private static String head(BufferedSource input) throws Exception {
        StringBuilder all = new StringBuilder();
        String line;
        while (!(line = input.readUtf8LineStrict(1024)).isEmpty()) all.append(line).append('\n');
        return all.toString();
    }

    private Socket connect(String request, String headers, String body) throws Exception {
        URI url = URI.create(gateway.origin());
        Socket socket = new Socket(url.getHost(), url.getPort());
        socket.setSoTimeout(5000);
        send(socket, request + " HTTP/1.1\r\nHost: " + url.getAuthority() + "\r\n" + headers + "\r\n" + body);
        return socket;
    }

    private String fetch(String request, String headers, String body) throws Exception {
        try (Socket socket = connect(request, headers, body)) {
            return new String(socket.getInputStream().readAllBytes(), StandardCharsets.US_ASCII);
        }
    }

    @Test public void restrictsTheLoopbackListener() throws Exception {
        assertTrue(gateway.browserCookie().endsWith("; Path=/; HttpOnly; SameSite=Strict"));
        assertTrue(fetch("GET /", "", "").startsWith("HTTP/1.1 403"));
        assertTrue(fetch("GET /", "Cookie: aork_loopback=bad\r\n", "").startsWith("HTTP/1.1 403"));
        assertTrue(fetch("POST /api/pairing", access, "").startsWith("HTTP/1.1 403"));
        assertTrue(fetch("GET /api/events?x=1", access + "Upgrade: websocket\r\n", "").startsWith("HTTP/1.1 403"));
        assertTrue(fetch("GET /", access + "Origin: https://untrusted.invalid\r\n", "").startsWith("HTTP/1.1 403"));
        for (String request : new String[] { "GET //untrusted.invalid", "GET /?token=secret", "GET /api/../",
                "GET /api/%2e%2e/", "GET https://untrusted.invalid/", "CONNECT /" })
            assertTrue(request, fetch(request, access, "").startsWith("HTTP/1.1 403"));
    }

    @Test public void bindsToTheQrCertificateBeforeSendingHttp() throws Exception {
        gateway.close();
        gateway = new LanGateway(origin, "A".repeat(43), CookieJar.NO_COOKIES);
        access = "Cookie: " + gateway.browserCookie().split(";")[0] + "\r\n";
        FutureTask<String> result = new FutureTask<>(() -> fetch("GET /api/bootstrap", access, ""));
        new Thread(result).start();
        try (Socket peer = server.accept()) {
            peer.setSoTimeout(5000);
            try { assertEquals(-1, peer.getInputStream().read()); }
            catch (SSLException | SocketException expected) { }
        }
        assertTrue(result.get(5, TimeUnit.SECONDS).startsWith("HTTP/1.1 502"));
    }

    @Test public void relaysHostHeadersAndBytesWithoutExposingTheSecureCookie() throws Exception {
        FutureTask<Void> host = new FutureTask<>(() -> {
            try (Socket peer = server.accept()) {
                peer.setSoTimeout(5000);
                BufferedSource source = Okio.buffer(Okio.source(peer.getInputStream()));
                String request = head(source);
                assertTrue(request.startsWith("POST /api/pairing HTTP/1.1"));
                assertTrue(request.contains("Origin: " + origin + "\n"));
                assertFalse(request.contains("Cookie:"));
                assertEquals("{}", source.readUtf8(2));
                send(peer, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nSet-Cookie: __Host-aork_session-abc=secret; "
                        + "Secure; HttpOnly; Path=/\r\n\r\n{}");
                request = head(source);
                assertTrue(request.startsWith("POST /api/resources/workspace.write?file=%2Froot HTTP/1.1"));
                assertTrue(request.contains("Cookie: __Host-aork_session-abc=secret\n"));
                assertTrue(request.contains("X-Aork-Graph: graph\n"));
                assertTrue(request.contains("X-Aork-CSRF: token\n"));
                assertArrayEquals(new byte[]{1, 0, 2}, source.readByteArray(3));
                send(peer, "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nContent-Type: application/octet-stream\r\n\r\nx\0y");
            }
            return null;
        });
        new Thread(host).start();
        String base = access + "Origin: " + gateway.origin() + "\r\n";
        String auth = fetch("POST /api/pairing", base + "Content-Type: application/json\r\nContent-Length: 2\r\n", "{}");
        assertTrue(auth.endsWith("{}"));
        assertFalse(auth.contains("secret"));
        assertTrue(gateway.hasSession());
        String resource = fetch("POST /api/resources/workspace.write?file=%2Froot", base +
                "Content-Type: application/octet-stream\r\nX-Aork-Graph: graph\r\nX-Aork-CSRF: token\r\nContent-Length: 3\r\n", "\1\0\2");
        host.get(6, TimeUnit.SECONDS);
        assertTrue(resource.endsWith("x\0y"));
    }

    @Test public void webSocketPassesFramesInBothDirections() throws Exception {
        FutureTask<Void> host = new FutureTask<>(() -> {
            try (Socket peer = server.accept()) {
                peer.setSoTimeout(5000);
                BufferedSource source = Okio.buffer(Okio.source(peer.getInputStream()));
                String request = head(source);
                assertTrue(request.startsWith("GET /api/events?cursor=0&streamId=one&graph=two HTTP/1.1"));
                assertTrue(request.contains("Origin: " + origin + "\n"));
                assertFalse(request.contains("aork_loopback"));
                send(peer, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
                        + "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n");
                peer.getOutputStream().write(new byte[]{(byte) 0x81, 2, 'h', 'i'});
                assertArrayEquals(new byte[]{(byte) 0x81, (byte) 0x82, 1, 2, 3, 4, 'n', 'i'}, source.readByteArray(8));
            }
            return null;
        });
        new Thread(host).start();
        try (Socket local = connect("GET /api/events?cursor=0&streamId=one&graph=two", access
                + "Origin: " + gateway.origin() + "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
                + "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n", "")) {
            BufferedSource source = Okio.buffer(Okio.source(local.getInputStream()));
            assertTrue(head(source).startsWith("HTTP/1.1 101"));
            assertArrayEquals(new byte[]{(byte) 0x81, 2, 'h', 'i'}, source.readByteArray(4));
            local.getOutputStream().write(new byte[]{(byte) 0x81, (byte) 0x82, 1, 2, 3, 4, 'n', 'i'});
            host.get(6, TimeUnit.SECONDS);
        }
    }
}
