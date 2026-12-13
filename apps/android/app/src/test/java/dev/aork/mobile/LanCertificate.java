package dev.aork.mobile;

import static org.junit.Assert.*;

import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.util.Base64;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import org.junit.BeforeClass;

public abstract class LanCertificate {
    static SSLContext tls;
    static String pin;
    static X509Certificate leaf;

    @BeforeClass public static void certificate() throws Exception {
        Path directory = Files.createTempDirectory("aork-lan");
        Path file = directory.resolve("test.p12");
        try {
            Process keytool = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "keytool").toString(),
                    "-genkeypair", "-alias", "host", "-keystore", file.toString(), "-storetype", "PKCS12",
                    "-dname", "CN=Aork", "-ext", "SAN=ip:127.0.0.1", "-keyalg", "RSA", "-keysize", "2048",
                    "-storepass", "testing", "-validity", "1").start();
            assertTrue(keytool.waitFor(30, TimeUnit.SECONDS));
            assertEquals(0, keytool.exitValue());
            KeyStore store = KeyStore.getInstance("PKCS12");
            try (InputStream stream = Files.newInputStream(file)) { store.load(stream, "testing".toCharArray()); }
            leaf = (X509Certificate) store.getCertificate("host");
            pin = Base64.getUrlEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256")
                    .digest(leaf.getEncoded()));
            KeyManagerFactory managers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
            managers.init(store, "testing".toCharArray());
            tls = SSLContext.getInstance("TLS");
            tls.init(managers.getKeyManagers(), null, null);
        } finally {
            Files.deleteIfExists(file);
            Files.deleteIfExists(directory);
        }
    }
}
