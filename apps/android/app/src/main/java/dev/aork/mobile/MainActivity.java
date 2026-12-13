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
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebStorage;

import org.json.JSONException;
import org.json.JSONObject;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.OkHttpClient;
import okhttp3.Response;
import android.widget.EditText;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;

public final class MainActivity extends Activity {
    private static final int SCAN = 10, NOTIFY = 11;
    private ShellUi ui;
    private LinearLayout root;
    private Host active;
    private WebView page;
    private volatile String pageOrigin;
    private LanGateway gateway;
    private WebFiles files;
    private ImageButton alerts;
    private boolean authenticated;
    private boolean pairing;
    private String previousWebSession;
    private boolean documentLoaded;
    private AlertDialog leavePairing;
    private Call verification;
    private boolean homeVisible;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        ui = new ShellUi(this);
        root = ui.layout(LinearLayout.VERTICAL);
        root.setBackgroundColor(ShellUi.PAPER);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(root);
        CookieManager.getInstance().setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= 33)
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::back);
        if (!notice(getIntent())) {
            Host last = saved == null ? null : Host.find(this, saved.getString("host"));
            if (last == null) home(); else open(last, "");
        }
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (active != null && authenticated) out.putString("host", active.key());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        notice(intent);
    }

    private boolean notice(Intent intent) {
        if (!NoticeService.SHOW.equals(intent.getAction())) return false;
        // The exported launcher must not allow a third party to supply an origin or arbitrary link.
        Host destination = Host.find(this, intent.getStringExtra("host"));
        String fragment = intent.getStringExtra("fragment");
        if (destination == null || fragment == null || !TaskAlert.validFragment(fragment)) return false;
        if (active != null && active.key().equals(destination.key()) && page != null) {
            if (!fragment.isEmpty()) page.loadUrl(pageOrigin + "/" + fragment);
        } else open(destination, fragment);
        intent.removeExtra("fragment");
        return true;
    }

    void toast(String message) { Toast.makeText(this, message, Toast.LENGTH_LONG).show(); }

    void home() {
        detach();
        homeVisible = true;
        root.addView(ui.home(), -1, -1);
    }

    void scan() {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
            startActivityForResult(new Intent(this, ScanActivity.class), SCAN);
        else requestPermissions(new String[]{Manifest.permission.CAMERA}, SCAN);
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
            new AlertDialog.Builder(this).setTitle("连接 " + invite.host.title() + "？")
                    .setMessage("请确认这是你信任的工作台。连接后，请在电脑上核对配对请求。")
                    .setNegativeButton("取消", null)
                    .setPositiveButton("连接", (d, i) -> open(invite.host, invite.fragment))
                    .show().setCanceledOnTouchOutside(false);
            return true;
        } catch (IllegalArgumentException ex) { return false; }
    }

    void forget(Host host) {
        new AlertDialog.Builder(this).setTitle("从手机移除此工作台？")
                .setMessage(host.recordTitle(Host.recent(Host.history(this)))
                        + "\n将清除本机的连接记录和登录凭据。要撤销设备授权，请在电脑上操作。")
                .setNegativeButton("取消", null)
                .setPositiveButton("移除", (d, i) -> {
                    if (NoticeService.active(host)) stopService(new Intent(this, NoticeService.class));
                    host.forget(this);
                    home();
                }).show();
    }

    void open(Host host, String fragment) {
        detach();
        active = host;
        pairing = fragment.startsWith("#pair=");
        if (host.pin == null) {
            if (pairing) previousWebSession = host.webSessionDigest();
            attach(host, fragment);
            return;
        }
        ProgressBar loading = new ProgressBar(this);
        LinearLayout.LayoutParams center = new LinearLayout.LayoutParams(ui.dp(36), ui.dp(36));
        center.gravity = Gravity.CENTER_HORIZONTAL;
        center.topMargin = ui.dp(56);
        root.addView(loading, center);
        new Thread(() -> {
            try {
                LanGateway next = LanGateway.open(getApplicationContext(), host.origin, host.pin);
                runOnUiThread(() -> {
                    if (active != host || loading.getParent() != root) {
                        next.close();
                        return;
                    }
                    root.removeView(loading);
                    gateway = next;
                    attach(host, fragment);
                });
            } catch (IOException | RuntimeException error) {
                runOnUiThread(() -> {
                    if (active != host || loading.getParent() != root) return;
                    // This failed before loading the page. The invitation has
                    // not been claimed, so it is safe to offer a manual retry.
                    connectionError(null, "无法启动本机连接",
                            "手机还没有向 " + host.title() + " 发出请求。请重试。\n"
                                    + error.getClass().getSimpleName(), fragment);
                });
            }
        }, "Aork-connect").start();
    }

    private void attach(Host host, String fragment) {
        pageOrigin = gateway == null ? host.origin : gateway.origin();
        WebView view = new WebView(this);
        page = view;
        view.setSaveEnabled(false);
        files = new WebFiles(this, view, pageOrigin);
        WebSettings settings = view.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " AorkAndroid/1");
        settings.setSupportMultipleWindows(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false);
        alerts = ui.icon(R.drawable.alert, "后台提醒", v -> notifications());
        refreshToggle();
        root.addView(ui.bar(host, alerts), -1, -2);
        ProgressBar loading = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        root.addView(loading, -1, ui.dp(2));
        root.addView(view, new LinearLayout.LayoutParams(-1, 0, 1));
        view.setWebChromeClient(files);
        files.progress = progress -> {
            loading.setProgress(progress);
            loading.setVisibility(progress == 100 ? View.GONE : View.VISIBLE);
        };
        view.setDownloadListener(files);
        Host.Opening opening = new Host.Opening(fragment);
        view.setWebViewClient(new WebViewClient() {

            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (sameOrigin(uri)) return false;
                if (local(uri)) return true;
                if (!request.isForMainFrame()) return !webUrl(uri) && !"blob".equals(uri.getScheme())
                        && !"about".equals(uri.getScheme()) && !"data".equals(uri.getScheme());
                if (request.hasGesture() && webUrl(uri)) external(uri);
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if ((local(uri) || request.isForMainFrame()) && !sameOrigin(uri))
                    return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
                return null;
            }

            @Override public void onPageFinished(WebView v, String url) {
                if (page != v || !sameOrigin(Uri.parse(url))) return;
                opening.pageLoaded();
                // The module entry itself cannot report an unsupported import map.
                // Probe capabilities, since Android and WebView update independently.
                v.evaluateJavascript("typeof HTMLScriptElement.supports === 'function' && "
                        + "HTMLScriptElement.supports('importmap') && typeof Array.prototype.at === 'function'",
                        supported -> {
                            if (v == page && "false".equals(supported)) {
                                connectionError(v, "请更新系统 WebView",
                                        "当前版本无法加载工作台。请更新 Android System WebView 或系统浏览器，再打开 Aork 重新连接。", null);
                            }
                        });
                if (!documentLoaded) v.clearHistory();
                documentLoaded = true;
                checkAccess();
            }

            @Override public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError error) {
                if (!req.isForMainFrame()) return;
                String retry = opening.retryFragment();
                int code = error.getErrorCode();
                v.post(() -> unavailable(v, "WebView " + code, retry));
            }

            @Override public void onReceivedHttpError(WebView v, WebResourceRequest req, WebResourceResponse error) {
                int status = error.getStatusCode();
                if (!req.isForMainFrame() || !opening.failedDocument(status)) return;
                String retry = opening.retryFragment();
                v.post(() -> unavailable(v, "HTTP " + status, retry));
            }
        });
        String url = pageOrigin + "/" + fragment;
        if (gateway == null) view.loadUrl(url);
        else gateway.authorize(ok -> {
            if (page != view) return;
            if (ok) view.loadUrl(url);
            else connectionError(view, "无法建立本机会话", "系统 WebView 未能保存临时 Cookie，请重试。", fragment);
        });
    }

    private static boolean webUrl(Uri uri) {
        return "https".equals(uri.getScheme()) || "http".equals(uri.getScheme());
    }

    private static boolean local(Uri uri) {
        String host = uri.getHost();
        return host != null && (host.startsWith("127.") || host.equals("0.0.0.0")
                || host.equals("localhost") || host.endsWith(".localhost")
                || host.equals("[::1]") || host.equals("::1"));
    }

    private boolean sameOrigin(Uri uri) {
        return (uri.getScheme() + "://" + uri.getEncodedAuthority()).equals(pageOrigin);
    }

    void external(Uri uri) {
        if (!webUrl(uri) || local(uri)) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (ActivityNotFoundException ignored) { toast("没有可用的浏览器。"); }
    }

    private void unavailable(WebView view, String reason, String retry) {
        if (page != view) return;
        connectionError(view, "暂时无法连接", "请检查 " + active.title()
                + " 是否在线、手机网络是否可达。如果电脑的证书已变更，请重新扫码配对。\n" + reason, retry);
    }

    private void connectionError(WebView view, String title, String description, String retry) {
        if (page != view) return;
        Host host = active;
        LinearLayout message = connectionMessage(title, description);
        if (retry != null)
            message.addView(ui.action("重试连接", true, v -> open(host, retry)), -1, -2);
        else if (Host.find(this, host.key()) != null)
            message.addView(ui.action("重新连接", true, v -> open(host, "")), -1, -2);
        message.addView(ui.action("返回工作台列表", false, v -> home()), ui.spaced(10));
    }

    private void pairAgain() {
        LinearLayout message = connectionMessage("需要重新配对",
                active.title() + " 的登录已失效。请在电脑上生成新的配对码，工作台记录会保留。");
        message.addView(ui.action("扫描二维码", true, v -> scan()), -1, -2);
        message.addView(ui.action("粘贴配对链接", false, v -> paste()), ui.spaced(10));
        message.addView(ui.action("返回工作台列表", false, v -> home()), ui.spaced(10));
    }

    private LinearLayout connectionMessage(String title, String description) {
        detach();
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout message = ui.layout(LinearLayout.VERTICAL);
        message.setPadding(ui.dp(24), ui.dp(32), ui.dp(24), ui.dp(32));
        message.setGravity(Gravity.CENTER_VERTICAL);
        message.addView(ui.text(title, 25, ShellUi.INK, true));
        TextView detail = ui.text(description, 15, ShellUi.MUTED, false);
        detail.setPadding(0, ui.dp(15), 0, ui.dp(24));
        message.addView(detail);
        scroll.addView(message, -1, -2);
        root.addView(scroll, -1, -1);
        return message;
    }

    private void checkAccess() {
        if (documentLoaded && !authenticated && verification == null) verify(page, pairing ? 150 : 1);
    }

    // Only the Host's response can authorize native operations.
    private void verify(WebView view, int retries) {
        if (page != view || authenticated || verification != null) return;
        OkHttpClient client = gateway == null ? Host.PUBLIC : gateway.client();
        verification = client.newCall(active.request("/api/queries/auth.status").build());
        verification.enqueue(new Callback() {
            @Override public void onFailure(Call call, IOException error) { checked(call, null); }
            @Override public void onResponse(Call call, Response response) {
                String state = null;
                try (response) {
                    if (response.isSuccessful() && response.body() != null &&
                            !response.body().source().request(32768L)) {
                        state = new JSONObject(response.body().string()).optString("state");
                    }
                } catch (IOException | JSONException ignored) { /* Another check can follow while pairing. */ }
                checked(call, state);
            }

            private void checked(Call call, String state) {
                runOnUiThread(() -> {
                    if (view != page || call != verification) return;
                    verification = null;
                    Host.AccessCheck result = Host.AccessCheck.from(state, pairing);
                    if (result == Host.AccessCheck.CONNECTED) {
                        authenticated = true;
                        previousWebSession = null;
                        if (leavePairing != null) leavePairing.dismiss();
                        Host.saved(MainActivity.this).edit().putLong(active.key(), System.currentTimeMillis()).apply();
                        CookieManager.getInstance().flush();
                        refreshToggle();
                    } else if (result == Host.AccessCheck.PAIR_AGAIN) {
                        pairAgain();
                    } else if (retries > 0) {
                        // Keep a single retry chain across resume and page events.
                        verification = call;
                        view.postDelayed(() -> {
                            if (view != page || verification != call) return;
                            verification = null;
                            verify(view, retries - 1);
                        }, 2000);
                    }
                });
            }
        });
    }

    @Override protected void onResume() {
        super.onResume();
        if (page != null) { page.onResume(); refreshToggle(); checkAccess(); }
    }

    @Override protected void onPause() {
        if (page != null) page.onPause();
        super.onPause();
    }

    private void refreshToggle() {
        if (alerts == null) return;
        boolean enabled = NoticeService.active(active);
        alerts.setSelected(enabled);
        alerts.setContentDescription(enabled ? "关闭后台提醒" : "开启后台提醒");
        alerts.setColorFilter(enabled ? ShellUi.TEAL : ShellUi.MUTED);
    }

    private void notifications() {
        if (active == null || page == null) return;
        if (NoticeService.active(active)) {
            stopService(new Intent(this, NoticeService.class));
            toast("已关闭后台提醒");
            alerts.postDelayed(this::refreshToggle, 250);
            return;
        }
        if (!authenticated) {
            checkAccess();
            toast(pairing ? "请先完成配对" : "正在检查连接，请稍后重试");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFY);
            return;
        }
        if (!getSystemService(NotificationManager.class).areNotificationsEnabled()) {
            toast("请在系统设置中允许 Aork 发送通知。");
            return;
        }
        new AlertDialog.Builder(this).setTitle("接收此工作台的后台提醒？")
                .setMessage("开启后，Aork 会通过常驻通知保持当前工作台连接，替换之前的提醒连接。锁屏时隐藏详情，退出进程后停止。")
                .setNegativeButton("取消", null).setPositiveButton("开启", (d, i) -> {
                    if (active == null || !authenticated) return;
                    startForegroundService(new Intent(this, NoticeService.class).putExtra("host", active.key()));
                    alerts.postDelayed(this::refreshToggle, 350);
                }).show();
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        boolean allowed = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (code == SCAN) {
            if (allowed) scan(); else toast("未获得相机权限，也可以粘贴配对链接。");
        } else if (code == NOTIFY && active != null) {
            if (allowed) notifications(); else toast("未获得通知权限，后台提醒未开启。");
        } else if (files != null && code == WebFiles.CAMERA) files.camera(allowed);
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == SCAN && result == RESULT_OK && data != null) {
            if (!accept(data.getStringExtra("link"))) toast("无效的配对链接。");
        } else if (files != null) files.result(code, result, data);
    }

    @Override public void onBackPressed() { back(); }

    void switchHost(Host destination) {
        Host previous = active;
        if (previous == null) return;
        boolean same = previous.key().equals(destination.key());
        String verb = same ? "重新连接" : "切换";
        String title = destination.recordTitle(Host.recent(Host.history(this)));
        new AlertDialog.Builder(this).setTitle((same ? "重新连接 " : "切换到 ") + title + "？")
                .setMessage(pairing && !authenticated
                        ? "当前配对将中止，可能需要重新扫码。"
                        : verb + "会关闭当前页面，请先保存未发送的内容。正在运行的任务会继续。")
                .setNegativeButton("取消", null)
                .setPositiveButton(verb, (d, i) -> {
                    if (active == previous && Host.find(this, destination.key()) != null)
                        open(destination, "");
                }).show();
    }

    // Leaving destroys the WebView and the single-use claim it holds. Do not
    // treat a stray back gesture as permission to discard a pending pairing.
    void returnToHosts() {
        if (!pairing || authenticated) {
            home();
            return;
        }
        if (leavePairing != null && leavePairing.isShowing()) return;
        leavePairing = new AlertDialog.Builder(this)
                .setTitle("离开配对？")
                .setMessage("离开后可能需要在电脑上重新生成配对码。")
                .setNegativeButton("继续配对", null)
                .setPositiveButton("离开", (d, i) -> home()).show();
    }

    private void back() {
        if (pairing && !authenticated) {
            returnToHosts();
            return;
        }
        WebView current = page;
        if (current == null) {
            if (homeVisible) finish();
            else home();
            return;
        }
        current.evaluateJavascript("!window.dispatchEvent(new Event('aork:back',{cancelable:true}))", result -> {
            if (page != current || "true".equals(result)) return;
            if (current.canGoBack()) current.goBack(); else home();
        });
    }

    private void detach() {
        // A newly issued HTTPS cookie can arrive just before the user leaves
        // the pairing page and cancels our status probe. Remember only its
        // address. Reopening always checks the session with the Host again.
        if (pairing && !authenticated && active != null && active.pin == null) {
            String current = active.webSessionDigest();
            if (current != null && !current.equals(previousWebSession)) {
                CookieManager.getInstance().flush();
                Host.saved(this).edit().putLong(active.key(), System.currentTimeMillis()).apply();
            }
        }
        previousWebSession = null;
        documentLoaded = false;
        homeVisible = false;
        pairing = false;
        if (leavePairing != null) leavePairing.dismiss();
        leavePairing = null;
        if (verification != null) verification.cancel();
        verification = null;
        if (files != null) files.cancel();
        if (page != null) {
            root.removeView(page);
            page.stopLoading();
            page.destroy();
        }
        if (gateway != null) {
            gateway.close();
            CookieManager.getInstance().setCookie(pageOrigin, "aork_loopback=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict", null);
            // The next LAN WebView uses a fresh loopback port, possibly for a different Host.
            WebStorage.getInstance().deleteOrigin(pageOrigin);
        }
        page = null;
        pageOrigin = null;
        gateway = null;
        alerts = null;
        files = null;
        active = null;
        authenticated = false;
        root.removeAllViews();
    }

    @Override protected void onDestroy() { detach(); super.onDestroy(); }
}
