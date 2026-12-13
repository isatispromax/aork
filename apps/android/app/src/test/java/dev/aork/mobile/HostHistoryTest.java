package dev.aork.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.util.List;
import java.util.Map;
import org.junit.Test;

public class HostHistoryTest {
    private static final String WEB = "https://work.example";
    private static final String LAN = "https://192.168.3.24:61361";
    private static final String FIRST = LAN + "|" + "A".repeat(43);
    private static final String SECOND = LAN + "|" + "B".repeat(42) + "I";

    @Test public void recoversMissingHistoryWithoutReplacingKnownDatesOrMixingCertificates() {
        Map<String, Long> saved = Map.of(WEB, 42L, FIRST, 1_800_000_000_000L);
        Map<String, String> sessions = Map.of(FIRST, "encrypted-one", SECOND, "encrypted-two");
        Map<String, Long> merged = Host.withLanHistory(saved, sessions);

        assertEquals(Map.of(WEB, 42L, FIRST, 1_800_000_000_000L, SECOND, 1L), merged);
        assertEquals(List.of(FIRST, WEB, SECOND), Host.recent(merged).stream().map(Host::key).toList());
        assertEquals(merged, Host.withLanHistory(merged, sessions));
    }

    @Test public void recoveredWorkbenchesWithUnknownDatesHaveStableOrder() {
        Map<String, Long> merged = Host.withLanHistory(Map.of(FIRST, -1L),
                Map.of(SECOND, "encrypted-two", FIRST, "encrypted-one"));
        assertEquals(Map.of(FIRST, 1L, SECOND, 1L), merged);
        assertEquals(List.of(FIRST, SECOND), Host.recent(merged).stream().map(Host::key).toList());
    }

    @Test public void onlyPinnedLanSessionKeysCanRestoreMissingHistory() {
        String invite = LAN + "/#pair=" + "X".repeat(43) + "&pin=" + "A".repeat(43);
        Map<String, Object> sessions = Map.of(
                WEB, "encrypted", LAN, "encrypted", FIRST, "", SECOND, 123L,
                LAN + "|bad", "encrypted", invite, "encrypted", WEB + "/?token=secret", "encrypted");
        assertTrue(Host.withLanHistory(Map.of(), sessions).isEmpty());
    }
}
