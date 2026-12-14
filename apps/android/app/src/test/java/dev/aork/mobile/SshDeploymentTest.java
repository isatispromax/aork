package dev.aork.mobile;

import static org.junit.Assert.*;

import com.jcraft.jsch.HostKeyRepository;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import okio.Buffer;
import org.junit.Test;

public class SshDeploymentTest {
    private static final String IP = "192.168.10.8";
    private static final String PIN = "A".repeat(43);
    private static final String SESSION = "v1.YQ." + "Z".repeat(43);
    private static final String READY = "AORK_READY " + PIN + " " + SESSION + "\n";
    private static final SshDeployment.Target TARGET =
            new SshDeployment.Target("aork.test", "2222", "alice", IP, "6688");
    private static final Host SAVED = Host.parse(TARGET.origin(), PIN);
    private static final String LOCAL = "0.1.0+123456abcdef";
    private static final String REMOTE = "0.1.0+abcdef123456";
    private static final String AVAILABLE = "AORK_VERSION " + REMOTE + " " + LOCAL + " available\n";
    private static final String UPDATED = "AORK_UPDATED " + PIN + "\n";

    @Test public void commandUsesOnlyValidatedIpAndPortAndQuotesBootstrap() {
        assertEquals("sh -c 'echo '\\''hello'\\''' aork 192.168.10.8 6688 mobile",
                TARGET.command("echo 'hello'"));
        assertEquals("https://" + IP + ":1024", new SshDeployment.Target(IP, "22", "alice", "", "1024").origin());
        for (String invalid : new String[]{"", "example.test", "0.0.0.0", "127.0.0.2", "224.1.1.1",
                "10.0.0.00", "1.2.3.456", "1.2.3.4;echo", "1.2.3.4\nexit", "1.2.3.4:443"})
            assertThrows(invalid, IllegalArgumentException.class,
                    () -> new SshDeployment.Target("aork.test", "22", "user", invalid, "6688"));
        for (String invalid : new String[]{"", "22", "80", "1023", "65536", "999999999", "+1234", "6688;id"})
            assertThrows(invalid, IllegalArgumentException.class,
                    () -> new SshDeployment.Target(IP, "22", "user", "", invalid));
        assertThrows(IllegalArgumentException.class, () -> new SshDeployment.Target(IP, "0", "user", "", "6688"));
        assertThrows(IllegalArgumentException.class, () -> new SshDeployment.Target(IP, "22", "root", "", "6688"));
        assertThrows(IllegalArgumentException.class, () -> new SshDeployment.Target("ssh://host", "22", "u", IP, "6688"));
    }

    @Test public void requiresExplicitApprovalOfExactFingerprintAndRejectsChangedKey() {
        byte[] key = {'a', 'b', 'c'};
        AtomicInteger prompts = new AtomicInteger();
        SshDeployment.Verification trust = new SshDeployment.Verification(fingerprint -> {
            assertEquals("SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0", fingerprint);
            prompts.incrementAndGet();
            return true;
        });
        assertEquals(HostKeyRepository.OK, trust.check(IP, key));
        assertEquals(HostKeyRepository.OK, trust.check(IP, key));
        assertEquals(HostKeyRepository.CHANGED, trust.check(IP, new byte[]{1, 2, 3}));
        assertEquals(1, prompts.get());
        assertNotEquals(HostKeyRepository.OK, new SshDeployment.Verification(pin -> false).check(IP, key));
    }

    @Test public void resultBoundToSelectedEndpointAndNeverEchoesServerTextOrCookie() throws Exception {
        List<String> stages = new ArrayList<>();
        SshDeployment.Result result = SshDeployment.read(new Buffer().writeUtf8(
                "banner\nAORK_STAGE check\nAORK_STAGE " + SESSION + "\n" + READY), TARGET, stages::add);
        assertEquals(2, stages.size());
        assertFalse(stages.toString().contains(SESSION));
        assertEquals("https://" + IP + ":6688|" + PIN, result.host.key());
        assertTrue(result.host.acceptsPairingCookie(result.cookie));
        assertEquals(SESSION, result.cookie.value());
        assertFalse(Host.parse("https://" + IP + ":6689", PIN).acceptsPairingCookie(result.cookie));
    }

    @Test public void requiresOneWellFormedResultAndRejectsErrorEvenAfterReady() {
        for (String output : new String[]{"", "AORK_STAGE start\n", READY.repeat(2),
                READY.replace(PIN, "bad"), READY.replace(SESSION, "value; Domain=.test"),
                READY + "AORK_ERROR " + SESSION + "\n", "AORK_ERROR tools\n", "banner\n".repeat(140)}) {
            SshDeployment.Failure error = assertThrows(SshDeployment.Failure.class,
                    () -> SshDeployment.read(new Buffer().writeUtf8(output), TARGET, s -> {}));
            assertFalse(error.getMessage().contains(SESSION));
        }
        assertThrows(IOException.class, () ->
                SshDeployment.read(new Buffer().writeUtf8("X".repeat(5000) + "\n"), TARGET, s -> {}));
    }

    @Test public void checkAndUpdateRequireSavedOriginAndPinAndCheckedVersion() throws Exception {
        String original = TARGET.command("echo 'check'");
        assertEquals(original + " check " + PIN, TARGET.checkCommand("echo 'check'", SAVED));
        for (String remote : new String[]{REMOTE, "legacy"}) {
            SshDeployment.Versions checked = SshDeployment.readVersions(
                    new Buffer().writeUtf8(AVAILABLE.replace(REMOTE, remote)), s -> {});
            assertTrue(checked.available());
            assertEquals(remote, checked.remote);
            assertEquals(LOCAL, checked.local);
            assertEquals(original + " update " + remote + " " + PIN, TARGET.updateCommand("echo 'check'", SAVED, checked));
            for (Host other : new Host[]{Host.parse(TARGET.origin(), null), Host.parse("https://" + IP + ":6689", PIN)}) {
                assertThrows(SshDeployment.Failure.class, () -> TARGET.checkCommand("script", other));
                assertThrows(SshDeployment.Failure.class, () -> TARGET.updateCommand("script", other, checked));
            }
        }
    }

    @Test public void matchingOrNewerInstallationCannotBeUpdated() throws Exception {
        for (String state : new String[]{"same", "newer"}) {
            String remote = state.equals("same") ? LOCAL : REMOTE;
            SshDeployment.Versions versions = SshDeployment.readVersions(new Buffer()
                    .writeUtf8("AORK_VERSION " + remote + " " + LOCAL + " " + state + "\n"), s -> {});
            assertFalse(versions.available());
            assertEquals(state, versions.state);
            assertThrows(SshDeployment.Failure.class, () -> TARGET.updateCommand("script", SAVED, versions));
        }
    }

    @Test public void rejectsMalformedVersionsContradictoryOrDuplicateRepliesAndShellInput() {
        for (String output : new String[]{AVAILABLE + AVAILABLE, AVAILABLE + READY, AVAILABLE + UPDATED, READY, UPDATED,
                AVAILABLE.replace(LOCAL, "legacy"), AVAILABLE.replace(REMOTE, LOCAL), AVAILABLE.replace("available", "same"),
                AVAILABLE.replace("available", "unknown"), AVAILABLE.replace(REMOTE, "legacy").replace("available", "newer"),
                AVAILABLE.replace(REMOTE, REMOTE + ";id"), AVAILABLE.replace(REMOTE, "$(id)"),
                AVAILABLE.replace(REMOTE, "legacy\n"), AVAILABLE.replace(REMOTE, "0.1.0+ABCDEF123456"),
                AVAILABLE.replace(REMOTE, "0.1.0+123"), AVAILABLE.replace(REMOTE, SESSION), AVAILABLE + "AORK_ERROR stale\n"}) {
            SshDeployment.Failure error = assertThrows(SshDeployment.Failure.class,
                    () -> SshDeployment.readVersions(new Buffer().writeUtf8(output), s -> {}));
            assertFalse(error.getMessage().contains(SESSION));
        }
    }

    @Test public void updateMustConfirmExistingCertificateWithoutIssuingAnotherSession() throws Exception {
        List<String> stages = new ArrayList<>();
        Buffer output = new Buffer();
        for (String stage : new String[]{"inspect", "backup", "stop", "switch", "verify", "rollback"})
            output.writeUtf8("AORK_STAGE " + stage + "\n");
        assertSame(SAVED, SshDeployment.readUpdate(output.writeUtf8(UPDATED), SAVED, stages::add).host);
        assertEquals(6, stages.size());
        assertFalse(stages.contains("正在部署…"));
        for (String reply : new String[]{READY, UPDATED + READY, UPDATED + UPDATED, AVAILABLE,
                UPDATED.replace(PIN, "B".repeat(42) + "I"), UPDATED.replace(PIN, PIN + " " + SESSION)}) {
            assertThrows(SshDeployment.Failure.class,
                    () -> SshDeployment.readUpdate(new Buffer().writeUtf8(reply), SAVED, s -> {}));
        }
    }

    @Test public void updateErrorsTakePrecedenceAndGiveActionableRecoveryAdvice() {
        for (String[] pair : new String[][]{{"missing", "未找到"}, {"stale", "重新检查"}, {"newer", "较新"},
                {"active", "终端"}, {"unsafe", "手动停止"}, {"backup", "备份失败"}, {"certificate", "证书"},
                {"rollback", "已恢复原版本"}, {"recovery", "无法确认"}}) {
            SshDeployment.Failure failure = assertThrows(SshDeployment.Failure.class,
                    () -> SshDeployment.readUpdate(new Buffer().writeUtf8(UPDATED + "AORK_ERROR " + pair[0] + "\n"), SAVED, s -> {}));
            assertTrue(failure.getMessage(), failure.getMessage().contains(pair[1]));
        }
    }
}
