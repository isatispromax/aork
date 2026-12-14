package dev.aork.mobile;

import android.net.Uri;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebStorage;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.IOException;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.OkHttpClient;
import okhttp3.Response;

/** One independent workbench page, including its gateway, file chooser and
 * outstanding access checks. Switching tabs never disposes this object. */
final class WorkbenchTab {
    private final MainActivity owner;
    private final ShellUi ui;
    final LinearLayout root;
    final Host host;
    private WebView page;
    private volatile String pageOrigin;
    private LanGateway gateway;
    private WebFiles files;
    private String previousWebSession;
    private boolean documentLoaded;
    private Call verification;
    private boolean resumed;
    private boolean closed;
    private String pendingTarget;
    boolean authenticated;
    boolean pairing;
    boolean failed;

    WorkbenchTab(MainActivity owner, ShellUi ui, Host host) {
        this.owner = owner;
        this.ui = ui;
        this.host = host;
        root = ui.layout(LinearLayout.VERTICAL);
        root.setVisibility(View.INVISIBLE);
    }

    boolean owns(WebView view) { return page != null && page == view; }
    boolean owns(WebFiles handler) { return files != null && files == handler; }

    void reveal(String fragment) {
        if (fragment.isEmpty() || (pairing && !authenticated)) return;
        if (page == null || !documentLoaded) pendingTarget = fragment;
        else page.loadUrl(pageOrigin + "/" + fragment);
    }

    void setResumed(boolean visible) {
        if (resumed == visible) return;
        resumed = visible;
        if (page == null) return;
        if (visible) {
            page.onResume();
            checkAccess();
        } else {
            page.clearFocus();
            page.onPause();
        }
    }

    void back() {
        WebView current = page;
        if (current == null || (pairing && !authenticated)) {
            // Going to the list leaves the pending claim and its document alive.
            owner.home();
            if (pairing && !authenticated) owner.toast("配对页已保留，点底部工作台图标继续");
            return;
        }
        current.evaluateJavascript("!window.dispatchEvent(new Event('aork:back',{cancelable:true}))", result -> {
            if (page != current || !owner.isForeground(current) || "true".equals(result)) return;
            if (current.canGoBack()) current.goBack(); else owner.home();
        });
    }

    void start(String fragment) {
        pairing = fragment.startsWith("#pair=");
        if (host.pin == null) {
            if (pairing) previousWebSession = host.webSessionDigest();
            attach(fragment);
            return;
        }
        ProgressBar loading = new ProgressBar(owner);
        LinearLayout.LayoutParams center = new LinearLayout.LayoutParams(ui.dp(36), ui.dp(36));
        center.gravity = Gravity.CENTER_HORIZONTAL;
        center.topMargin = ui.dp(56);
        root.addView(loading, center);
        new Thread(() -> {
            try {
                LanGateway next = LanGateway.open(owner.getApplicationContext(), host.origin, host.pin);
                owner.runOnUiThread(() -> {
                    if (closed || loading.getParent() != root) {
                        next.close();
                        return;
                    }
                    root.removeView(loading);
                    gateway = next;
                    attach(fragment);
                });
            } catch (IOException | RuntimeException error) {
                owner.runOnUiThread(() -> {
                    if (closed || loading.getParent() != root) return;
                    // This failed before loading the page. The invitation has
                    // not been claimed, so it is safe to offer a manual retry.
                    connectionError(null, "无法启动本机连接",
                            "手机还没有向 " + host.title() + " 发出请求。请重试。\n"
                                    + error.getClass().getSimpleName(), fragment);
                });
            }
        }, "Aork-connect").start();
    }

    private void attach(String fragment) {
        pageOrigin = gateway == null ? host.origin : gateway.origin();
        WebView view = new WebView(owner);
        page = view;
        view.setSaveEnabled(false);
        files = new WebFiles(owner, view, pageOrigin);
        WebSettings settings = view.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " AorkAndroid/1");
        settings.setSupportMultipleWindows(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false);
        ProgressBar loading = new ProgressBar(owner, null, android.R.attr.progressBarStyleHorizontal);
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

            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (page == view) connectionError(view, "页面已停止",
                        "请重新打开 " + host.title() + "。未保存的草稿可能已丢失。", null);
                return true;
            }

            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (sameOrigin(uri)) return false;
                if (local(uri)) return true;
                if (!request.isForMainFrame()) return !webUrl(uri) && !"blob".equals(uri.getScheme())
                        && !"about".equals(uri.getScheme()) && !"data".equals(uri.getScheme());
                if (request.hasGesture() && webUrl(uri) && owner.isForeground(v)) owner.external(uri);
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
                if (pendingTarget != null) {
                    reveal(pendingTarget);
                    pendingTarget = null;
                }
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
        if (!resumed) view.onPause();
        if (gateway == null) view.loadUrl(url);
        else gateway.authorize(ok -> {
            if (page != view) return;
            if (ok) view.loadUrl(url);
            else connectionError(view, "无法建立本机会话", "系统 WebView 未能保存临时 Cookie，请重试。", fragment);
        });
    }

    static boolean webUrl(Uri uri) {
        return "https".equals(uri.getScheme()) || "http".equals(uri.getScheme());
    }

    static boolean local(Uri uri) {
        String host = uri.getHost();
        return host != null && (host.startsWith("127.") || host.equals("0.0.0.0")
                || host.equals("localhost") || host.endsWith(".localhost")
                || host.equals("[::1]") || host.equals("::1"));
    }

    private boolean sameOrigin(Uri uri) {
        return (uri.getScheme() + "://" + uri.getEncodedAuthority()).equals(pageOrigin);
    }

    private void unavailable(WebView view, String reason, String retry) {
        if (page != view) return;
        connectionError(view, "暂时无法连接", "请检查 " + host.title()
                + " 是否在线、手机能否访问对应端口。若证书变更，请重新配对或通过 SSH 核验后连接。\n" + reason, retry);
    }

    private void connectionError(WebView view, String title, String description, String retry) {
        if (page != view) return;
        LinearLayout message = connectionMessage(title, description);
        if (retry != null)
            message.addView(ui.action("重试连接", true, v -> owner.retry(this, retry)), -1, -2);
        else if (Host.find(owner, host.key()) != null)
            message.addView(ui.action("重新连接", true, v -> owner.retry(this, "")), -1, -2);
        message.addView(ui.action("返回工作台列表", false, v -> owner.home()), ui.spaced(10));
    }

    private void pairAgain() {
        LinearLayout message = connectionMessage("需要重新配对",
                host.title() + " 的登录已失效。请在电脑上生成新的配对码，工作台记录会保留。"
                        + (host.pin == null ? "" : "如果通过 SSH 部署，可用原 SSH 账户重新授权。"));
        message.addView(ui.action("扫描二维码", true, v -> owner.scan()), -1, -2);
        message.addView(ui.action("粘贴配对链接", false, v -> owner.paste()), ui.spaced(10));
        if (host.pin != null)
            message.addView(ui.action("通过 SSH 部署或重新授权", false, v -> owner.deploy(host)), ui.spaced(10));
        message.addView(ui.action("返回工作台列表", false, v -> owner.home()), ui.spaced(10));
    }

    private LinearLayout connectionMessage(String title, String description) {
        failed = true;
        disposePage();
        owner.tabUpdated(this);
        ScrollView scroll = new ScrollView(owner);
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

    void checkAccess() {
        if (documentLoaded && !authenticated && verification == null) verify(page, pairing ? 150 : 1);
    }

    // Only the Host's response can authorize native operations.
    private void verify(WebView view, int retries) {
        if (page != view || authenticated || verification != null) return;
        OkHttpClient client = gateway == null ? Host.PUBLIC : gateway.client();
        verification = client.newCall(host.request("/api/queries/auth.status").build());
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
                owner.runOnUiThread(() -> {
                    if (view != page || call != verification) return;
                    verification = null;
                    Host.AccessCheck result = Host.AccessCheck.from(state, pairing);
                    if (result == Host.AccessCheck.CONNECTED) {
                        authenticated = true;
                        previousWebSession = null;
                        pairing = false;
                        Host.saved(owner).edit().putLong(host.key(), System.currentTimeMillis()).apply();
                        CookieManager.getInstance().flush();
                        owner.tabUpdated(WorkbenchTab.this);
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

    void close() {
        closed = true;
        disposePage();
    }

    private void disposePage() {
        // A newly issued HTTPS cookie can arrive just before the user leaves
        // the pairing page and cancels our status probe. Remember only its
        // address. Reopening always checks the session with the Host again.
        if (pairing && !authenticated && host.pin == null) {
            String current = host.webSessionDigest();
            if (current != null && !current.equals(previousWebSession)) {
                CookieManager.getInstance().flush();
                Host.saved(owner).edit().putLong(host.key(), System.currentTimeMillis()).apply();
            }
        }
        previousWebSession = null;
        documentLoaded = false;
        pairing = false;
        if (verification != null) verification.cancel();
        verification = null;
        if (files != null) {
            owner.cancelRequests(files);
            files.cancel();
        }
        if (page != null) {
            WebView previous = page;
            page = null;
            root.removeView(previous);
            previous.stopLoading();
            previous.destroy();
        }
        if (gateway != null) {
            gateway.close();
            gateway.clearAuthorization();
            // Remove only this listener's origin. Other workbenches stay open.
            WebStorage.getInstance().deleteOrigin(pageOrigin);
        }
        pageOrigin = null;
        gateway = null;
        files = null;
        authenticated = false;
        root.removeAllViews();
    }

}
