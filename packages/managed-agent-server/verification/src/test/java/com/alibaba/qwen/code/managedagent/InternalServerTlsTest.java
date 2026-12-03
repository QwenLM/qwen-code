package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.ssl.SslBundle;
import org.springframework.boot.ssl.SslBundleRegistry;
import org.springframework.boot.ssl.SslStoreBundle;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

import java.io.IOException;
import java.io.InputStream;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.time.Duration;
import java.util.Comparator;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:internal-server-tls;MODE=MySQL;"
                    + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false",
            "qwen.managed-agent.session-store.enabled=true",
            "qwen.managed-agent.session-store.binding-key=0123456789abcdef0123456789abcdef",
            "qwen.managed-agent.internal-server.address=127.0.0.1",
            "qwen.managed-agent.internal-server.ssl.bundle=internal",
            "qwen.managed-agent.internal-server.ssl.client-auth=need"
        })
class InternalServerTlsTest {
    private static final String TENANT = "tenant-tls";
    private static final String WORKSPACE = "ws-tls";
    private static final String PASSWORD = "changeit";

    private static int internalPort;
    private static Path tlsDirectory;
    private static Path server1Store;
    private static Path server2Store;
    private static Path serverTrustStore;
    private static Path clientStore;
    private static Path clientTrust1Store;
    private static Path clientTrust2Store;

    @LocalServerPort private int publicPort;
    @Autowired private WriterCredentialPolicy credentials;
    @Autowired private SslBundleRegistry sslBundleRegistry;

    @DynamicPropertySource
    static void internalTlsProperties(DynamicPropertyRegistry registry)
            throws Exception {
        try (ServerSocket probe = new ServerSocket(0)) {
            internalPort = probe.getLocalPort();
        }
        tlsDirectory = Files.createTempDirectory("internal-server-tls-test-");
        server1Store = tlsDirectory.resolve("server1.p12");
        server2Store = tlsDirectory.resolve("server2.p12");
        serverTrustStore = tlsDirectory.resolve("server-trust.p12");
        clientStore = tlsDirectory.resolve("client.p12");
        clientTrust1Store = tlsDirectory.resolve("client-trust1.p12");
        clientTrust2Store = tlsDirectory.resolve("client-trust2.p12");

        generateKeyPair(server1Store, "server1",
                "CN=server1,O=QwenTest", "SAN=ip:127.0.0.1,dns:localhost");
        generateKeyPair(server2Store, "server2",
                "CN=server2,O=QwenTest", "SAN=ip:127.0.0.1,dns:localhost");
        generateKeyPair(clientStore, "client",
                "CN=client,O=QwenTest", null);

        Path server1Cert = tlsDirectory.resolve("server1.cer");
        Path server2Cert = tlsDirectory.resolve("server2.cer");
        Path clientCert = tlsDirectory.resolve("client.cer");
        exportCert(server1Store, "server1", server1Cert);
        exportCert(server2Store, "server2", server2Cert);
        exportCert(clientStore, "client", clientCert);

        importCert(clientTrust1Store, "server1", server1Cert);
        importCert(clientTrust2Store, "server2", server2Cert);
        importCert(serverTrustStore, "client", clientCert);

        registry.add("qwen.managed-agent.internal-server.port",
                () -> internalPort);
        registry.add("qwen.managed-agent.session-store.base-url",
                () -> "https://127.0.0.1:" + internalPort);
        registry.add("spring.ssl.bundle.jks.internal.keystore.location",
                () -> server1Store.toUri().toString());
        registry.add("spring.ssl.bundle.jks.internal.keystore.password",
                () -> PASSWORD);
        registry.add("spring.ssl.bundle.jks.internal.keystore.type",
                () -> "PKCS12");
        registry.add("spring.ssl.bundle.jks.internal.truststore.location",
                () -> serverTrustStore.toUri().toString());
        registry.add("spring.ssl.bundle.jks.internal.truststore.password",
                () -> PASSWORD);
        registry.add("spring.ssl.bundle.jks.internal.truststore.type",
                () -> "PKCS12");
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
    void servesInternalSurfaceOverMutualTlsAndHotReloadsCertificates()
            throws Exception {
        String session = "session-" + UUID.randomUUID();
        String acquirePath = "/internal/managed-session-store/v1/sessions/"
                + session + "/writers:acquire";
        String token = credentials.issue(TENANT, WORKSPACE, session);
        String body = "{\"workspaceId\":\"" + WORKSPACE
                + "\",\"writerId\":\"writer-tls\",\"leaseMillis\":60000}";

        // Public connector remains plaintext HTTP and keeps internal routes isolated.
        HttpClient plain = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .build();
        HttpResponse<String> publicOk = send(plain, "http", publicPort,
                "/v1/agents/sessions", null, null);
        assertThat(publicOk.statusCode()).as(publicOk.body()).isEqualTo(200);
        assertThat(send(plain, "http", publicPort, acquirePath, token, body)
                .statusCode()).isEqualTo(404);

        // Plaintext HTTP against the TLS internal port never succeeds.
        try {
            HttpResponse<String> plaintextInternal = send(plain, "http",
                    internalPort, acquirePath, token, body);
            assertThat(plaintextInternal.statusCode()).isEqualTo(400);
        } catch (IOException expected) {
            assertThat(expected).isNotNull();
        }

        // TLS without a client certificate is refused because client-auth=need.
        HttpClient serverOnlyClient = httpsClient(null, clientTrust1Store);
        assertThatThrownBy(() -> send(serverOnlyClient, "https", internalPort,
                acquirePath, token, body))
                .isInstanceOf(IOException.class);

        // Mutual TLS with the trusted client certificate succeeds on internal routes
        // and still hides public routes on the internal port.
        HttpClient mtlsServer1 = httpsClient(clientStore, clientTrust1Store);
        HttpResponse<String> acquired = send(mtlsServer1, "https", internalPort,
                acquirePath, token, body);
        assertThat(acquired.statusCode()).as(acquired.body()).isEqualTo(200);
        HttpResponse<String> selfMinted = send(mtlsServer1, "https",
                internalPort,
                "/internal/managed-session-store/v1/sessions/"
                        + UUID.randomUUID() + "/writers:acquire",
                "self-minted-token-self-minted-token-0", body);
        assertThat(selfMinted.statusCode()).as(selfMinted.body())
                .isEqualTo(403);
        assertThat(selfMinted.body()).contains("writer_credential_invalid");
        assertThat(send(mtlsServer1, "https", internalPort,
                "/v1/agents/sessions", null, null).statusCode()).isEqualTo(404);

        // Hot-reloading the SSL bundle swaps the live Tomcat certificate in place.
        sslBundleRegistry.updateBundle("internal", SslBundle.of(
                SslStoreBundle.of(loadStore(server2Store), PASSWORD,
                        loadStore(serverTrustStore))));

        HttpClient freshTrust2 = httpsClient(clientStore, clientTrust2Store);
        String rotatedSession = "session-" + UUID.randomUUID();
        String rotatedAcquire = "/internal/managed-session-store/v1/sessions/"
                + rotatedSession + "/writers:acquire";
        String rotatedToken = credentials.issue(TENANT, WORKSPACE,
                rotatedSession);
        HttpResponse<String> rotatedOk = send(freshTrust2, "https",
                internalPort, rotatedAcquire, rotatedToken, body);
        assertThat(rotatedOk.statusCode()).as(rotatedOk.body()).isEqualTo(200);

        HttpClient freshTrust1 = httpsClient(clientStore, clientTrust1Store);
        assertThatThrownBy(() -> send(freshTrust1, "https", internalPort,
                rotatedAcquire, rotatedToken, body))
                .isInstanceOf(IOException.class);

        HttpClient noClientCertAfterReload = httpsClient(null,
                clientTrust2Store);
        assertThatThrownBy(() -> send(noClientCertAfterReload, "https",
                internalPort, rotatedAcquire, rotatedToken, body))
                .isInstanceOf(IOException.class);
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

    private static HttpClient httpsClient(Path keyStorePath,
            Path trustStorePath) throws Exception {
        KeyManagerFactory kmf = null;
        if (keyStorePath != null) {
            kmf = KeyManagerFactory.getInstance(
                    KeyManagerFactory.getDefaultAlgorithm());
            kmf.init(loadStore(keyStorePath), PASSWORD.toCharArray());
        }
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(
                TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(loadStore(trustStorePath));
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(kmf == null ? null : kmf.getKeyManagers(),
                tmf.getTrustManagers(), null);
        return HttpClient.newBuilder()
                .sslContext(context)
                .connectTimeout(Duration.ofSeconds(5))
                .build();
    }

    private static KeyStore loadStore(Path path) throws Exception {
        KeyStore store = KeyStore.getInstance("PKCS12");
        try (InputStream input = Files.newInputStream(path)) {
            store.load(input, PASSWORD.toCharArray());
        }
        return store;
    }

    private static void generateKeyPair(Path store, String alias, String dname,
            String sanExt) throws Exception {
        var command = new java.util.ArrayList<>(List.of(
                keytool(), "-genkeypair", "-alias", alias,
                "-keyalg", "RSA", "-keysize", "2048", "-validity", "2",
                "-storetype", "PKCS12", "-keystore", store.toString(),
                "-storepass", PASSWORD, "-keypass", PASSWORD,
                "-dname", dname));
        if (sanExt != null) {
            command.add("-ext");
            command.add(sanExt);
        }
        runKeytool(command);
    }

    private static void exportCert(Path store, String alias, Path cert)
            throws Exception {
        runKeytool(List.of(keytool(), "-exportcert", "-alias", alias,
                "-keystore", store.toString(), "-storepass", PASSWORD,
                "-file", cert.toString()));
    }

    private static void importCert(Path trustStore, String alias, Path cert)
            throws Exception {
        runKeytool(List.of(keytool(), "-importcert", "-noprompt",
                "-alias", alias, "-storetype", "PKCS12",
                "-keystore", trustStore.toString(), "-storepass", PASSWORD,
                "-file", cert.toString()));
    }

    private static String keytool() {
        return Path.of(System.getProperty("java.home"), "bin", "keytool")
                .toString();
    }

    private static void runKeytool(List<String> command) throws Exception {
        Process process = new ProcessBuilder(command)
                .redirectErrorStream(true)
                .start();
        String output = new String(process.getInputStream().readAllBytes());
        int code = process.waitFor();
        if (code != 0) {
            throw new IllegalStateException(
                    "keytool exited with " + code + ": " + output);
        }
    }
}
