package dev.aork.mobile;

import static org.junit.Assert.*;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import com.google.zxing.qrcode.QRCodeWriter;

import org.junit.Test;
import okhttp3.Cookie;
import okhttp3.HttpUrl;

public class MobileShellTest {
    private static final String TOKEN = "A".repeat(43);
    private static final String PIN = "b".repeat(42) + "I";
    private static final String LOCAL = "https://192.168.10.8:6689";
    private static final String REMOTE = "https://example.test";

    @Test public void showsTheInstalledAppVersionAndFullBuildNumberWithoutAHost() {
        assertEquals("Aork 安卓版 0.1.0（构建 1）", ShellUi.versionLabel("0.1.0", 1));
        assertEquals("Aork 安卓版 1.2.3-beta（构建 4294967297）", ShellUi.versionLabel("1.2.3-beta", 4294967297L));
        assertEquals("Aork 安卓版 · 构建 25", ShellUi.versionLabel(null, 25));
    }

    @Test public void onlyExplicitLossOfAccessDuringReconnectRequiresANewInvitation() {
        assertEquals(Host.AccessCheck.PAIR_AGAIN, Host.AccessCheck.from("unauthenticated", false));
        assertEquals(Host.AccessCheck.WAIT, Host.AccessCheck.from("unauthenticated", true));
        for (boolean pairing : new boolean[]{true, false}) {
            assertEquals(Host.AccessCheck.CONNECTED, Host.AccessCheck.from("authenticated", pairing));
            assertEquals(Host.AccessCheck.WAIT, Host.AccessCheck.from("unavailable", pairing));
            assertEquals(Host.AccessCheck.WAIT, Host.AccessCheck.from(null, pairing));
        }
    }

    @Test public void initialLoadCanRetryWithoutReplayingAnAlreadyOpenedInvitation() {
        String fragment = Host.invite(LOCAL + "/#pair=" + TOKEN + "&pin=" + PIN).fragment;
        Host.Opening opening = new Host.Opening(fragment);
        assertTrue(opening.failedDocument(403));
        assertTrue(opening.failedDocument(502));
        assertEquals(fragment, opening.retryFragment());
        assertFalse(opening.failedDocument(401));
        assertFalse(opening.failedDocument(200));
        opening.pageLoaded();
        assertNull(opening.retryFragment());
        assertEquals("", new Host.Opening("").retryFragment());
    }

    @Test public void decodesCameraLuminanceAndKeepsThePinOutOfTheWebView() throws Exception {
        String link = LOCAL + "/#pair=" + TOKEN + "&pin=" + PIN;
        BitMatrix image = new QRCodeWriter().encode(link, BarcodeFormat.QR_CODE, 600, 600);
        byte[] frame = new byte[600 * 600];
        for (int y = 0; y < 600; y++) for (int x = 0; x < 600; x++)
            frame[x + 600 * y] = image.get(x, y) ? 0 : (byte) 255;
        PlanarYUVLuminanceSource source = new PlanarYUVLuminanceSource(frame, 600, 600, 0, 0, 600, 600, false);
        Host.Invitation result = Host.invite(new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(source))).getText());
        assertEquals(LOCAL, result.host.origin);
        assertEquals(PIN, result.host.pin);
        assertEquals("#pair=" + TOKEN, result.fragment);
        assertEquals(LOCAL + "|" + PIN, result.host.key());
        assertFalse(result.host.key().contains(TOKEN));
    }

    @Test public void httpsHostsDoNotCarryALocalCertificateOrAnInvitationInHistory() {
        Host.Invitation result = Host.invite(" " + REMOTE + "/#pair=" + TOKEN + "\n");
        assertNull(result.host.pin);
        assertEquals(REMOTE, result.host.key());
        assertEquals("#pair=" + TOKEN, result.fragment);
        assertNotEquals(result.host.cookieName(), Host.parse(REMOTE + ":444", null).cookieName());
    }

    @Test public void onlyALiveSessionForThisHostCanCreateARecentConnection() {
        Host host = Host.parse(LOCAL, PIN);
        HttpUrl url = HttpUrl.get(LOCAL + "/api/pairing");
        String header = host.cookieName() + "=ok; Path=/; Secure; HttpOnly; Max-Age=3600";
        assertTrue(host.acceptsPairingCookie(Cookie.parse(url, header)));
        assertFalse(Host.parse(LOCAL.replace("6689", "6690"), PIN).acceptsPairingCookie(Cookie.parse(url, header)));
        assertFalse(host.acceptsPairingCookie(Cookie.parse(url, header.replace("3600", "0"))));
        assertFalse(host.acceptsPairingCookie(Cookie.parse(url, header.replace("HttpOnly;", ""))));
        assertFalse(host.acceptsPairingCookie(Cookie.parse(url, header.replace("Secure;", ""))));
    }

    @Test public void rejectsForeignPathsTokensUrlsAndMalformedPins() {
        String pair = "/#pair=" + TOKEN;
        for (String link : new String[] {
                "http://192.168.10.8" + pair, "javascript:alert(1)" + pair, "https://user@example.test" + pair,
                "https://127.0.0.1:2119" + pair, REMOTE + "/user" + pair, REMOTE + "/?token=" + TOKEN,
                REMOTE + pair + "&pair=" + TOKEN, REMOTE + pair + "&pin=" + PIN, LOCAL + pair + "&pin=bad",
                LOCAL + pair + "&pin=" + PIN + "&other", LOCAL + pair + "%0a", REMOTE + "/#pair="
        }) assertThrows(link, IllegalArgumentException.class, () -> Host.invite(link));
    }

    @Test public void alertLinksOpenTheMatchingWorkspaceAndSession() {
        TaskAlert permission = TaskAlert.from("interactions.changed", "id-1", "pending", "s1", "", "");
        TaskAlert question = TaskAlert.from("interactions.inputChanged", "id-2", "pending", "s2", "", "");
        assertEquals("needsPermission", permission.notificationSetting());
        assertEquals("needsPermission", question.notificationSetting());
        assertEquals("#workspace=w1&session=s1&interaction=id-1", permission.fragment("w1"));
        assertEquals("#workspace=w2&session=s2&input=id-2", question.fragment("w2"));
        assertTrue(TaskAlert.validFragment(question.fragment("w2")));
        assertNull(TaskAlert.from("interactions.changed", "id-1", "answered", "s1", "", ""));
        assertNull(TaskAlert.from("interactions.changed", "id-1", "pending", "s1&settings=bad", "", ""));
        assertFalse(TaskAlert.validFragment("#session=s1&settings=bad"));
        assertFalse(TaskAlert.validFragment("#pair=" + TOKEN));
    }

    @Test public void duplicateCompletionFactsShareOneNotificationKey() {
        TaskAlert complete = TaskAlert.from("sessions.turnChanged", "turn1", "completed", "s1", "", "");
        TaskAlert reply = TaskAlert.from("sessions.replyCompleted", "a1", "", "s1", "turn1", "a1");
        assertEquals("taskComplete", reply.notificationSetting());
        assertEquals("couldNotFinish", TaskAlert.from("sessions.turnChanged", "turn1", "failed", "s1", "", "").notificationSetting());
        assertEquals("couldNotFinish", TaskAlert.from("sessions.runChanged", "run1", "unknown", "s1", "", "").notificationSetting());
        assertEquals(complete.key, reply.key);
        assertNotEquals(complete.key, TaskAlert.from("sessions.turnChanged", "turn1", "failed", "s1", "", "").key);
        assertNull(TaskAlert.from("sessions.turnChanged", "turn1", "running", "s1", "", ""));
        assertNull(TaskAlert.from("sessions.turnChanged", "turn1", "completed", "", "", ""));
    }
}
