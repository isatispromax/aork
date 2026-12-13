package dev.aork.mobile;

import java.io.IOException;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import java.util.UUID;
import okhttp3.Headers;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okio.BufferedSource;

/** The local access capability belongs to a single listener, not to the Host session. */
final class LanRequest {
    static final int MAX_HEAD = 24 * 1024;
    private static final int MAX_UPLOAD = 8 * 1024 * 1024;
    private static final String COOKIE_FLAGS = "; Path=/; HttpOnly; SameSite=Strict";
    private final String authority;
    // WebView shares cookies across ports. A fresh name also isolates delayed
    // removals when Android reuses a recently closed listener's port.
    private final String cookieName = "aork_loopback_" + UUID.randomUUID();
    private final String capability;

    LanRequest(int port) {
        this.authority = "127.0.0.1:" + port;
        byte[] nonce = new byte[32];
        new SecureRandom().nextBytes(nonce);
        this.capability = cookieName + "=" + Base64.getUrlEncoder().withoutPadding().encodeToString(nonce);
    }

    String origin() { return "http://" + authority; }
    String browserCookie() { return capability + COOKIE_FLAGS; }
    String expiredCookie() { return cookieName + "=; Max-Age=0" + COOKIE_FLAGS; }

    boolean authorized(String method, Headers headers) {
        if (!authority.equals(headers.get("Host")) || headers.get("Transfer-Encoding") != null
                || headers.get("Service-Worker") != null || !("GET".equals(method) || "POST".equals(method))) return false;
        String site = headers.get("Sec-Fetch-Site");
        if (site != null && !site.equals("same-origin") && !site.equals("none")) return false;
        String source = headers.get("Origin");
        if ((source != null || method.equals("POST") || headers.get("Upgrade") != null)
                && !origin().equals(source)) return false;
        // A subresource GET may omit Origin even when another local tab initiated it.
        String referer = headers.get("Referer");
        if (referer != null && !referer.equals(origin()) && !referer.startsWith(origin() + "/")) return false;
        String cookies = headers.get("Cookie");
        return cookies != null && Arrays.stream(cookies.split(";")).anyMatch(c -> capability.equals(c.trim()));
    }

    static boolean allowedPath(String path) {
        if (!path.matches("[!-~]+") || path.indexOf('#') >= 0 || path.indexOf('\\') >= 0) return false;
        if (path.equals("/")) return true;
        String route = path.split("\\?", 2)[0];
        return route.matches("/(api|assets|plugins|runtime)/[A-Za-z0-9_@./~-]+")
                && !route.contains("/.") && !route.contains("//");
    }

    static Headers readHeaders(BufferedSource input) throws IOException {
        Headers.Builder builder = new Headers.Builder();
        int remaining = LanRequest.MAX_HEAD;
        while (remaining > 0) {
            String line = input.readUtf8LineStrict(remaining);
            if (line.isEmpty()) return builder.build();
            remaining -= line.length() + 2;
            int separator = line.indexOf(':');
            if (separator <= 0) throw new IOException("Malformed header");
            String name = line.substring(0, separator);
            if (builder.get(name) != null) throw new IOException("Duplicate header");
            builder.add(name, line.substring(separator + 1));
        }
        throw new IOException("Headers too large");
    }

    static Request toUpstream(String method, Request.Builder request, Headers headers, BufferedSource input)
            throws IOException {
        for (String name : new String[] {"X-Aork-Graph", "X-Aork-CSRF", "User-Agent", "Accept"}) {
            if (headers.get(name) != null) request.header(name, headers.get(name));
        }
        if (method.equals("POST")) {
            String size = headers.get("Content-Length");
            String type = headers.get("Content-Type");
            if (size == null || !size.matches("[0-9]{1,8}") || Integer.parseInt(size) > MAX_UPLOAD
                    || type == null || MediaType.parse(type) == null) {
                return null;
            }
            request.post(RequestBody.create(input.readByteArray(Integer.parseInt(size)), MediaType.get(type)));
        }
        return request.build();
    }
}
