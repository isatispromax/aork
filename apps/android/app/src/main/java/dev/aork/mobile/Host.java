package dev.aork.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.webkit.CookieManager;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import okhttp3.Cookie;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;

/** Only the canonical origin and, on a private connection, the certificate digest are remembered. */
final class Host {
    private static final Pattern INVITE = Pattern.compile("pair=([A-Za-z0-9_-]{43})(?:&pin=([A-Za-z0-9_-]{43}))?");
    final String origin;
    final String pin;

    private Host(String origin, String pin) {
        this.origin = origin;
        this.pin = pin;
    }

    static final class Invitation {
        final Host host;
        final String fragment;

        Invitation(Host host, String token) {
            this.host = host;
            fragment = "#pair=" + token;
        }
    }

    /** A link can be offered for manual retry only until the first document
     * loads. After that the page may already have spent its single-use token. */
    static final class Opening {
        private String retry;

        Opening(String fragment) { retry = fragment; }
        String retryFragment() { return retry; }
        void pageLoaded() { retry = null; }

        boolean failedDocument(int status) {
            // Before sign-in the Host serves the actual login/pairing HTML with 401.
            return status >= 400 && status != 401;
        }
    }

    enum AccessCheck {
        CONNECTED, PAIR_AGAIN, WAIT;

        static AccessCheck from(String state, boolean pairing) {
            if ("authenticated".equals(state)) return CONNECTED;
            // While approving a new invitation, unauthenticated is expected.
            if (!pairing && "unauthenticated".equals(state)) return PAIR_AGAIN;
            return WAIT;
        }
    }

    static Invitation invite(String raw) {
        if (raw == null || raw.length() > 1024) throw new IllegalArgumentException();
        URI uri = URI.create(raw.trim());
        Matcher parts = INVITE.matcher(uri.getRawFragment() == null ? "" : uri.getRawFragment());
        if (!parts.matches() || uri.getRawQuery() != null || !"/".equals(uri.getRawPath()))
            throw new IllegalArgumentException();
        String origin = uri.getScheme() + "://" + uri.getRawAuthority();
        return new Invitation(parse(origin, parts.group(2)), parts.group(1));
    }

    static Host parse(String origin, String pin) {
        HttpUrl url = HttpUrl.get(origin);
        if (!url.isHttps() || !url.toString().equals(origin + "/") ||
                !url.encodedPath().equals("/") || url.query() != null || url.fragment() != null ||
                !url.username().isEmpty() || !url.password().isEmpty() ||
                url.host().equals("localhost") || url.host().endsWith(".localhost") ||
                url.host().startsWith("127.") || url.host().equals("::1") || url.host().equals("0.0.0.0"))
            throw new IllegalArgumentException();
        if (pin != null) {
            if (!pin.matches("[A-Za-z0-9_-]{43}") ||
                    !url.host().matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}") ||
                    !Base64.getUrlEncoder().withoutPadding().encodeToString(Base64.getUrlDecoder().decode(pin)).equals(pin))
                throw new IllegalArgumentException();
        }
        return new Host(origin, pin);
    }

    String key() { return origin + (pin == null ? "" : "|" + pin); }
    String title() { return origin.substring("https://".length()); }

    String recordTitle(List<Host> records) {
        if (pin != null) {
            for (Host other : records) {
                if (origin.equals(other.origin) && !pin.equals(other.pin))
                    return title() + " · 证书 " + pin.substring(0, 8);
            }
        }
        return title();
    }

    static SharedPreferences saved(Context context) {
        return context.getSharedPreferences("hosts", Context.MODE_PRIVATE);
    }

    static Host find(Context context, String key) {
        if (key == null || !history(context).containsKey(key)) return null;
        return fromKey(key);
    }

    static Map<String, Long> history(Context context) {
        return withLanHistory(saved(context).getAll(), LanSession.stored(context).getAll());
    }

    // Older versions could receive and encrypt the LAN session before the
    // Activity recorded its timestamp. Recover the address, never its secret.
    static final long UNKNOWN_TIME = 1L;
    static Map<String, Long> withLanHistory(Map<String, ?> saved, Map<String, ?> sessions) {
        Map<String, Long> result = new HashMap<>();
        for (Map.Entry<String, ?> entry : saved.entrySet()) {
            if (entry.getValue() instanceof Long time && time > 0 && fromKey(entry.getKey()) != null)
                result.put(entry.getKey(), time);
        }
        for (Map.Entry<String, ?> entry : sessions.entrySet()) {
            if (!(entry.getValue() instanceof String value) || value.isEmpty() || result.containsKey(entry.getKey())) continue;
            Host host = fromKey(entry.getKey());
            if (host != null && host.pin != null) result.put(host.key(), UNKNOWN_TIME);
        }
        return result;
    }

    static List<Host> recent(Map<String, ?> saved) {
        List<Host> hosts = new ArrayList<>();
        for (Map.Entry<String, ?> entry : saved.entrySet()) {
            if (!(entry.getValue() instanceof Long time) || time <= 0 || entry.getKey() == null) continue;
            Host host = fromKey(entry.getKey());
            if (host != null) hosts.add(host);
        }
        hosts.sort(Comparator.comparingLong((Host h) -> (Long) saved.get(h.key())).reversed()
                .thenComparing(Host::key));
        return hosts;
    }

    private static Host fromKey(String key) {
        if (key == null || key.length() > 1024) return null;
        int split = key.indexOf('|');
        try {
            return split < 0 ? parse(key, null) : parse(key.substring(0, split), key.substring(split + 1));
        } catch (IllegalArgumentException ex) {
            return null;
        }
    }

    void forget(Context context) {
        if (pin != null) {
            LanGateway.forget(context, origin, pin);
        } else {
            CookieManager cookies = CookieManager.getInstance();
            cookies.setCookie(origin, cookieName() + "=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict", null);
            cookies.flush();
        }
        saved(context).edit().remove(key()).apply();
    }

    boolean acceptsPairingCookie(Cookie cookie) {
        return cookie.name().equals(cookieName()) && cookie.secure() && cookie.httpOnly()
                && cookie.hostOnly() && cookie.path().equals("/") && cookie.matches(HttpUrl.get(origin))
                && !cookie.value().isEmpty() && cookie.expiresAt() > System.currentTimeMillis();
    }

    private static String digest(String value) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(hash);
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    String cookieName() { return "__Host-aork_session-" + digest(origin); }

    // WebView shares cookies across ports. Only one unambiguous cookie for
    // this origin may be used. Pinned sessions never come from the WebView.
    String webCookie(String cookies) {
        if (pin != null || cookies == null) return null;
        String prefix = cookieName() + "=";
        String match = null;
        for (String part : cookies.split(";")) {
            String cookie = part.trim();
            if (!cookie.startsWith(prefix)) continue;
            if (match != null || !cookie.substring(prefix.length()).matches("[A-Za-z0-9_.-]{1,2048}")) return null;
            match = cookie;
        }
        return match;
    }

    String webSessionDigest() {
        String cookie = webCookie(CookieManager.getInstance().getCookie(origin));
        return cookie == null ? null : digest(cookie);
    }

    Request.Builder request(String path) {
        if (!path.startsWith("/api/")) throw new IllegalArgumentException();
        Request.Builder request = new Request.Builder().url(origin + path).header("Origin", origin);
        if (pin != null) return request; // The pinned client supplies the Keystore-backed session.
        String cookie = webCookie(CookieManager.getInstance().getCookie(origin));
        if (cookie != null) request.header("Cookie", cookie);
        return request;
    }

    static final OkHttpClient PUBLIC = new OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).build();
}
