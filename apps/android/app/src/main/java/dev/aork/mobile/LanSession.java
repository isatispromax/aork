package dev.aork.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import okhttp3.Cookie;
import okhttp3.CookieJar;
import okhttp3.HttpUrl;

/** The WebView never receives the upstream Secure cookie. The notification service
 * and foreground WebView share one jar per exact Host origin and certificate. */
final class LanSession implements CookieJar {
    private static final String STORE = "aork.lan.sessions";
    private static final Object KEY_LOCK = new Object();
    private static final Map<String, LanSession> sessions = new HashMap<>();

    private final SharedPreferences preferences;
    private final SharedPreferences recent;
    private final Host host;
    private final String key;
    private final HttpUrl target;
    private Cookie session;
    private boolean loaded;
    private boolean forgotten;

    static SharedPreferences stored(Context context) {
        return context.getSharedPreferences(STORE, Context.MODE_PRIVATE);
    }

    static synchronized LanSession get(Context context, String origin, String pin) {
        String key = origin + "|" + pin;
        return sessions.computeIfAbsent(key, k -> new LanSession(context, Host.parse(origin, pin)));
    }

    static synchronized void forget(Context context, String origin, String pin) {
        String key = origin + "|" + pin;
        LanSession jar = sessions.remove(key);
        if (jar != null) {
            synchronized (jar) {
                jar.forgotten = true;
                jar.session = null;
            }
        }
        stored(context).edit().remove(key).apply();
    }

    private LanSession(Context context, Host host) {
        this.preferences = stored(context);
        this.recent = Host.saved(context);
        this.host = host;
        this.key = host.key();
        this.target = HttpUrl.get(host.origin);
    }

    @Override public synchronized List<Cookie> loadForRequest(HttpUrl url) {
        if (forgotten || !sameOrigin(url)) return Collections.emptyList();
        if (!loaded) {
            loaded = true;
            String saved = preferences.getString(key, null);
            if (saved != null && !saved.isEmpty()) {
                // Preserve a recovered entry even if this request discovers
                // an expired grant, a changed Keystore or a revoked session.
                if (!recent.contains(key)) recent.edit().putLong(key, Host.UNKNOWN_TIME).apply();
                try {
                    byte[] data = Base64.getDecoder().decode(saved);
                    if (data.length < 28) throw new GeneralSecurityException("Truncated session");
                    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                    cipher.init(Cipher.DECRYPT_MODE, storageKey(), new GCMParameterSpec(128, data, 0, 12));
                    cipher.updateAAD(key.getBytes(StandardCharsets.UTF_8));
                    session = Cookie.parse(target, new String(cipher.doFinal(data, 12, data.length - 12), StandardCharsets.UTF_8));
                } catch (GeneralSecurityException | IOException | IllegalArgumentException ignored) {
                    // A reset keystore or invalid ciphertext requires pairing again.
                    preferences.edit().remove(key).apply();
                }
            }
        }
        if (session == null || !session.matches(url) || session.expiresAt() <= System.currentTimeMillis())
            return Collections.emptyList();
        return Collections.singletonList(session);
    }

    @Override public synchronized void saveFromResponse(HttpUrl url, List<Cookie> cookies) {
        if (forgotten || !sameOrigin(url) || !url.encodedPath().equals("/api/pairing")) return;
        for (Cookie cookie : cookies) savePairingCookie(cookie);
    }

    /** SSH returns the same device grant as HTTPS pairing, over its authenticated channel. */
    synchronized void savePairingCookie(Cookie cookie) {
        if (forgotten || !host.acceptsPairingCookie(cookie)) return;
        session = cookie;
        loaded = true;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, storageKey());
            cipher.updateAAD(key.getBytes(StandardCharsets.UTF_8));
            byte[] iv = cipher.getIV();
            if (iv.length != 12) throw new GeneralSecurityException("Unexpected GCM IV length");
            byte[] body = cipher.doFinal(cookie.toString().getBytes(StandardCharsets.UTF_8));
            byte[] record = Arrays.copyOf(iv, iv.length + body.length);
            System.arraycopy(body, 0, record, iv.length, body.length);
            preferences.edit().putString(key, Base64.getEncoder().encodeToString(record)).apply();
        } catch (GeneralSecurityException | IOException ignored) {
            // Memory-only access is preferable to persisting a credential unencrypted.
            preferences.edit().remove(key).apply();
        }
        // A user returning home immediately after approval can cancel the
        // Activity's status probe before it has seen the new session.
        recent.edit().putLong(key, System.currentTimeMillis()).apply();
    }

    private boolean sameOrigin(HttpUrl url) {
        return url.isHttps() && target.host().equals(url.host()) && target.port() == url.port();
    }

    /** A delayed sign-out must not clear a newer pairing. */
    synchronized void invalidate(String sentCookie) {
        if (session != null && (session.name() + "=" + session.value()).equals(sentCookie)) {
            session = null;
            preferences.edit().remove(key).apply();
        }
    }

    private static SecretKey storageKey() throws GeneralSecurityException, IOException {
        synchronized (KEY_LOCK) {
            return readOrCreateKey();
        }
    }

    private static SecretKey readOrCreateKey() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey existing = (SecretKey) store.getKey(STORE, null);
        if (existing != null) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(STORE, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
}
