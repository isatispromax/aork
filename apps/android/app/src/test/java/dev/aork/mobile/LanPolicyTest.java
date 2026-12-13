package dev.aork.mobile;

import static org.junit.Assert.*;

import java.io.IOException;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import okhttp3.Cookie;
import okhttp3.CookieJar;
import okhttp3.Headers;
import okhttp3.HttpUrl;
import okhttp3.Request;
import okio.Buffer;
import org.junit.Test;

public class LanPolicyTest extends LanCertificate {
    private static final String ORIGIN = "https://127.0.0.1:60123";

    @Test public void onlyTrustsThePinnedLeafAndItsAdvertisedAddress() throws Exception {
        X509Certificate[] chain = {leaf};
        LanTls trust = new LanTls(ORIGIN, pin, CookieJar.NO_COOKIES);
        trust.checkServerTrusted(chain, "RSA");
        assertThrows(CertificateException.class, () -> new LanTls(ORIGIN, "A".repeat(43), CookieJar.NO_COOKIES)
                .checkServerTrusted(chain, "RSA"));
        assertThrows(CertificateException.class, () -> new LanTls("https://127.0.0.2:60123", pin, CookieJar.NO_COOKIES)
                .checkServerTrusted(chain, "RSA"));
        assertThrows(IOException.class, () -> new LanTls("http://127.0.0.1:60123", pin, CookieJar.NO_COOKIES));
        assertThrows(IOException.class, () -> new LanTls(ORIGIN, "invalid", CookieJar.NO_COOKIES));
        assertFalse(trust.client.followRedirects());
        assertFalse(trust.client.retryOnConnectionFailure());
    }

    @Test public void isolatesEachWebViewAndRequiresExactOriginOnWritesAndWebSockets() {
        LanRequest view = new LanRequest(50001);
        Headers good = new Headers.Builder().add("Host", "127.0.0.1:50001")
                .add("Cookie", view.browserCookie().split(";")[0]).build();
        assertTrue(view.authorized("GET", good));
        assertFalse(view.authorized("POST", good));
        assertFalse(view.authorized("GET", good.newBuilder().add("Upgrade", "websocket").build()));
        Headers local = good.newBuilder().add("Origin", view.origin()).build();
        assertTrue(view.authorized("POST", local));
        assertTrue(view.authorized("GET", local.newBuilder().add("Upgrade", "websocket").build()));
        assertFalse(new LanRequest(50001).authorized("POST", local));
        assertFalse(view.authorized("GET", local.newBuilder().set("Host", "127.0.0.1:50111").build()));
        assertFalse(view.authorized("POST", local.newBuilder().set("Origin", "http://127.0.0.1:50111").build()));
        assertFalse(view.authorized("GET", local.newBuilder().set("Sec-Fetch-Site", "cross-site").build()));
    }

    @Test public void sharedCookieStoreKeepsEachTabBoundToItsOwnOrigin() throws Exception {
        LanRequest first = new LanRequest(50001);
        LanRequest second = new LanRequest(50002);
        String a = first.browserCookie().split(";")[0];
        String b = second.browserCookie().split(";")[0];
        assertNotEquals(a.split("=")[0], b.split("=")[0]);
        Headers firstTab = new Headers.Builder().add("Host", "127.0.0.1:50001")
                .add("Cookie", b + "; " + a).add("Origin", first.origin()).build();
        Headers secondTab = firstTab.newBuilder().set("Host", "127.0.0.1:50002").set("Origin", second.origin()).build();
        assertTrue(first.authorized("POST", firstTab));
        assertTrue(second.authorized("POST", secondTab));
        assertFalse(first.authorized("GET", firstTab.newBuilder().set("Cookie", b).build()));
        assertFalse(second.authorized("GET", secondTab.newBuilder().set("Cookie", a).build()));
        Headers cross = firstTab.newBuilder().set("Host", "127.0.0.1:50002").build();
        assertFalse(first.authorized("GET", cross));
        assertFalse(second.authorized("POST", cross));
        assertFalse(second.authorized("GET", cross.newBuilder().add("Upgrade", "websocket").build()));
        assertFalse(second.authorized("GET", cross.newBuilder().removeAll("Origin")
                .add("Referer", first.origin() + "/").build()));
        assertTrue(second.authorized("GET", secondTab.newBuilder().add("Referer", second.origin() + "/").build()));
        Request forwarded = LanRequest.toUpstream("GET", new Request.Builder().url(ORIGIN), firstTab, new Buffer());
        assertNull(forwarded.header("Cookie"));
    }

    @Test public void delayedRemovalTargetsOnlyTheClosedTabEvenAfterPortReuse() {
        LanRequest previous = new LanRequest(50001);
        LanRequest next = new LanRequest(50001);
        HttpUrl url = HttpUrl.get(previous.origin());
        Cookie original = Cookie.parse(url, previous.browserCookie());
        Cookie removal = Cookie.parse(url, previous.expiredCookie());
        Cookie replacement = Cookie.parse(url, next.browserCookie());
        assertEquals(original.name(), removal.name());
        assertEquals(original.path(), removal.path());
        assertEquals(original.domain(), removal.domain());
        assertEquals("", removal.value());
        assertTrue(removal.expiresAt() <= 0);
        assertNotEquals(replacement.name(), removal.name());
        Headers after = new Headers.Builder().add("Host", "127.0.0.1:50001")
                .add("Cookie", next.browserCookie().split(";")[0]).build();
        assertFalse(previous.authorized("GET", after));
        assertTrue(next.authorized("GET", after));
    }

    @Test public void onlyAllowsWorkbenchResourcesAndUnambiguousHeaders() {
        for (String path : new String[]{"/", "/api/pairing", "/api/events?cursor=0&streamId=one&graph=two",
                "/plugins/012/client.js", "/assets/aork-mark.svg", "/runtime/react.js", "/api/resources/files?path=%2Fa"})
            assertTrue(path, LanRequest.allowedPath(path));
        for (String path : new String[]{"//attacker.invalid/", "/?token=secret", "/api/../../", "/api/%2e%2e/",
                "/api/commands/a\r\nConnection:close", "https://attacker.invalid", "/private", "/api/a#hash"})
            assertFalse(path, LanRequest.allowedPath(path));
        assertThrows(IOException.class, () -> LanRequest.readHeaders(
                new Buffer().writeUtf8("Host: one\r\nhost: two\r\n\r\n")));
    }

    @Test public void preservesBinaryContentAndStripsLocalHeaders() throws Exception {
        byte[] body = {0, 1, (byte) 255};
        Headers headers = LanRequest.readHeaders(new Buffer().writeUtf8("Content-Length: 3\r\n"
                + "Content-Type: application/octet-stream\r\nOrigin: http://127.0.0.1:60000\r\n"
                + "Cookie: temporary\r\nX-Aork-Graph: graph\r\nX-Aork-CSRF: token\r\n\r\n"));
        Request.Builder builder = new Request.Builder().url(ORIGIN + "/api/resources/file").header("Origin", ORIGIN);
        Request forwarded = LanRequest.toUpstream("POST", builder, headers, new Buffer().write(body));
        assertNotNull(forwarded);
        assertEquals(ORIGIN, forwarded.header("Origin"));
        assertEquals("graph", forwarded.header("X-Aork-Graph"));
        assertEquals("token", forwarded.header("X-Aork-CSRF"));
        assertNull(forwarded.header("Cookie"));
        Buffer actual = new Buffer();
        forwarded.body().writeTo(actual);
        assertArrayEquals(body, actual.readByteArray());
        assertNull(LanRequest.toUpstream("POST", builder,
                headers.newBuilder().set("Content-Length", "8388609").build(), new Buffer()));
    }
}
