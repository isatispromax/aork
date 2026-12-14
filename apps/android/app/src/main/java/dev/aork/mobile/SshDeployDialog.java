package dev.aork.mobile;

import android.app.AlertDialog;
import android.net.Uri;
import android.text.InputFilter;
import android.text.InputType;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import okhttp3.HttpUrl;
import okio.BufferedSource;
import okio.Okio;

/** Native-only configuration. SSH and workbench credentials never enter a WebView. */
final class SshDeployDialog {
    private static final int TEXT = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
    private static final int SECRET = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD;
    private final MainActivity owner;
    private final ShellUi ui;
    private final Host existing;
    private final boolean checkOnly;
    private final AlertDialog dialog;
    private final ScrollView scroll;
    private final LinearLayout fields;
    private final EditText server, login, sshPort, ip, port, password, key;
    private final CheckBox useKey;
    private final Button chooseKey;
    private Uri selectedFile;
    private final TextView message;
    private final ProgressBar busy;
    private Button submit, check;
    private SshDeployment job;
    private CompletableFuture<Boolean> confirmation;
    private final Runnable timeout = () -> {
        cancel();
        error("SSH 操作超时，请检查服务器状态后重试");
    };

    SshDeployDialog(MainActivity owner, ShellUi ui, Host existing) {
        this.owner = owner;
        this.ui = ui;
        this.existing = existing;
        WorkbenchTab current = existing == null ? null : owner.tabs.get(existing);
        checkOnly = current != null && !current.failed;
        scroll = new ScrollView(owner);
        LinearLayout content = ui.layout(LinearLayout.VERTICAL);
        content.setPadding(ui.dp(22), ui.dp(8), ui.dp(22), ui.dp(4));
        scroll.addView(content, -1, -2);
        message = ui.text("", 14, ShellUi.TEAL, false);
        message.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        message.setVisibility(View.GONE);
        content.addView(message);
        busy = new ProgressBar(owner, null, android.R.attr.progressBarStyleHorizontal);
        busy.setIndeterminate(true);
        busy.setVisibility(View.GONE);
        content.addView(busy, ui.spaced(14));
        fields = ui.layout(LinearLayout.VERTICAL);
        content.addView(fields);
        fields.addView(ui.text("使用普通账户连接 Linux 服务器。密码和私钥仅本次使用。", 13, ShellUi.MUTED, false));
        HttpUrl saved = existing == null ? null : HttpUrl.get(existing.origin);
        LinearLayout ssh = pair();
        server = input(ssh, "SSH 服务器", "IP 或域名", TEXT, 253);
        sshPort = input(ssh, "SSH 端口", "", InputType.TYPE_CLASS_NUMBER, 5);
        server.setText(saved == null ? "" : saved.host());
        sshPort.setText("22");
        login = input(fields, "用户名", "非 root 用户", TEXT, 64);
        useKey = new CheckBox(owner);
        useKey.setText("使用 SSH 私钥");
        fields.addView(useKey);
        key = input(fields, "私钥", "粘贴完整的私钥文本", SECRET | InputType.TYPE_TEXT_FLAG_MULTI_LINE, 32768);
        key.setMaxLines(3);
        LinearLayout keyGroup = (LinearLayout) key.getParent();
        chooseKey = ui.action("选择本机私钥文件", false, v -> {
            if (selectedFile == null) owner.chooseSshKey();
            else selectedKey(null);
        });
        keyGroup.addView(chooseKey, -1, -2);
        keyGroup.setVisibility(View.GONE);
        password = input(fields, "密码", "SSH 登录密码", SECRET, 1024);
        useKey.setOnCheckedChangeListener((button, checked) -> {
            keyGroup.setVisibility(checked ? View.VISIBLE : View.GONE);
            TextView label = (TextView) ((LinearLayout) password.getParent()).getChildAt(0);
            label.setText(checked ? "私钥口令" : "密码");
            password.setHint(checked ? "未加密可留空" : "SSH 登录密码");
            clearSecrets();
        });
        LinearLayout https = pair();
        ip = input(https, "工作台 IPv4", "默认同 SSH 地址", TEXT, 15);
        port = input(https, "HTTPS 端口", "", InputType.TYPE_CLASS_NUMBER, 5);
        if (saved != null) ip.setText(saved.host());
        port.setText(saved == null ? "6688" : Integer.toString(saved.port()));
        ip.setEnabled(!checkOnly);
        port.setEnabled(!checkOnly);
        fields.addView(ui.text(saved == null ? "请选择这台服务器上手机可达的 IPv4 地址。使用域名连接 SSH 时需要另填 IP。"
                : "检查更新时请使用原部署账户。检查只读取版本，更新前会再次确认。", 13, ShellUi.MUTED, false));
        AlertDialog.Builder builder = new AlertDialog.Builder(owner)
                .setTitle(existing == null ? "通过 SSH 部署工作台" : "工作台 SSH 配置")
                .setView(scroll).setNegativeButton("取消", null).setPositiveButton(checkOnly ? "检查更新" : "连接 SSH", null);
        if (existing != null && !checkOnly) builder.setNeutralButton("检查更新", null);
        dialog = builder.create();
        dialog.setCanceledOnTouchOutside(false);
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
    }

    private LinearLayout pair() {
        LinearLayout row = ui.layout(LinearLayout.HORIZONTAL);
        fields.addView(row, -1, -2);
        return row;
    }

    private EditText input(LinearLayout parent, String title, String hint, int type, int max) {
        LinearLayout group = ui.layout(LinearLayout.VERTICAL);
        if (parent == fields) parent.addView(group, ui.spaced(8));
        else {
            LinearLayout.LayoutParams bounds = new LinearLayout.LayoutParams(0, -2, parent.getChildCount() == 0 ? 2 : 1);
            bounds.topMargin = ui.dp(10);
            parent.addView(group, bounds);
        }
        TextView label = ui.text(title, 12, ShellUi.MUTED, true);
        group.addView(label);
        EditText input = new EditText(owner);
        input.setId(View.generateViewId());
        label.setLabelFor(input.getId());
        input.setTextSize(15);
        input.setSingleLine((type & InputType.TYPE_TEXT_FLAG_MULTI_LINE) == 0);
        input.setInputType(type);
        input.setHint(hint);
        input.setSaveEnabled(false);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        input.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(max)});
        group.addView(input, -1, -2);
        return input;
    }

    void show(Runnable closed) {
        dialog.setOnDismissListener(d -> {
            cancel();
            clearSecrets();
            closed.run();
        });
        dialog.show();
        submit = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (existing != null && !checkOnly) {
            check = dialog.getButton(AlertDialog.BUTTON_NEUTRAL);
            check.setOnClickListener(v -> connect(existing));
        }
        showActions();
    }

    private void showActions() {
        dialog.setCancelable(true);
        dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setVisibility(View.VISIBLE);
        if (check != null) check.setVisibility(View.VISIBLE);
        submit.setText(checkOnly ? "检查更新" : "连接 SSH");
        submit.setOnClickListener(v -> connect(checkOnly ? existing : null));
        submit.setVisibility(View.VISIBLE);
    }

    private void connect(Host checkHost) {
        if (job != null) return;
        SshDeployment.Target target;
        try {
            target = new SshDeployment.Target(server.getText().toString(), sshPort.getText().toString(),
                    login.getText().toString(), ip.getText().toString(), port.getText().toString());
        } catch (IllegalArgumentException ex) { error(ex.getMessage()); return; }
        if (checkHost != null && !target.origin().equals(checkHost.origin)) {
            error("检查更新时请保留原工作台地址和端口 " + checkHost.title());
            return;
        }
        if (useKey.isChecked() ? selectedFile == null && key.length() == 0 : password.length() == 0) {
            error(useKey.isChecked() ? "请选择或粘贴 SSH 私钥" : "请输入 SSH 登录密码");
            return;
        }
        for (WorkbenchTab tab : owner.tabs.all()) {
            if (tab.host.origin.equals(target.origin()) && !tab.failed
                    && (checkHost == null || !tab.host.key().equals(checkHost.key()))) {
                error("此工作台已打开。请先保存草稿并关闭对应页面。");
                return;
            }
        }
        owner.getSystemService(InputMethodManager.class).hideSoftInputFromWindow(server.getWindowToken(), 0);
        byte[] secret = password.getText().toString().getBytes(StandardCharsets.UTF_8);
        Uri file = selectedFile;
        byte[] identity = useKey.isChecked() && file == null
                ? (key.getText().toString().trim() + "\n").getBytes(StandardCharsets.UTF_8) : null;
        clearSecrets();
        fields.setVisibility(View.GONE);
        progress("正在连接 " + target.host + "…");
        SshDeployment attempt = new SshDeployment();
        job = attempt;
        scroll.postDelayed(timeout, TimeUnit.MINUTES.toMillis(15));
        new Thread(() -> deploy(attempt, target, secret, identity, file, checkHost), "Aork-SSH-deploy").start();
    }

    void selectedKey(Uri uri) {
        if (uri != null && (job != null || !useKey.isChecked() || !"content".equals(uri.getScheme()))) return;
        selectedFile = uri;
        key.setText("");
        key.setEnabled(uri == null);
        key.setHint(uri == null ? "粘贴完整的私钥文本" : "已选择本机文件");
        chooseKey.setText(uri == null ? "选择本机私钥文件" : "移除所选文件");
    }

    private byte[] readKey(Uri file) throws SshDeployment.Failure {
        try (InputStream input = owner.getContentResolver().openInputStream(file)) {
            if (input == null) throw new IOException();
            BufferedSource source = Okio.buffer(Okio.source(input));
            if (source.exhausted() || source.request(32769))
                throw new SshDeployment.Failure("请选择非空且不超过 32 KiB 的私钥文件");
            return source.readByteArray();
        } catch (IOException | SecurityException ex) {
            throw new SshDeployment.Failure("无法读取所选私钥，请重新选择文件");
        }
    }

    private void deploy(SshDeployment attempt, SshDeployment.Target target, byte[] secret, byte[] identity,
                        Uri file, Host checkHost) {
        try (InputStream archive = owner.getAssets().open("aork-ssh.tar.gz");
             BufferedSource script = Okio.buffer(Okio.source(owner.getAssets().open("bootstrap.sh")))) {
            if (file != null) identity = readKey(file);
            SshDeployment.Reply result = attempt.run(target, secret, identity, script.readUtf8(), archive,
                    pin -> confirmHost(attempt, target, pin, checkHost != null),
                    text -> post(attempt, () -> progress(text)), checkHost,
                    versions -> confirmUpdate(attempt, versions));
            post(attempt, () -> complete(result));
        } catch (SshDeployment.Failure ex) {
            post(attempt, () -> error(ex.getMessage()));
        } catch (IOException | RuntimeException | LinkageError ex) {
            post(attempt, () -> error("无法执行 SSH 操作，请检查安装包和登录方式"));
        } finally {
            Arrays.fill(secret, (byte) 0);
            if (identity != null) Arrays.fill(identity, (byte) 0);
        }
    }

    private boolean confirmHost(SshDeployment attempt, SshDeployment.Target target, String pin, boolean checking) {
        String identity = "请通过可信渠道核对 SSH 主机指纹\n" + target.user + "@" + target.host + ":" + target.sshPort
                + "\n\n" + pin + "\n\n";
        if (checking) return confirm(attempt, identity + "确认后将检查工作台版本\n" + target.origin(),
                "确认并检查", "正在登录并检查版本…", false);
        return confirm(attempt, identity + "确认后将在 ~/.local/share/aork/" + target.port
                + " 安装或启动工作台，并授权此手机访问\n" + target.origin()
                + "\n\n取消连接不会卸载已部署的工作台。", "确认并部署", "正在登录并上传工作台…", false);
    }

    private String versionsText(SshDeployment.Versions versions) {
        String remote = versions.remote.equals("legacy") ? "旧版（无版本记录）" : versions.remote;
        return existing.title() + "\n\n远程版本  " + remote + "\n应用内置版本  " + versions.local + "\n\n";
    }

    private boolean confirmUpdate(SshDeployment attempt, SshDeployment.Versions versions) {
        return confirm(attempt, versionsText(versions)
                + "更新将短暂重启工作台并刷新页面。请先保存草稿，等待任务结束并关闭终端。更新期间请保持此窗口打开。",
                "更新工作台", "正在上传更新…", true);
    }

    private boolean confirm(SshDeployment attempt, String text, String action, String next, boolean updating) {
        CompletableFuture<Boolean> answer = new CompletableFuture<>();
        post(attempt, () -> {
            confirmation = answer;
            busy.setVisibility(View.GONE);
            message.setText(text);
            submit.setText(action);
            submit.setOnClickListener(v -> {
                if (confirmation != answer) return;
                confirmation = null;
                if (updating) {
                    dialog.setCancelable(false);
                    dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setVisibility(View.GONE);
                }
                progress(next);
                answer.complete(true);
            });
            submit.setVisibility(View.VISIBLE);
        });
        try { return answer.get(90, TimeUnit.SECONDS); }
        catch (Exception ex) { return false; }
    }

    private void post(SshDeployment attempt, Runnable action) {
        owner.runOnUiThread(() -> {
            if (job == attempt && dialog.isShowing() && !owner.isDestroyed() && !owner.isFinishing()) action.run();
        });
    }

    private void progress(String text) {
        message.setText(text);
        message.setTextColor(ShellUi.TEAL);
        message.setVisibility(View.VISIBLE);
        busy.setVisibility(View.VISIBLE);
        submit.setVisibility(View.GONE);
        if (check != null) check.setVisibility(View.GONE);
        scroll.scrollTo(0, 0);
    }

    private void error(String text) {
        scroll.removeCallbacks(timeout);
        job = null;
        confirmation = null;
        message.setTextColor(0xffa32626);
        message.setText(text);
        message.setVisibility(View.VISIBLE);
        fields.setVisibility(View.VISIBLE);
        busy.setVisibility(View.GONE);
        showActions();
        scroll.scrollTo(0, 0);
    }

    private void complete(SshDeployment.Reply result) {
        scroll.removeCallbacks(timeout);
        job = null;
        if (result instanceof SshDeployment.Versions versions) {
            busy.setVisibility(View.GONE);
            message.setText(versionsText(versions) + (versions.state.equals("same")
                    ? "工作台已是最新版本" : "远程版本高于应用内置版本，请先更新手机应用。"));
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setText("关闭");
            return;
        }
        Host host;
        if (result instanceof SshDeployment.Updated update) {
            host = update.host;
            owner.toast("工作台已更新，正在重新连接 " + host.title());
        } else {
            SshDeployment.Result deployed = (SshDeployment.Result) result;
            host = deployed.host;
            LanSession.get(owner, host.origin, host.pin).savePairingCookie(deployed.cookie);
            owner.toast("工作台已就绪，正在连接 " + host.title());
        }
        dismiss();
        WorkbenchTab current = owner.tabs.get(host);
        if (current != null && (current.failed || result instanceof SshDeployment.Updated)) owner.retry(current, "");
        else owner.open(host);
    }

    private void clearSecrets() {
        password.setText("");
        selectedKey(null);
    }

    private void cancel() {
        scroll.removeCallbacks(timeout);
        if (job != null) job.cancel();
        if (confirmation != null) confirmation.complete(false);
        confirmation = null;
        job = null;
    }

    void dismiss() {
        cancel();
        dialog.dismiss();
    }
}
