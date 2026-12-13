package dev.aork.mobile;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Base64;
import java.util.Collection;
import java.util.List;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.X509TrustManager;
import okhttp3.CookieJar;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;

/** For a LAN invitation only. A QR code obtained from the computer binds the
 * entire certificate and its exact IPv4 origin. Public HTTPS uses system trust. */
final class LanTls implements X509TrustManager {
    private final byte[] fingerprint;
    private final HttpUrl target;
    private final SSLContext ssl;
    final OkHttpClient client;

    LanTls(String origin, String pin, CookieJar jar) throws IOException {
        try {
            target = HttpUrl.get(origin);
            fingerprint = Base64.getUrlDecoder().decode(pin);
            if (!target.isHttps() || !target.toString().equals(origin + "/")
                    || !target.username().isEmpty() || !target.password().isEmpty()
                    || !target.host().matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}")
                    || fingerprint.length != 32 || !Base64.getUrlEncoder().withoutPadding().encodeToString(fingerprint).equals(pin))
                throw new IOException("Invalid LAN origin or pin");
            ssl = SSLContext.getInstance("TLS");
            ssl.init(null, new X509TrustManager[] { this }, null);
            client = new OkHttpClient.Builder()
                    .sslSocketFactory(ssl.getSocketFactory(), this)
                    .cookieJar(jar)
                    .proxy(Proxy.NO_PROXY)
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .retryOnConnectionFailure(false)
                    .connectTimeout(8, TimeUnit.SECONDS)
                    .readTimeout(2, TimeUnit.MINUTES)
                    .addInterceptor(chain -> {
                        HttpUrl url = chain.request().url();
                        if (!url.isHttps() || !target.host().equals(url.host()) || target.port() != url.port())
                            throw new IOException("Unexpected LAN origin");
                        return chain.proceed(chain.request());
                    })
                    .addNetworkInterceptor(chain -> {
                        okhttp3.Request request = chain.request();
                        okhttp3.Response response = chain.proceed(request);
                        String path = request.url().encodedPath();
                        if (jar instanceof LanSession session &&
                                ((path.equals("/") && response.code() == 401)
                                || (path.equals("/api/commands/auth.logout") && response.isSuccessful())))
                            session.invalidate(request.header("Cookie"));
                        return response;
                    }).build();
        } catch (IllegalArgumentException | GeneralSecurityException ex) {
            throw new IOException("Invalid LAN connection", ex);
        }
    }

    @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
        if (chain == null || chain.length == 0) throw new CertificateException("Missing certificate");
        X509Certificate leaf = chain[0];
        leaf.checkValidity();
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded());
            if (!MessageDigest.isEqual(fingerprint, digest)) throw new CertificateException("Host certificate changed");
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new CertificateException(e);
        }
        Collection<List<?>> names = leaf.getSubjectAlternativeNames();
        if (names != null) {
            for (List<?> entry : names) {
                if (Integer.valueOf(7).equals(entry.get(0)) && target.host().equals(entry.get(1))) return;
            }
        }
        throw new CertificateException("Host address does not match certificate");
    }

    @Override public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
        throw new CertificateException("Client certificates are not accepted");
    }

    @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }

    /** The raw WebSocket tunnel uses precisely the same trust manager as HTTP. */
    SSLSocket events() throws IOException {
        Socket raw = new Socket(Proxy.NO_PROXY);
        try {
            raw.connect(new InetSocketAddress(target.host(), target.port()), 8000);
            SSLSocket socket = (SSLSocket) ssl.getSocketFactory().createSocket(raw, target.host(), target.port(), true);
            socket.setSoTimeout(10000);
            socket.startHandshake();
            return socket;
        } catch (IOException | RuntimeException error) {
            raw.close();
            throw error;
        }
    }
}
