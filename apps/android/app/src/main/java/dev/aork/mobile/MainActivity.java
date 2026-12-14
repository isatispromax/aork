package dev.aork.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;

public final class MainActivity extends Activity {
    private static final int SCAN = 10, NOTIFY = 11, SSH_KEY = 12;
    final HostTabs<WorkbenchTab> tabs = new HostTabs<>();
    private ShellUi ui;
    private SshDeployDialog deployDialog;
    private LinearLayout shell;
    private FrameLayout pages;
    private ScrollView panel;
    private View bar;
    private boolean started, resumed, keyboard, fullScreen;
    private WorkbenchTab notificationTarget;
    private WebFiles cameraTarget, pickerTarget;
    private int pickerCode, requestId = 100;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        ui = new ShellUi(this);
        shell = ui.layout(LinearLayout.VERTICAL);
        shell.setBackgroundColor(ShellUi.PAPER);
        pages = new FrameLayout(this);
        shell.addView(pages, new LinearLayout.LayoutParams(-1, 0, 1));
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            shell.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                keyboard = insets.isVisible(WindowInsets.Type.ime());
                barVisibility();
                return WindowInsets.CONSUMED;
            });
        } else {
            // Android 10 uses adjustResize and does not expose Type.ime().
            Rect frame = new Rect();
            shell.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
                shell.getWindowVisibleDisplayFrame(frame);
                keyboard = shell.getRootView().getHeight() - frame.bottom > ui.dp(120);
                barVisibility();
            });
        }
        setContentView(shell);
        CookieManager.getInstance().setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= 33)
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::back);
        if (saved != null) {
            requestId = saved.getInt("requestId", requestId);
            ArrayList<String> keys = saved.getStringArrayList("opened");
            if (keys != null) for (String key : keys) {
                Host host = Host.find(this, key);
                if (host != null) select(host, "");
            }
            Host last = Host.find(this, saved.getString("host"));
            if (last == null) tabs.home(); else select(last, "");
            tabs.showOptions(saved.getBoolean("options"));
        }
        if (!notice(getIntent())) render();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        ArrayList<String> opened = new ArrayList<>();
        for (WorkbenchTab tab : tabs.all()) {
            if (tab.authenticated) opened.add(tab.host.key());
        }
        out.putStringArrayList("opened", opened);
        if (tabs.last() != null && tabs.last().authenticated) out.putString("host", tabs.last().host.key());
        out.putBoolean("options", tabs.options());
        out.putInt("requestId", requestId);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        notice(intent);
    }

    private boolean notice(Intent intent) {
        if (!NoticeService.SHOW.equals(intent.getAction())) return false;
        Host destination = Host.find(this, intent.getStringExtra("host"));
        String fragment = intent.getStringExtra("fragment");
        if (destination == null || fragment == null || !TaskAlert.validFragment(fragment)) return false;
        intent.removeExtra("fragment");
        WorkbenchTab existing = tabs.get(destination);
        if (existing != null && existing.failed) retry(existing, fragment);
        else {
            select(destination, fragment);
            if (existing != null) existing.reveal(fragment);
            render();
        }
        return true;
    }

    void toast(String message) { Toast.makeText(this, message, Toast.LENGTH_LONG).show(); }

    private WorkbenchTab create(Host host, String fragment) {
        WorkbenchTab tab = new WorkbenchTab(this, ui, host);
        pages.addView(tab.root, -1, -1);
        tab.start(fragment);
        return tab;
    }

    private void select(Host host, String fragment) {
        fullScreen = false;
        tabs.select(host, () -> create(host, fragment));
    }

    void open(Host host) {
        select(host, "");
        render();
    }

    void home() {
        fullScreen = false;
        tabs.home();
        render();
    }

    void options() {
        fullScreen = false;
        tabs.showOptions(!tabs.options());
        render();
    }

    void expand(WorkbenchTab tab) {
        if (tabs.get(tab.host) != tab || tab.failed) return;
        select(tab.host, "");
        fullScreen = true;
        render();
        toast("按系统返回键恢复底栏");
    }

    private void barVisibility() {
        if (bar != null) bar.setVisibility(fullScreen || keyboard ? View.GONE : View.VISIBLE);
    }

    private void render() {
        WorkbenchTab visible = tabs.visible();
        for (WorkbenchTab tab : tabs.all()) {
            if (tab != visible && tab.root.hasFocus()) {
                getSystemService(InputMethodManager.class).hideSoftInputFromWindow(tab.root.getWindowToken(), 0);
                tab.root.clearFocus();
            }
            tab.root.setVisibility(tab == visible ? View.VISIBLE : View.INVISIBLE);
            tab.setResumed(resumed && tab == visible);
        }
        if (panel != null) pages.removeView(panel);
        panel = visible == null ? (tabs.options() ? ui.options() : ui.home()) : null;
        if (panel != null) pages.addView(panel, -1, -1);
        if (bar != null) shell.removeView(bar);
        bar = ui.navigation();
        shell.addView(bar, -1, -2);
        barVisibility();
    }

    void tabUpdated(WorkbenchTab tab) {
        if (tabs.get(tab.host) != tab) return;
        if (tabs.visible() == tab && tab.failed) {
            fullScreen = false;
            barVisibility();
        }
        if (panel != null) refreshPanel();
    }

    private void refreshPanel() {
        if (isDestroyed() || isFinishing()) return;
        int offset = panel == null ? 0 : panel.getScrollY();
        render();
        ScrollView updated = panel;
        if (updated != null && offset > 0) updated.post(() -> updated.scrollTo(0, offset));
    }

    boolean isForeground(WebView view) {
        WorkbenchTab current = tabs.visible();
        return started && current != null && current.owns(view) && !isFinishing() && !isDestroyed();
    }

    void scan() {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
            startActivityForResult(new Intent(this, ScanActivity.class), SCAN);
        else requestPermissions(new String[]{Manifest.permission.CAMERA}, SCAN);
    }

    void deploy(Host existing) {
        if (deployDialog != null) return;
        deployDialog = new SshDeployDialog(this, ui, existing);
        deployDialog.show(() -> deployDialog = null);
    }

    void chooseSshKey() {
        Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*").putExtra(Intent.EXTRA_LOCAL_ONLY, true);
        try { startActivityForResult(pick, SSH_KEY); }
        catch (ActivityNotFoundException | SecurityException ex) { toast("没有可用的文件选择器"); }
    }

    void paste() {
        EditText input = new EditText(this);
        input.setHint("https://…/#pair=…");
        input.setTextSize(15);
        input.setSingleLine(true);
        input.setSaveEnabled(false);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        LinearLayout field = ui.layout(LinearLayout.VERTICAL);
        field.setPadding(ui.dp(22), ui.dp(12), ui.dp(22), 0);
        field.addView(input, -1, -2);
        // Some devices switch to a private keyboard for password fields. Keep
        // the invitation masked and let the user paste without opening the IME.
        TextView error = ui.text("", 14, 0xffa32626, false);
        error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        error.setVisibility(View.GONE);
        field.addView(error, -1, -2);
        AlertDialog form = new AlertDialog.Builder(this).setTitle("粘贴配对链接")
                .setMessage("请仅使用自己电脑上生成的邀请。")
                .setView(field)
                .setNeutralButton("粘贴", null)
                .setNegativeButton("取消", null)
                .setPositiveButton("继续", null).create();
        form.setCanceledOnTouchOutside(false);
        form.show();
        form.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v -> {
            // Read only explicitly pasted text. Never resolve a clipboard URI
            // through a content provider or keep a copy of the invitation.
            ClipboardManager clipboard = getSystemService(ClipboardManager.class);
            ClipData clip = clipboard == null ? null : clipboard.getPrimaryClip();
            CharSequence text = clip == null || clip.getItemCount() == 0 ? null : clip.getItemAt(0).getText();
            if (text != null && text.length() <= 1024 && accept(text.toString())) form.dismiss();
            else {
                error.setText("剪贴板里没有完整的 Aork 配对链接");
                error.setVisibility(View.VISIBLE);
            }
        });
        form.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            if (accept(input.getText().toString())) form.dismiss();
            else {
                error.setText("请粘贴完整的 Aork 配对链接");
                error.setVisibility(View.VISIBLE);
            }
        });
    }

    private boolean accept(String link) {
        try {
            Host.Invitation invite = Host.invite(link);
            WorkbenchTab current = tabs.get(invite.host);
            String warning = current == null || current.failed ? "" :
                    "\n此工作台已打开。继续会关闭它的原页面，请先保存草稿。";
            new AlertDialog.Builder(this).setTitle("连接 " + invite.host.title() + "？")
                    .setMessage("请确认这是你信任的工作台。连接后，请在电脑上核对配对请求。" + warning)
                    .setNegativeButton("取消", null)
                    .setPositiveButton("连接", (d, i) -> {
                        if (current != null) retry(current, invite.fragment);
                        else { select(invite.host, invite.fragment); render(); }
                    }).show().setCanceledOnTouchOutside(false);
            return true;
        } catch (IllegalArgumentException ex) { return false; }
    }

    void retry(WorkbenchTab tab, String fragment) {
        if (tabs.get(tab.host) != tab) return;
        dispose(tab);
        fullScreen = false;
        tabs.replace(tab.host, create(tab.host, fragment));
        render();
    }

    private void dispose(WorkbenchTab tab) {
        if (notificationTarget == tab) notificationTarget = null;
        pages.removeView(tab.root);
        tab.close();
    }

    void confirmClose(WorkbenchTab tab, boolean reconnect) {
        String action = reconnect ? "重新连接" : "关闭工作台";
        new AlertDialog.Builder(this).setTitle(action + "？")
                .setMessage(tab.host.title() + "\n" + (tab.pairing && !tab.authenticated
                        ? "当前配对将中止，可能需要重新扫码。"
                        : "请先保存未发送的内容。连接记录会保留，电脑上的任务会继续。"))
                .setNegativeButton("取消", null)
                .setPositiveButton(action, (d, i) -> {
                    if (tabs.get(tab.host) != tab) return;
                    if (reconnect) retry(tab, "");
                    else { dispose(tabs.close(tab.host)); render(); }
                }).show();
    }

    void forget(Host host) {
        new AlertDialog.Builder(this).setTitle("从手机移除此工作台？")
                .setMessage(host.recordTitle(Host.recent(Host.history(this)))
                        + "\n将关闭对应页面，清除本机记录和登录凭据。要撤销设备授权，请在电脑上操作。")
                .setNegativeButton("取消", null)
                .setPositiveButton("移除", (d, i) -> {
                    WorkbenchTab tab = tabs.close(host);
                    if (tab != null) dispose(tab);
                    if (NoticeService.active(host)) stopService(new Intent(this, NoticeService.class));
                    host.forget(this);
                    refreshPanel();
                }).show();
    }

    void external(Uri uri) {
        if (!WorkbenchTab.webUrl(uri) || WorkbenchTab.local(uri)) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (ActivityNotFoundException ignored) { toast("没有可用的浏览器。"); }
    }

    void systemSettings(boolean notifications) {
        Intent target = notifications
                ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
                : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()));
        try { startActivity(target); }
        catch (ActivityNotFoundException | SecurityException ignored) { toast("请从系统设置打开 Aork 应用信息。"); }
    }

    void notifications(Host host) {
        if (NoticeService.active(host)) {
            stopService(new Intent(this, NoticeService.class));
            toast("已关闭后台提醒");
            shell.postDelayed(this::refreshPanel, 250);
            return;
        }
        WorkbenchTab tab = tabs.get(host);
        if (tab == null || !tab.authenticated) {
            if (tab != null) tab.checkAccess();
            toast("请先连接这个工作台");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            notificationTarget = tab;
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFY);
            return;
        }
        if (!getSystemService(NotificationManager.class).areNotificationsEnabled()) {
            toast("请在系统设置中允许 Aork 发送通知。");
            return;
        }
        new AlertDialog.Builder(this).setTitle("接收此工作台的后台提醒？")
                .setMessage(host.title() + "\n将替换之前的提醒连接。锁屏时隐藏详情，退出进程后停止。")
                .setNegativeButton("取消", null).setPositiveButton("开启", (d, i) -> {
                    if (tabs.get(host) != tab || !tab.authenticated) return;
                    startForegroundService(new Intent(this, NoticeService.class).putExtra("host", host.key()));
                    shell.postDelayed(this::refreshPanel, 350);
                }).show();
    }

    // Android results belong to the initiating page, even after a notification
    // switches the visible workbench. Never route them to a replacement page.
    void requestCamera(WebFiles sender) {
        if (cameraTarget != null || tabs.visible() == null || !tabs.visible().owns(sender)) {
            sender.camera(false);
            return;
        }
        cameraTarget = sender;
        try { requestPermissions(new String[]{Manifest.permission.CAMERA}, WebFiles.CAMERA); }
        catch (SecurityException error) { cameraTarget = null; throw error; }
    }

    void launchPicker(WebFiles sender, Intent intent, int code) {
        if (pickerTarget != null || tabs.visible() == null || !tabs.visible().owns(sender))
            throw new ActivityNotFoundException();
        requestId = requestId >= 65534 ? 100 : requestId + 1;
        startActivityForResult(intent, requestId);
        pickerTarget = sender;
        pickerCode = code;
    }

    void cancelRequests(WebFiles sender) {
        if (cameraTarget == sender) cameraTarget = null;
        if (pickerTarget == sender) pickerTarget = null;
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        boolean allowed = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (code == SCAN) {
            if (allowed) scan(); else toast("未获得相机权限，也可以粘贴配对链接。");
        } else if (code == NOTIFY) {
            WorkbenchTab tab = notificationTarget;
            notificationTarget = null;
            if (tab == null || tabs.get(tab.host) != tab) return;
            if (allowed) notifications(tab.host); else toast("未获得通知权限，后台提醒未开启。");
        } else if (code == WebFiles.CAMERA && cameraTarget != null) {
            WebFiles sender = cameraTarget;
            cameraTarget = null;
            sender.camera(allowed);
        }
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == SCAN && result == RESULT_OK && data != null) {
            if (!accept(data.getStringExtra("link"))) toast("无效的配对链接。");
        } else if (code == SSH_KEY && result == RESULT_OK && data != null && deployDialog != null) {
            deployDialog.selectedKey(data.getData());
        } else if (code == requestId && pickerTarget != null) {
            WebFiles sender = pickerTarget;
            pickerTarget = null;
            sender.result(pickerCode, result, data);
        }
    }

    @Override protected void onStart() {
        super.onStart();
        started = true;
    }

    @Override protected void onStop() {
        started = false;
        super.onStop();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (tabs.visible() != null) tabs.visible().setResumed(true);
        else refreshPanel();
    }

    @Override protected void onPause() {
        resumed = false;
        if (tabs.visible() != null) tabs.visible().setResumed(false);
        super.onPause();
    }

    @Override public void onBackPressed() { back(); }

    private void back() {
        if (fullScreen) { fullScreen = false; barVisibility(); }
        else if (tabs.options()) options();
        else if (tabs.visible() != null) tabs.visible().back();
        else if (!tabs.all().isEmpty()) moveTaskToBack(true);
        else finish();
    }

    @Override protected void onDestroy() {
        if (deployDialog != null) deployDialog.dismiss();
        for (WorkbenchTab tab : tabs.all()) dispose(tab);
        super.onDestroy();
    }
}
