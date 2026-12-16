package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.TrustManagerFactory;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.math.BigInteger;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.interfaces.RSAPrivateCrtKey;
import java.time.Duration;
import java.util.Base64;
import java.util.Comparator;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:internal-server-pem-tls;MODE=MySQL;"
                    + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false",
            "qwen.managed-agent.session-store.enabled=true",
            "qwen.managed-agent.session-store.binding-key=0123456789abcdef0123456789abcdef",
            "qwen.managed-agent.internal-server.address=127.0.0.1",
            "qwen.managed-agent.internal-server.ssl.bundle=internal",
            "spring.ssl.bundle.pem.internal.reload-on-update=true"
        })
class InternalServerPemTlsTest {
    private static final String TENANT = "tenant-pem-tls";
    private static final String WORKSPACE = "ws-pem-tls";
    private static final String PASSWORD = "changeit";

    private static int internalPort;
    private static Path tlsDirectory;
    private static Path caCertPem;
    private static Path untrustedCaCertPem;
    private static Path serverCertPem;
    private static Path serverKeyPem;

    @LocalServerPort private int publicPort;
    @Autowired private WriterCredentialPolicy credentials;

    @DynamicPropertySource
    static void internalPemTlsProperties(DynamicPropertyRegistry registry)
            throws Exception {
        try (ServerSocket probe = new ServerSocket(0)) {
            internalPort = probe.getLocalPort();
        }
        tlsDirectory = Files.createTempDirectory("internal-server-pem-tls-");
        caCertPem = tlsDirectory.resolve("ca.crt");
        untrustedCaCertPem = tlsDirectory.resolve("untrusted-ca.crt");
        serverCertPem = tlsDirectory.resolve("tls.crt");
        serverKeyPem = tlsDirectory.resolve("tls.key");

        Path caStore = tlsDirectory.resolve("ca.p12");
        Path untrustedCaStore = tlsDirectory.resolve("untrusted-ca.p12");
        Path serverStore = tlsDirectory.resolve("server.p12");
        Path serverCsr = tlsDirectory.resolve("server.csr");

        generateCa(caStore, "ca", "CN=qwen-internal-ca,O=QwenTest");
        generateCa(untrustedCaStore, "untrusted-ca",
                "CN=qwen-untrusted-ca,O=QwenTest");
        exportPemCert(caStore, "ca", caCertPem);
        exportPemCert(untrustedCaStore, "untrusted-ca", untrustedCaCertPem);

        runKeytool(List.of(keytool(), "-genkeypair", "-alias", "server",
                "-keyalg", "RSA", "-keysize", "2048", "-validity", "2",
                "-storetype", "PKCS12", "-keystore", serverStore.toString(),
                "-storepass", PASSWORD, "-keypass", PASSWORD,
                "-dname", "CN=qwen-internal,O=QwenTest"));
        runKeytool(List.of(keytool(), "-certreq", "-alias", "server",
                "-keystore", serverStore.toString(), "-storepass", PASSWORD,
                "-file", serverCsr.toString()));
        runKeytool(List.of(keytool(), "-gencert", "-alias", "ca",
                "-keystore", caStore.toString(), "-storepass", PASSWORD,
                "-infile", serverCsr.toString(),
                "-outfile", serverCertPem.toString(), "-rfc",
                "-validity", "2",
                "-ext", "BasicConstraints:critical=ca:false",
                "-ext", "KeyUsage:critical=digitalSignature,keyEncipherment",
                "-ext", "ExtendedKeyUsage=serverAuth",
                "-ext", "SAN=ip:127.0.0.1,dns:localhost"));

        RSAPrivateCrtKey privateKey = loadRsaPrivateKey(serverStore, "server");
        Files.writeString(serverKeyPem, toPkcs1Pem(privateKey),
                StandardCharsets.US_ASCII);

        registry.add("qwen.managed-agent.internal-server.port",
                () -> internalPort);
        registry.add("qwen.managed-agent.session-store.base-url",
                () -> "https://127.0.0.1:" + internalPort);
        registry.add("spring.ssl.bundle.pem.internal.keystore.certificate",
                () -> serverCertPem.toUri().toString());
        registry.add("spring.ssl.bundle.pem.internal.keystore.private-key",
                () -> serverKeyPem.toUri().toString());
    }

    @AfterAll
    static void cleanup() throws IOException {
        if (tlsDirectory == null || !Files.exists(tlsDirectory)) {
            return;
        }
        try (var stream = Files.walk(tlsDirectory)) {
            for (Path path : stream.sorted(Comparator.reverseOrder()).toList()) {
                Files.deleteIfExists(path);
            }
        }
    }

    @Test
    void servesInternalSurfaceOverServerAuthPemTlsWithPkcs1RsaKey()
            throws Exception {
        assertThat(Files.readString(serverKeyPem, StandardCharsets.US_ASCII))
                .startsWith("-----BEGIN RSA PRIVATE KEY-----\n");

        String session = "session-" + UUID.randomUUID();
        String acquirePath = "/internal/managed-session-store/v1/sessions/"
                + session + "/writers:acquire";
        String token = credentials.issue(TENANT, WORKSPACE, session);
        String body = "{\"workspaceId\":\"" + WORKSPACE
                + "\",\"writerId\":\"writer-pem-tls\",\"leaseMillis\":60000}";

        HttpClient plain = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .build();
        HttpResponse<String> publicOk = send(plain, "http", publicPort,
                "/v1/agents/sessions", null, null);
        assertThat(publicOk.statusCode()).as(publicOk.body()).isEqualTo(200);
        assertThat(send(plain, "http", publicPort, acquirePath, token, body)
                .statusCode()).isEqualTo(404);

        try {
            HttpResponse<String> plaintextInternal = send(plain, "http",
                    internalPort, acquirePath, token, body);
            assertThat(plaintextInternal.statusCode()).isEqualTo(400);
        } catch (IOException expected) {
            assertThat(expected).isNotNull();
        }

        HttpClient trusted = httpsClientTrustingPem(caCertPem);
        HttpResponse<String> acquired = send(trusted, "https", internalPort,
                acquirePath, token, body);
        assertThat(acquired.statusCode()).as(acquired.body()).isEqualTo(200);
        assertThat(send(trusted, "https", internalPort,
                "/v1/agents/sessions", null, null).statusCode()).isEqualTo(404);

        HttpClient untrusted = httpsClientTrustingPem(untrustedCaCertPem);
        assertThatThrownBy(() -> send(untrusted, "https", internalPort,
                acquirePath, token, body))
                .isInstanceOf(SSLException.class);
    }

    private static HttpResponse<String> send(HttpClient client, String scheme,
            int port, String path, String token, String body) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(
                        URI.create(scheme + "://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(10))
                .header("X-Qwen-Tenant-Id", TENANT);
        if (token != null) {
            request.header("X-Qwen-Managed-Writer-Token", token);
        }
        if (body == null) {
            request.GET();
        } else {
            request.header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body));
        }
        return client.send(request.build(),
                HttpResponse.BodyHandlers.ofString());
    }

    private static HttpClient httpsClientTrustingPem(Path caFile)
            throws Exception {
        CertificateFactory factory = CertificateFactory.getInstance("X.509");
        Certificate caCert;
        try (InputStream input = Files.newInputStream(caFile)) {
            caCert = factory.generateCertificate(input);
        }
        KeyStore trustStore = KeyStore.getInstance(KeyStore.getDefaultType());
        trustStore.load(null, null);
        trustStore.setCertificateEntry("ca", caCert);
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(
                TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(trustStore);
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, tmf.getTrustManagers(), null);
        return HttpClient.newBuilder()
                .sslContext(context)
                .connectTimeout(Duration.ofSeconds(5))
                .build();
    }

    private static void generateCa(Path store, String alias, String dname)
            throws Exception {
        runKeytool(List.of(keytool(), "-genkeypair", "-alias", alias,
                "-keyalg", "RSA", "-keysize", "2048", "-validity", "2",
                "-storetype", "PKCS12", "-keystore", store.toString(),
                "-storepass", PASSWORD, "-keypass", PASSWORD,
                "-dname", dname,
                "-ext", "BasicConstraints:critical=ca:true",
                "-ext", "KeyUsage:critical=keyCertSign,cRLSign"));
    }

    private static void exportPemCert(Path store, String alias, Path cert)
            throws Exception {
        runKeytool(List.of(keytool(), "-exportcert", "-rfc", "-alias", alias,
                "-keystore", store.toString(), "-storepass", PASSWORD,
                "-file", cert.toString()));
    }

    private static RSAPrivateCrtKey loadRsaPrivateKey(Path storePath,
            String alias) throws Exception {
        KeyStore store = KeyStore.getInstance("PKCS12");
        try (InputStream input = Files.newInputStream(storePath)) {
            store.load(input, PASSWORD.toCharArray());
        }
        return (RSAPrivateCrtKey) store.getKey(alias, PASSWORD.toCharArray());
    }

    private static String toPkcs1Pem(RSAPrivateCrtKey key) throws IOException {
        ByteArrayOutputStream fields = new ByteArrayOutputStream();
        writeDerInteger(fields, BigInteger.ZERO);
        writeDerInteger(fields, key.getModulus());
        writeDerInteger(fields, key.getPublicExponent());
        writeDerInteger(fields, key.getPrivateExponent());
        writeDerInteger(fields, key.getPrimeP());
        writeDerInteger(fields, key.getPrimeQ());
        writeDerInteger(fields, key.getPrimeExponentP());
        writeDerInteger(fields, key.getPrimeExponentQ());
        writeDerInteger(fields, key.getCrtCoefficient());
        ByteArrayOutputStream sequence = new ByteArrayOutputStream();
        sequence.write(0x30);
        byte[] content = fields.toByteArray();
        writeDerLength(sequence, content.length);
        sequence.write(content);
        String body = Base64.getMimeEncoder(64, new byte[] {'\n'})
                .encodeToString(sequence.toByteArray());
        return "-----BEGIN RSA PRIVATE KEY-----\n" + body
                + "\n-----END RSA PRIVATE KEY-----\n";
    }

    private static void writeDerInteger(ByteArrayOutputStream out,
            BigInteger value) throws IOException {
        byte[] bytes = value.toByteArray();
        out.write(0x02);
        writeDerLength(out, bytes.length);
        out.write(bytes);
    }

    private static void writeDerLength(ByteArrayOutputStream out, int length) {
        if (length < 0x80) {
            out.write(length);
        } else if (length <= 0xff) {
            out.write(0x81);
            out.write(length);
        } else {
            out.write(0x82);
            out.write((length >> 8) & 0xff);
            out.write(length & 0xff);
        }
    }

    private static String keytool() {
        return Path.of(System.getProperty("java.home"), "bin", "keytool")
                .toString();
    }

    private static void runKeytool(List<String> command) throws Exception {
        Process process = new ProcessBuilder(command)
                .redirectErrorStream(true)
                .start();
        String output = new String(process.getInputStream().readAllBytes(),
                StandardCharsets.UTF_8);
        int code = process.waitFor();
        if (code != 0) {
            throw new IllegalStateException(
                    "keytool exited with " + code + ": " + output);
        }
    }
}
