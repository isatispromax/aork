package dev.aork.mobile;

import static org.junit.Assert.*;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;

public class RecentHostsTest {
    private static final String WEB = "https://example.test";
    private static final String LAN = "https://192.168.10.8:6689";
    private static final String PIN = "b".repeat(42) + "I";
    private static final String PAIR = "/#pair=" + "A".repeat(43);

    @Test public void reopeningMovesOnlyThatHostToTheFrontAndNeverStoresTheInvitation() {
        Map<String, Long> saved = new LinkedHashMap<>();
        saved.put(Host.invite(WEB + PAIR).host.key(), 20L);
        saved.put(Host.invite(LAN + PAIR + "&pin=" + PIN).host.key(), 10L);
        saved.put(WEB + ":8443", 30L);
        saved.put(LAN + "|" + "c".repeat(42) + "I", 40L);
        saved.put(Host.parse(LAN, PIN).key(), 4_000_000_000L);

        List<Host> recent = Host.recent(saved);
        assertEquals(List.of(LAN + "|" + PIN, LAN + "|" + "c".repeat(42) + "I", WEB + ":8443", WEB),
                recent.stream().map(Host::key).toList());
        assertEquals("192.168.10.8:6689", recent.get(0).title());
        assertEquals(PIN, recent.get(0).pin);
        assertEquals("example.test", recent.get(3).title());
        assertNull(recent.get(3).pin);
    }

    @Test public void skipsCorruptOrSensitiveEntriesWithoutLosingOtherHosts() {
        Map<String, Object> saved = Map.of(
                WEB, 1L, WEB + PAIR, 2L, LAN + "|bad", 3L, "http://example.test", 4L,
                WEB + ":8001", 0L, WEB + ":8002", -1L, WEB + ":8003", 9, WEB + ":8004", "10");
        assertEquals(List.of(WEB), Host.recent(saved).stream().map(Host::key).toList());
    }

    @Test public void sameAddressWithDifferentCertificatesIsDistinguishableInThePicker() {
        Host first = Host.parse(LAN, PIN);
        Host second = Host.parse(LAN, "A".repeat(43));
        List<Host> records = List.of(first, second, Host.parse(WEB, null));
        assertEquals(first.title(), first.recordTitle(List.of(first)));
        assertNotEquals(first.recordTitle(records), second.recordTitle(records));
        assertTrue(first.recordTitle(records).contains(PIN.substring(0, 8)));
        assertFalse(first.recordTitle(records).contains(PIN));
    }

    @Test public void webSessionMustMatchOneExactOriginEvenWhenWebViewSharesCookiesAcrossPorts() {
        Host first = Host.parse(WEB, null);
        Host second = Host.parse(WEB + ":8443", null);
        String header = first.cookieName() + "=v1.issued.signature";
        String other = second.cookieName() + "=v1.other.signature";
        assertEquals(header, first.webCookie(other + "; " + header + "; example=123"));
        assertNull(first.webCookie(header + "; " + header));
        assertNull(first.webCookie(first.cookieName() + "="));
        assertNull(first.webCookie(other));
        assertNull(first.webCookie(null));
        Host pinned = Host.parse(LAN, PIN);
        assertNull(pinned.webCookie(pinned.cookieName() + "=v1.issued.signature"));
    }
}
