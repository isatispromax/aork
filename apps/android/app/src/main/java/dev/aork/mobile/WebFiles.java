package dev.aork.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Message;
import android.provider.MediaStore;
import android.webkit.DownloadListener;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Base64;
import java.util.UUID;
import java.util.function.IntConsumer;

/** Uses explicit Android pickers for both directions. No native JS interface or broad file permission. */
final class WebFiles extends WebChromeClient implements DownloadListener {
    static final int CAMERA = 20;
    private static final int PICK = 21, TAKE = 22, SAVE = 23;
    private static final int CAP = 8 * 1024 * 1024;
    private final MainActivity owner;
    private final WebView view;
    private final String origin;
    private ValueCallback<Uri[]> pending;
    private Uri picture;
    private byte[] download;
    private boolean closed, reading;
    IntConsumer progress;

    WebFiles(MainActivity owner, WebView view, String origin) {
        this.owner = owner;
        this.view = view;
        this.origin = origin;
    }

    private boolean trusted() {
        return !closed && view.getUrl() != null && view.getUrl().startsWith(origin + "/");
    }

    // Hidden workbenches stay alive. Only the visible one may open system UI.
    private boolean canLaunch() {
        return trusted() && owner.isForeground(view);
    }

    @Override public void onProgressChanged(WebView view, int value) {
        if (progress != null) progress.accept(value);
    }

    @Override public boolean onCreateWindow(WebView v, boolean dialog, boolean gesture, Message result) {
        if (v != view || !gesture || !canLaunch()) return false;
        WebView popup = new WebView(owner);
        popup.getSettings().setAllowFileAccess(false);
        popup.getSettings().setAllowContentAccess(false);
        popup.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView w, WebResourceRequest request) {
                if (canLaunch()) owner.external(request.getUrl());
                w.post(w::destroy);
                return true;
            }
        });
        ((WebView.WebViewTransport) result.obj).setWebView(popup);
        result.sendToTarget();
        return true;
    }

    @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (v != view || !canLaunch() || pending != null) return false;
        pending = callback;
        if (params.isCaptureEnabled()) {
            if (owner.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
                camera(true);
            else {
                try { owner.requestCamera(this); }
                catch (SecurityException denied) { camera(false); }
            }
        } else {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
            String[] types = params.getAcceptTypes();
            boolean images = types.length > 0;
            for (String type : types) if (!type.startsWith("image/")) images = false;
            intent.setType(images ? "image/*" : "*/*");
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            try { owner.launchPicker(this, intent, PICK); }
            catch (ActivityNotFoundException | SecurityException ex) { complete(null); owner.toast("没有可用的文件选择器。"); }
        }
        return true;
    }

    void camera(boolean allowed) {
        if (!allowed || !canLaunch() || pending == null) { complete(null); return; }
        try {
            picture = CaptureProvider.create(owner);
            Intent capture = new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                    .putExtra(MediaStore.EXTRA_OUTPUT, picture)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            capture.setClipData(ClipData.newRawUri("Aork", picture));
            owner.launchPicker(this, capture, TAKE);
        } catch (IOException | ActivityNotFoundException | SecurityException error) {
            complete(null);
            owner.toast("无法拍照，请从相册选择图片。");
        }
    }

    private void complete(Uri[] data) {
        if (picture != null) {
            owner.revokeUriPermission(picture, Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            picture = null;
        }
        ValueCallback<Uri[]> recipient = pending;
        pending = null;
        if (recipient != null) recipient.onReceiveValue(data);
    }

    private boolean chosen(Uri uri) {
        return uri != null && "content".equals(uri.getScheme()) &&
                !(owner.getPackageName() + ".photos").equals(uri.getAuthority());
    }

    void result(int code, int result, Intent data) {
        // A notification may have selected a different tab while the picker was open.
        // Deliver only to the original, still-trusted WebView, even if it is now hidden.
        boolean ok = result == Activity.RESULT_OK && trusted();
        if (code == PICK || code == TAKE) {
            ArrayList<Uri> selected = new ArrayList<>();
            if (ok && code == TAKE && picture != null) selected.add(picture);
            else if (ok && code == PICK && data != null) {
                ClipData clip = data.getClipData();
                if (clip == null && chosen(data.getData())) selected.add(data.getData());
                if (clip != null) for (int i = 0; i < Math.min(clip.getItemCount(), 64); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (chosen(uri)) selected.add(uri);
                }
            }
            complete(selected.isEmpty() ? null : selected.toArray(new Uri[0]));
        } else if (code == SAVE) {
            byte[] bytes = download;
            download = null;
            if (ok && bytes != null && data != null && chosen(data.getData())) {
                new Thread(() -> {
                    try (OutputStream out = owner.getContentResolver().openOutputStream(data.getData(), "wt")) {
                        if (out == null) throw new IOException();
                        out.write(bytes);
                    } catch (IOException | RuntimeException error) {
                        owner.runOnUiThread(() -> owner.toast("文件保存失败。"));
                        return;
                    }
                    owner.runOnUiThread(() -> owner.toast("文件已保存。"));
                }, "Aork-save").start();
            }
        }
    }

    void cancel() {
        closed = true;
        complete(null);
        download = null;
    }

    @Override public void onDownloadStart(String url, String agent, String disposition, String type, long length) {
        if (!canLaunch() || download != null || reading) return;
        // Aork downloads authenticated resources into object URLs. Resolve in the owning
        // document immediately, before the plugin revokes the URL, then move bounded chunks.
        if (!url.startsWith("blob:" + origin + "/")) {
            owner.external(Uri.parse(url));
            return;
        }
        String id = "__aorkTransfer" + UUID.randomUUID().toString().replace("-", "");
        String name = URLUtil.guessFileName(url, disposition, type);
        String source = "window." + id;
        String script = "(()=>{const t=" + source + "={};fetch(" + JSONObject.quote(url)
                + ").then(r=>r.blob()).then(b=>{if(b.size>" + CAP + ")throw Error();"
                + "const r=new FileReader();r.onload=()=>t.b64=String(r.result).split(',')[1]||'';"
                + "r.onerror=()=>t.error=true;r.readAsDataURL(b)}).catch(()=>t.error=true)})()";
        reading = true;
        view.evaluateJavascript(script, ignored -> readBlob(source, name, new ByteArrayOutputStream(), 0, 0));
    }

    private void finishRead(String source) {
        reading = false;
        if (trusted()) view.evaluateJavascript("delete " + source, null);
    }

    private void readBlob(String source, String name, ByteArrayOutputStream data, int offset, int waits) {
        if (!canLaunch()) { finishRead(source); return; }
        String script = "(()=>{const t=" + source + ";return !t||t.error?'!':t.b64===undefined?'?':"
                + "t.b64.slice(" + offset + "," + (offset + 131072) + ")})()";
        view.evaluateJavascript(script, result -> {
            if (!canLaunch()) { finishRead(source); return; }
            if ("\"?\"".equals(result) && waits < 100) {
                view.postDelayed(() -> readBlob(source, name, data, offset, waits + 1), 60);
                return;
            }
            try {
                if (result == null || !result.startsWith("\"") || result.length() < 2)
                    throw new IllegalArgumentException();
                String chunk = result.substring(1, result.length() - 1);
                if (!chunk.isEmpty()) {
                    byte[] bytes = Base64.getDecoder().decode(chunk);
                    if (bytes.length == 0 || data.size() + bytes.length > CAP) throw new IllegalArgumentException();
                    data.write(bytes, 0, bytes.length);
                    readBlob(source, name, data, offset + chunk.length(), 0);
                    return;
                }
                download = data.toByteArray();
                owner.launchPicker(this, new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE).setType("application/octet-stream")
                        .putExtra(Intent.EXTRA_TITLE, name), SAVE);
            } catch (IllegalArgumentException | ActivityNotFoundException | SecurityException error) {
                download = null;
                owner.toast("无法读取下载文件，请重试。");
            }
            finishRead(source);
        });
    }
}
