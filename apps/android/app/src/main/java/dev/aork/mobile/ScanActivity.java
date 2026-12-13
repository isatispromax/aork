package dev.aork.mobile;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.SurfaceTexture;
import android.hardware.Camera;
import android.os.Bundle;
import android.view.Gravity;
import android.view.TextureView;
import android.widget.FrameLayout;
import android.widget.TextView;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;

import java.io.IOException;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Single-frame QR decoding on device. No camera data or QR text is stored. */
@SuppressWarnings("deprecation")
public final class ScanActivity extends Activity implements TextureView.SurfaceTextureListener {
    private final ExecutorService decoder = Executors.newSingleThreadExecutor();
    private TextureView preview;
    private TextView hint;
    private Camera camera;
    private boolean resumed;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        preview = new TextureView(this);
        root.addView(preview, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        preview.setSurfaceTextureListener(this);
        hint = new TextView(this);
        hint.setText("扫描电脑上的 Aork 配对二维码");
        hint.setBackgroundColor(0xB0101A30);
        hint.setTextColor(Color.WHITE);
        hint.setTextSize(17);
        hint.setGravity(Gravity.CENTER);
        int space = Math.round(getResources().getDisplayMetrics().density * 32);
        hint.setPadding(space, space, space, space * 2);
        root.addView(hint, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        setContentView(root);
    }

    @Override protected void onResume() { super.onResume(); resumed = true; start(); }
    @Override protected void onPause() { resumed = false; stop(); super.onPause(); }
    @Override protected void onDestroy() { decoder.shutdownNow(); super.onDestroy(); }
    @Override public void onSurfaceTextureAvailable(SurfaceTexture s, int w, int h) { start(); }
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture s) { stop(); return true; }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture s) {}
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture s, int w, int h) {}

    private void stop() {
        if (camera != null) {
            camera.release();
            camera = null;
        }
    }

    private void start() {
        if (!resumed || !preview.isAvailable() || camera != null) return;
        try {
            Camera.CameraInfo info = new Camera.CameraInfo();
            int id = 0;
            for (int i = 0; i < Camera.getNumberOfCameras(); i++) {
                Camera.getCameraInfo(i, info);
                if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) { id = i; break; }
            }
            Camera.getCameraInfo(id, info);
            camera = Camera.open(id);
            int rotation = getWindowManager().getDefaultDisplay().getRotation() * 90;
            int angle = (info.orientation - rotation + 360) % 360;
            camera.setDisplayOrientation(angle);
            Camera.Parameters params = camera.getParameters();
            List<Camera.Size> sizes = params.getSupportedPreviewSizes();
            Camera.Size size = sizes.stream().min(Comparator.comparingInt(
                    s -> Math.abs(s.width * s.height - 1280 * 720))).get();
            params.setPreviewSize(size.width, size.height);
            params.setPreviewFormat(ImageFormat.NV21);
            List<String> focus = params.getSupportedFocusModes();
            if (focus.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE))
                params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
            camera.setParameters(params);
            float aspect = angle % 180 == 0 ? (float) size.width / size.height : (float) size.height / size.width;
            int width = Math.min(preview.getWidth(), Math.round(preview.getHeight() * aspect));
            preview.setLayoutParams(new FrameLayout.LayoutParams(width, Math.round(width / aspect), Gravity.CENTER));
            camera.setPreviewTexture(preview.getSurfaceTexture());
            camera.startPreview();
            frame(camera, size);
        } catch (RuntimeException | IOException error) {
            stop();
            hint.setText("无法打开相机，请返回并粘贴配对链接。");
        }
    }

    private void frame(Camera source, Camera.Size size) {
        if (camera != source) return;
        source.setOneShotPreviewCallback((data, ignored) -> {
            if (camera != source || data == null) return;
            decoder.execute(() -> {
                PlanarYUVLuminanceSource luminance = new PlanarYUVLuminanceSource(data, size.width,
                        size.height, 0, 0, size.width, size.height, false);
                try {
                    String link = new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(luminance))).getText();
                    Host.invite(link);
                    runOnUiThread(() -> {
                        if (camera != source) return;
                        setResult(RESULT_OK, new Intent().putExtra("link", link));
                        finish();
                    });
                } catch (ReaderException | IllegalArgumentException ex) {
                    if (ex instanceof IllegalArgumentException)
                        runOnUiThread(() -> hint.setText("请扫描 Aork 的手机配对二维码"));
                    preview.postDelayed(() -> frame(source, size), 120);
                }
            });
        });
    }
}
