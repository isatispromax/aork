package dev.aork.mobile;

import com.jcraft.jsch.ChannelExec;
import com.jcraft.jsch.HostKey;
import com.jcraft.jsch.HostKeyRepository;
import com.jcraft.jsch.JSch;
import com.jcraft.jsch.JSchException;
import com.jcraft.jsch.Session;
import com.jcraft.jsch.UserInfo;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Base64;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Predicate;

import okhttp3.Cookie;
import okio.BufferedSource;
import okio.Okio;

/** One authenticated SSH session. No SSH input is exposed to the workbench page. */
final class SshDeployment {
    private volatile Session connection;
    private volatile boolean cancelled;

    static final class Target {
        final String host, user, ip;
        final int sshPort, port;

        Target(String host, String sshPort, String user, String ip, String port) {
            this.host = host.trim();
            this.user = user.trim();
            this.ip = ip.trim().isEmpty() ? this.host : ip.trim();
            if (this.host.length() > 253 || !this.host.matches("[A-Za-z0-9][A-Za-z0-9.-]*")
                    || this.host.contains("..") || this.host.endsWith("."))
                throw new IllegalArgumentException("请输入 SSH 服务器的 IPv4 地址或域名");
            if (!this.user.matches("[A-Za-z_][A-Za-z0-9_.-]{0,63}") || this.user.equals("root"))
                throw new IllegalArgumentException("请使用非 root 的 Linux 用户名");
            this.sshPort = port(sshPort, 1, "SSH");
            this.port = port(port, 1024, "工作台");
            if (this.port == this.sshPort) throw new IllegalArgumentException("工作台端口不能与 SSH 端口相同");
            if (!validIp(this.ip)) throw new IllegalArgumentException("请填写服务器上手机可达的 IPv4 地址");
        }

        private static int port(String value, int min, String label) {
            int number = value.matches("[0-9]{1,5}") ? Integer.parseInt(value) : 0;
            if (number < min || number > 65535)
                throw new IllegalArgumentException(label + " 端口范围为 " + min + "–65535");
            return number;
        }

        private static boolean validIp(String address) {
            String[] parts = address.split("\\.", -1);
            if (parts.length != 4) return false;
            for (String part : parts)
                if (!part.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(part) > 255) return false;
            int first = Integer.parseInt(parts[0]);
            return first > 0 && first != 127 && first < 224;
        }

        String origin() { return "https://" + ip + ":" + port; }

        String command(String script) {
            return "sh -c '" + script.replace("'", "'\\''") + "' aork " + ip + " " + port + " mobile";
        }

        private String savedPin(Host saved) throws Failure {
            if (saved.pin == null || !origin().equals(saved.origin))
                throw new Failure("检查更新时，工作台地址和端口须与原记录一致");
            return saved.pin;
        }

        String checkCommand(String script, Host saved) throws Failure {
            return command(script) + " check " + savedPin(saved);
        }

        String updateCommand(String script, Host saved, Versions checked) throws Failure {
            if (!checked.available()) throw new Failure("没有可用更新");
            return command(script) + " update " + checked.remote + " " + savedPin(saved);
        }
    }

    static final class Failure extends Exception {
        Failure(String message) { super(message); }
    }

    interface Reply {}

    static final class Versions implements Reply {
        private static final String VERSION = "[0-9]{1,9}(?:\\.[0-9]{1,9}){2}\\+[0-9a-f]{12}";
        final String remote, local, state;

        private Versions(String remote, String local, String state) throws Failure {
            if (!(remote.equals("legacy") || remote.matches(VERSION)) || !local.matches(VERSION)
                    || !(state.equals("available") || state.equals("same") || state.equals("newer"))
                    || remote.equals(local) != state.equals("same")
                    || remote.equals("legacy") && !state.equals("available"))
                throw new Failure("工作台返回的版本信息无效");
            this.remote = remote;
            this.local = local;
            this.state = state;
        }

        boolean available() { return state.equals("available"); }
    }

    static final class Updated implements Reply {
        final Host host;

        Updated(Host saved, String pin) throws Failure {
            if (!pin.equals(saved.pin)) throw new Failure("更新后的工作台证书与原记录不符，请检查服务器");
            host = saved;
        }
    }

    static final class Result implements Reply {
        final Host host;
        final Cookie cookie;

        Result(Target target, String pin, String value) throws Failure {
            try {
                host = Host.parse(target.origin(), pin);
                if (pin == null || !value.matches("v1\\.[A-Za-z0-9_-]{1,1999}\\.[A-Za-z0-9_-]{43}"))
                    throw new IllegalArgumentException();
                cookie = new Cookie.Builder().name(host.cookieName()).value(value)
                        .hostOnlyDomain(target.ip).path("/").secure().httpOnly()
                        .expiresAt(System.currentTimeMillis() + TimeUnit.DAYS.toMillis(30)).build();
            } catch (IllegalArgumentException ex) {
                throw new Failure("工作台返回的证书或设备授权无效");
            }
        }
    }

    /** JSch calls check during key exchange, before it sends password/public-key authentication.
     * Each attempt needs an explicit decision. Reject a key change during a rekey. */
    static final class Verification implements HostKeyRepository {
        private final Predicate<String> confirm;
        private String approved;
        Verification(Predicate<String> confirm) { this.confirm = confirm; }

        @Override public int check(String host, byte[] key) {
            try {
                byte[] digest = MessageDigest.getInstance("SHA-256").digest(key);
                String pin = "SHA256:" + Base64.getEncoder().withoutPadding().encodeToString(digest);
                if (approved == null && confirm.test(pin)) approved = pin;
                return pin.equals(approved) ? OK : CHANGED;
            } catch (NoSuchAlgorithmException e) { return CHANGED; }
        }
        @Override public void add(HostKey key, UserInfo info) {}
        @Override public void remove(String host, String type) {}
        @Override public void remove(String host, String type, byte[] key) {}
        @Override public String getKnownHostsRepositoryID() { return "Aork"; }
        @Override public HostKey[] getHostKey() { return new HostKey[0]; }
        @Override public HostKey[] getHostKey(String host, String type) { return new HostKey[0]; }
    }

    void cancel() {
        cancelled = true;
        Session current = connection;
        if (current != null) new Thread(current::disconnect, "Aork-SSH-close").start();
    }

    Reply run(Target target, byte[] password, byte[] key, String script, InputStream archive,
              Predicate<String> confirm, Consumer<String> progress, Host checkHost,
              Predicate<Versions> approveUpdate) throws Failure {
        JSch ssh = new JSch();
        try {
            String command = checkHost == null ? target.command(script) : target.checkCommand(script, checkHost);
            if (key != null) {
                try { ssh.addIdentity("Aork", key, null, password.length == 0 ? null : password); }
                catch (JSchException ex) { throw new Failure("无法读取 SSH 私钥，请检查密钥格式和口令"); }
            }
            Session session = ssh.getSession(target.user, target.host, target.sshPort);
            connection = session;
            session.setConfig("StrictHostKeyChecking", "yes");
            session.setHostKeyRepository(new Verification(pin -> !cancelled && confirm.test(pin) && !cancelled));
            session.setConfig("PreferredAuthentications", key == null ? "password" : "publickey");
            if (key == null) session.setPassword(password);
            session.setServerAliveInterval(15000);
            if (cancelled) throw new Failure("已取消");
            session.connect(20000);
            Arrays.fill(password, (byte) 0);
            if (key != null) Arrays.fill(key, (byte) 0);
            ssh.removeAllIdentity();
            if (checkHost == null)
                return execute(session, command, archive, out -> read(out, target, progress));

            // JSch sends EOF when this empty stream is exhausted. Keep the authenticated
            // session and the archive untouched until the user approves these versions.
            Versions checked = execute(session, command, new ByteArrayInputStream(new byte[0]),
                    out -> readVersions(out, progress));
            if (!checked.available()) return checked;
            if (cancelled || !approveUpdate.test(checked)) throw new Failure("未确认更新，请重新检查版本");
            return execute(session, target.updateCommand(script, checkHost, checked), archive,
                    out -> readUpdate(out, checkHost, progress));
        } catch (JSchException ex) {
            if (ex.getMessage() != null && ex.getMessage().contains("Auth fail"))
                throw new Failure("SSH 登录失败，请检查用户名、登录方式和凭据");
            throw new Failure("SSH 连接失败，请核对服务器、端口、网络和主机指纹");
        } catch (IOException | InterruptedException ex) {
            throw new Failure("SSH 连接中断，请检查网络及服务器运行状态");
        } finally {
            Arrays.fill(password, (byte) 0);
            if (key != null) Arrays.fill(key, (byte) 0);
            if (connection != null) connection.disconnect();
            connection = null;
            try { ssh.removeAllIdentity(); } catch (JSchException ignored) {}
        }
    }

    private interface Decoder<T> {
        T read(BufferedSource output) throws IOException, Failure;
    }

    private <T> T execute(Session session, String command, InputStream input, Decoder<T> decoder)
            throws JSchException, IOException, InterruptedException, Failure {
        if (cancelled) throw new Failure("已取消");
        ChannelExec channel = (ChannelExec) session.openChannel("exec");
        channel.setCommand(command);
        channel.setInputStream(input);
        try (BufferedSource output = Okio.buffer(Okio.source(channel.getInputStream()))) {
            channel.connect(20000);
            T result = decoder.read(output);
            // A server can close stdout before sending its final exit status.
            for (int i = 0; i < 100 && !channel.isClosed() && !cancelled; i++) Thread.sleep(25);
            if (cancelled || channel.getExitStatus() != 0) throw new Failure("操作未正常结束，请检查服务器状态");
            return result;
        } finally { channel.disconnect(); }
    }

    static Result read(BufferedSource output, Target target, Consumer<String> progress) throws IOException, Failure {
        String[] parts = readFields(output, "AORK_READY", 3, progress);
        return new Result(target, parts[1], parts[2]);
    }

    static Versions readVersions(BufferedSource output, Consumer<String> progress) throws IOException, Failure {
        String[] parts = readFields(output, "AORK_VERSION", 4, progress);
        return new Versions(parts[1], parts[2], parts[3]);
    }

    static Updated readUpdate(BufferedSource output, Host saved, Consumer<String> progress) throws IOException, Failure {
        String[] parts = readFields(output, "AORK_UPDATED", 2, progress);
        return new Updated(saved, parts[1]);
    }

    private static String[] readFields(BufferedSource output, String expected, int count,
                                       Consumer<String> progress) throws IOException, Failure {
        String[] result = null;
        int lines = 0;
        while (!output.exhausted()) {
            if (++lines > 128) throw new Failure("部署返回内容过长");
            String line = output.readUtf8LineStrict(4096);
            if (line.startsWith("AORK_STAGE ")) {
                progress.accept(switch (line.substring(11)) {
                    case "check" -> "正在检查服务器环境…";
                    case "inspect" -> "正在检查工作台版本…";
                    case "upload" -> "正在上传工作台…";
                    case "runtime" -> "正在安装 Node 运行时…";
                    case "native" -> "正在编译本机依赖，可能需要几分钟…";
                    case "start" -> "正在启动工作台…";
                    case "authorize" -> "正在为此手机授权…";
                    case "stop" -> "正在检查运行中的任务并安全停止工作台…";
                    case "backup" -> "正在备份原工作台…";
                    case "switch" -> "正在切换工作台版本…";
                    case "verify" -> "正在验证更新后的工作台…";
                    case "rollback" -> "更新失败，正在恢复原版本…";
                    default -> "正在部署…";
                });
            } else if (line.startsWith("AORK_ERROR ")) {
                throw new Failure(switch (line.substring(11)) {
                    case "platform" -> "需要 glibc Linux x64 或 arm64 服务器";
                    case "root" -> "请改用普通 Linux 账户";
                    case "address" -> "工作台 IPv4 地址必须属于这台服务器";
                    case "port" -> "工作台端口不可用，请更换端口";
                    case "conflict" -> "已有其他部署或配置冲突，请检查目标端口和目录";
                    case "tools" -> "请检查 Python 3、make、g++、OpenSSL、flock、tar、gzip 和 sha256sum";
                    case "archive" -> "部署包上传或解压失败，请检查网络和磁盘空间";
                    case "runtime" -> "运行时安装失败，请检查 curl 和服务器网络";
                    case "native" -> "依赖编译失败，请检查服务器空间和编译工具";
                    case "start" -> "工作台启动失败，请检查端口及服务器日志";
                    case "authorize" -> "设备授权失败，请检查是否有未处理的配对请求";
                    case "busy" -> "服务器正在部署，请稍后重试";
                    case "missing" -> "未找到已部署的工作台，请检查 SSH 账户、地址和端口";
                    case "certificate" -> "工作台证书与原记录不符，请检查 SSH 账户、地址和端口";
                    case "stale" -> "工作台版本已发生变化，请重新检查更新";
                    case "newer" -> "远程版本较新，请先更新手机应用";
                    case "active" -> "仍有任务或终端在运行，请等待任务完成并关闭终端后再更新";
                    case "unsafe" -> "旧版工作台无法安全自动停止。请确认任务已完成，手动停止工作台后重试";
                    case "backup" -> "备份失败，请检查服务器磁盘空间和目录权限";
                    case "rollback" -> "更新失败，已恢复原版本";
                    case "recovery" -> "更新失败，无法确认原版本是否已恢复，请检查服务器日志和备份";
                    default -> "部署失败，请检查服务器环境";
                });
            } else if (line.startsWith("AORK_")) {
                if (result != null) throw new Failure("收到重复的工作台结果");
                result = line.split(" ", -1);
                if (result.length != count || !result[0].equals(expected)) throw new Failure("工作台返回的结果无效");
            }
        }
        if (result == null) throw new Failure("未收到工作台结果，请检查服务器状态");
        return result;
    }
}
