package dev.aork.mobile;

import static org.junit.Assert.*;

import java.util.List;
import org.junit.Test;

public class HostTabsTest {
    private static final String LAN = "https://192.168.10.8:6689";
    private static final String PIN = "A".repeat(43);
    private final Host laptop = Host.parse(LAN, PIN);
    private final Host desktop = Host.parse("https://work.example", null);
    private final Host server = Host.parse("https://work.example:8443", null);
    private final HostTabs<Object> tabs = new HostTabs<>();

    @Test public void onlyOpenedHostsGetTabsAndReopeningReusesTheSamePage() {
        assertTrue(tabs.all().isEmpty());
        assertNull(tabs.visible());
        assertNull(tabs.get(laptop));
        assertEquals(0, tabs.number(laptop));

        Object first = tabs.select(laptop, Object::new);
        Object second = tabs.select(desktop, Object::new);
        assertSame(second, tabs.visible());
        Host sameLaptop = Host.parse(LAN, PIN);
        assertSame(first, tabs.select(sameLaptop, () -> {
            throw new AssertionError("Reopening a workbench must not create another page");
        }));
        assertSame(first, tabs.visible());
        assertEquals(List.of(first, second), tabs.all());
        assertEquals(1, tabs.number(sameLaptop));
    }

    @Test public void failedCreationLeavesThePreviousSelectionIntact() {
        Object current = tabs.select(laptop, Object::new);
        assertThrows(IllegalStateException.class, () -> tabs.select(desktop, () -> {
            throw new IllegalStateException();
        }));
        assertSame(current, tabs.visible());
        assertEquals(0, tabs.number(desktop));
        assertEquals(List.of(current), tabs.all());
    }

    @Test public void differentPinsAndPortsNeverShareAPage() {
        Host rotated = Host.parse(LAN, "b".repeat(42) + "I");
        Object original = tabs.select(laptop, Object::new);
        Object replacement = tabs.select(rotated, Object::new);
        Object standardPort = tabs.select(desktop, Object::new);
        Object otherPort = tabs.select(server, Object::new);
        assertNotSame(original, replacement);
        assertNotSame(standardPort, otherPort);
        assertEquals(List.of(original, replacement, standardPort, otherPort), tabs.all());
        assertSame(original, tabs.get(laptop));
        assertSame(standardPort, tabs.get(desktop));
    }

    @Test public void optionsAndHomeHidePagesWithoutClosingThem() {
        Object page = tabs.select(laptop, Object::new);
        tabs.showOptions(true);
        assertTrue(tabs.options());
        assertNull(tabs.visible());
        assertSame(page, tabs.last());
        tabs.showOptions(false);
        assertSame(page, tabs.visible());
        tabs.showOptions(true);
        tabs.home();
        assertFalse(tabs.options());
        assertNull(tabs.visible());
        assertNull(tabs.last());
        assertEquals(List.of(page), tabs.all());
        tabs.showOptions(true);
        assertSame(page, tabs.select(laptop, Object::new));
        assertFalse(tabs.options());
        assertSame(page, tabs.visible());
    }

    @Test public void closingBackgroundTabPreservesSelectionAndReusesOnlyItsNumber() {
        Object first = tabs.select(laptop, Object::new);
        Object second = tabs.select(desktop, Object::new);
        Object third = tabs.select(server, Object::new);
        assertSame(second, tabs.close(desktop));
        assertNull(tabs.close(desktop));
        assertNull(tabs.get(desktop));
        assertSame(third, tabs.visible());
        assertEquals(1, tabs.number(laptop));
        assertEquals(0, tabs.number(desktop));
        assertEquals(3, tabs.number(server));

        Object reopened = tabs.select(desktop, Object::new);
        assertNotSame(second, reopened);
        assertEquals(2, tabs.number(desktop));
        assertEquals(3, tabs.number(server));
        assertEquals(List.of(first, third, reopened), tabs.all());
    }

    @Test public void closingSelectedTabShowsANeighbourThenReturnsHomeAfterLastClose() {
        Object first = tabs.select(laptop, Object::new);
        Object second = tabs.select(desktop, Object::new);
        Object third = tabs.select(server, Object::new);
        tabs.select(desktop, Object::new);
        assertSame(second, tabs.close(desktop));
        assertSame(first, tabs.visible());
        assertSame(first, tabs.close(laptop));
        assertSame(third, tabs.visible());
        assertSame(third, tabs.close(server));
        assertTrue(tabs.all().isEmpty());
        assertNull(tabs.visible());
        assertNull(tabs.last());
    }

    @Test public void reconnectReplacesOnlyTheTargetAndKeepsItsPositionAndNumber() {
        Object first = tabs.select(laptop, Object::new);
        Object second = tabs.select(desktop, Object::new);
        tabs.showOptions(true);
        Object fresh = new Object();
        tabs.replace(Host.parse(LAN, PIN), fresh);
        assertFalse(tabs.options());
        assertSame(fresh, tabs.visible());
        assertSame(fresh, tabs.get(laptop));
        assertNotSame(first, tabs.get(laptop));
        assertEquals(1, tabs.number(laptop));
        assertEquals(2, tabs.number(desktop));
        assertThrows(IllegalStateException.class, () -> tabs.replace(server, new Object()));
        assertEquals(List.of(fresh, second), tabs.all());
    }
}
