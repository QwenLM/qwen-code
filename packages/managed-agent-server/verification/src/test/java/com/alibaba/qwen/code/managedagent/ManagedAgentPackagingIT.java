package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.jar.JarFile;
import java.util.jar.JarInputStream;
import java.util.jar.Manifest;
import java.util.zip.ZipFile;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedAgentPackagingIT {
    private static final String AOT_INITIALIZER_CLASS =
            "com/alibaba/qwen/code/managedagent/ManagedAgentServerApplication__ApplicationContextInitializer.class";
    private static final long MINIMUM_SLIM_SAVINGS_BYTES = 35L * 1024L * 1024L;
    private static final List<String> CLOUD_ONLY_LIB_PREFIXES = List.of(
            "rocketmq-client-java-",
            "aliyun-sdk-oss-",
            "aliyun-java-sdk-",
            "aliyun-java-core-",
            "bcprov-",
            "httpclient-",
            "httpcore-",
            "jaxb-",
            "jakarta.xml.bind-api-",
            "jdom2-",
            "dom4j-",
            "jettison-",
            "gson-",
            "opentracing-",
            "qwen-managed-agent-runtime-ssh-",
            "qwen-managed-agent-runtime-static-");

    @TempDir
    Path directory;

    @Test
    void standaloneArtifactsIncludeConfigurationWhileLibraryDoesNot() throws Exception {
        String prefix = System.getProperty("managed.artifact.directory") + "/qwen-managed-agent-server-" + System.getProperty("managed.artifact.version");
        try (var library = new ZipFile(Path.of(prefix + ".jar").toFile())) {
            assertThat(library.getEntry("application.yml")).isNull();
            assertThat(library.getEntry("application-managed-local.yml")).isNull();
            assertThat(library.getEntry(AOT_INITIALIZER_CLASS)).isNull();
            assertThat(library.stream().map(entry -> entry.getName()))
                    .as("library JAR must not contain Spring AOT or native-image artifacts")
                    .noneMatch(name -> name.startsWith("META-INF/native-image/")
                            || name.contains("$$SpringCGLIB$$"));
        }
        for (String classifier : List.of("exec")) {
            try (var executable = new ZipFile(Path.of(prefix + "-" + classifier + ".jar").toFile())) {
                assertThat(executable.getEntry("BOOT-INF/classes/application.yml")).as(classifier).isNotNull();
                assertThat(executable.getEntry("BOOT-INF/classes/application-managed-local.yml")).as(classifier).isNotNull();
                assertThat(executable.getEntry("META-INF/spring-configuration-metadata.json")).as(classifier).isNotNull();
                assertThat(executable.stream().map(entry -> entry.getName()))
                        .as(classifier + " runtime libraries")
                        .noneMatch(name -> name.startsWith("BOOT-INF/lib/lombok-"));
                boolean expectAot = Boolean.parseBoolean(
                        System.getProperty("managed.artifact.expectAot", "false"));
                assertAotPackaging(executable, expectAot);
            }
        }
    }

    @Test
    void defaultExecutableIncludesAllBackendRegistrations() throws Exception {
        Path jar = Path.of(System.getProperty("managed.artifact.directory"), "qwen-managed-agent-server-"
                + System.getProperty("managed.artifact.version") + "-exec.jar");
        try (var executable = new ZipFile(jar.toFile())) {
            Set<String> libs = bootInfLibNames(executable);
            assertThat(libs).anyMatch(name -> name.startsWith("rocketmq-client-java-"));
            assertThat(libs).anyMatch(name -> name.startsWith("aliyun-sdk-oss-"));
            assertThat(libs).anyMatch(name -> name.startsWith("bcprov-"));
            for (var backend : Map.of("external", "external.ExternalRuntimeProviderFactory",
                    "local", "local.LocalRuntimeProviderFactory",
                    "ssh", "ssh.SshRuntimeProviderFactory", "static", "staticruntime.StaticRuntimeProviderFactory").entrySet()) {
                var entry = executable.getEntry("BOOT-INF/lib/qwen-managed-agent-runtime-" + backend.getKey() + "-"
                        + System.getProperty("managed.artifact.version") + ".jar");
                assertThat(entry).as(backend.getKey()).isNotNull();
                String registration = null;
                try (var nested = new JarInputStream(executable.getInputStream(entry))) {
                    java.util.jar.JarEntry resource;
                    while ((resource = nested.getNextJarEntry()) != null) {
                        if (resource.getName().equals("META-INF/services/com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory")) {
                            registration = new String(nested.readAllBytes(), StandardCharsets.UTF_8).trim();
                        }
                    }
                }
                assertThat(registration).as(backend.getKey()).isEqualTo("com.alibaba.qwen.code.runtimebroker.provisioning." + backend.getValue());
            }
        }
    }

    @Test
    void slimLocalExecutableOmitsCloudAdaptersAndPreservesLocalCapabilities() throws Exception {
        String version = System.getProperty("managed.artifact.version");
        Path cloudJar = Path.of(System.getProperty("managed.artifact.directory"),
                "qwen-managed-agent-server-" + version + "-exec.jar");
        Path localDir = Path.of(System.getProperty("managed.local.artifact.directory"));
        Path localPlainJar = localDir.resolve("qwen-managed-agent-server-local-" + version + ".jar");
        Path localExecJar = localDir.resolve("qwen-managed-agent-server-local-" + version + "-exec.jar");

        try (var plain = new ZipFile(localPlainJar.toFile())) {
            assertThat(plain.getEntry("application.yml")).isNull();
            assertThat(plain.getEntry("application-managed-local.yml")).isNull();
            assertThat(plain.getEntry(AOT_INITIALIZER_CLASS)).isNull();
            assertThat(plain.stream().map(entry -> entry.getName()))
                    .as("server-local plain JAR must not contain Spring AOT or native-image artifacts")
                    .noneMatch(name -> name.startsWith("META-INF/native-image/")
                            || name.contains("$$SpringCGLIB$$"));
        }

        Set<String> cloudLibs;
        try (var cloud = new ZipFile(cloudJar.toFile())) {
            cloudLibs = bootInfLibNames(cloud);
        }

        try (var local = new JarFile(localExecJar.toFile())) {
            var attributes = local.getManifest().getMainAttributes();
            assertThat(attributes.getValue("Main-Class"))
                    .isEqualTo("org.springframework.boot.loader.launch.JarLauncher");
            assertThat(attributes.getValue("Start-Class"))
                    .isEqualTo("com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication");
            assertThat(local.getEntry("BOOT-INF/classes/application.yml")).isNotNull();
            assertThat(local.getEntry("BOOT-INF/classes/application-managed-local.yml")).isNotNull();

            Set<String> localLibs = bootInfLibNames(local);
            for (String requiredPrefix : List.of(
                    "qwen-managed-agent-server-" + version + ".jar",
                    "qwen-managed-agent-runtime-local-" + version + ".jar",
                    "qwen-managed-agent-runtime-external-" + version + ".jar",
                    "qwen-managed-agent-adapters-" + version + ".jar",
                    "h2-",
                    "mysql-connector-j-",
                    "flyway-core-",
                    "flyway-mysql-",
                    "druid-",
                    "spring-boot-actuator-",
                    "micrometer-core-",
                    "micrometer-registry-otlp-",
                    "micrometer-tracing-bridge-otel-",
                    "opentelemetry-exporter-otlp-",
                    "spring-boot-jarmode-tools-")) {
                assertThat(localLibs).as("required local lib %s", requiredPrefix)
                        .anyMatch(name -> name.startsWith(requiredPrefix));
            }
            assertThat(runtimeProviderRegistration(local,
                    "qwen-managed-agent-runtime-external-" + version + ".jar"))
                    .as("external-workspace companion provider registration in local artifact")
                    .isEqualTo(
                            "com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalRuntimeProviderFactory");
            for (String forbiddenPrefix : CLOUD_ONLY_LIB_PREFIXES) {
                assertThat(localLibs).as("forbidden cloud lib %s", forbiddenPrefix)
                        .noneMatch(name -> name.startsWith(forbiddenPrefix));
            }
            assertThat(localLibs).noneMatch(name -> name.startsWith("lombok-"));

            String serverLibraryEntryName = "qwen-managed-agent-server-" + version + ".jar";
            var serverLibraryEntry = local.getEntry("BOOT-INF/lib/" + serverLibraryEntryName);
            assertThat(serverLibraryEntry).as("embedded server library entry").isNotNull();
            Path serverLibraryJar = Path.of(System.getProperty("managed.artifact.directory"),
                    serverLibraryEntryName);
            byte[] embeddedServerLibrary;
            try (var entryStream = local.getInputStream(serverLibraryEntry)) {
                embeddedServerLibrary = entryStream.readAllBytes();
            }
            assertThat(embeddedServerLibrary)
                    .as("embedded %s must match freshly built %s",
                            serverLibraryEntryName, serverLibraryJar.getFileName())
                    .isEqualTo(Files.readAllBytes(serverLibraryJar));

            Set<String> extraInLocal = new TreeSet<>(localLibs);
            extraInLocal.removeAll(cloudLibs);
            assertThat(extraInLocal).containsExactly(serverLibraryEntryName);

            boolean expectAot = Boolean.parseBoolean(
                    System.getProperty("managed.artifact.expectAot", "false"));
            assertAotPackaging(local, expectAot);
        }

        long cloudBytes = Files.size(cloudJar);
        long localBytes = Files.size(localExecJar);
        assertThat(cloudBytes - localBytes)
                .as("slim local JAR (%d bytes) should be at least 35 MiB smaller than cloud JAR (%d bytes)",
                        localBytes, cloudBytes)
                .isGreaterThanOrEqualTo(MINIMUM_SLIM_SAVINGS_BYTES);
    }

    @Test
    void slimLocalExecutableExtractsToolsLayoutAndBootsManagedLocalProfile() throws Exception {
        Assumptions.assumeFalse(
                System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win"),
                "managed-local owner-only POSIX directory permissions apply on Unix hosts");
        String version = System.getProperty("managed.artifact.version");
        Path localExecJar = Path.of(System.getProperty("managed.local.artifact.directory"),
                "qwen-managed-agent-server-local-" + version + "-exec.jar").toAbsolutePath();
        String javaBin = Path.of(System.getProperty("java.home"), "bin", "java").toString();

        Path extractedDir = directory.resolve("extracted");
        Path extractLog = directory.resolve("extract.log");
        Process extract = new ProcessBuilder(javaBin, "-Djarmode=tools", "-jar", localExecJar.toString(),
                "extract", "--destination", extractedDir.toString())
                .redirectErrorStream(true).redirectOutput(extractLog.toFile()).start();
        try {
            assertThat(extract.waitFor(30, TimeUnit.SECONDS)).isTrue();
            assertThat(extract.exitValue()).as(Files.readString(extractLog)).isZero();
        } finally {
            if (extract.isAlive()) {
                extract.destroyForcibly();
            }
        }
        Path extractedLib = extractedDir.resolve("lib");
        try (var libStream = Files.list(extractedLib)) {
            List<String> extractedNames = libStream.map(path -> path.getFileName().toString()).toList();
            assertThat(extractedNames).contains("qwen-managed-agent-runtime-local-" + version + ".jar");
            assertThat(extractedNames).contains("qwen-managed-agent-runtime-external-" + version + ".jar");
            for (String forbiddenPrefix : CLOUD_ONLY_LIB_PREFIXES) {
                assertThat(extractedNames).noneMatch(name -> name.startsWith(forbiddenPrefix));
            }
        }

        Path dataDir = Files.createDirectory(directory.resolve("managed-local-data"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"))).toRealPath();
        String workspaceId = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(dataDir.resolve("legacy").toString().getBytes(StandardCharsets.UTF_8))).substring(0, 16);
        Path dummyWorkerEntry = Files.writeString(directory.resolve("worker-entry.js"), "");
        int port = freeLoopbackPort();
        Path bootLog = directory.resolve("managed-local-boot.log");
        var builder = new ProcessBuilder(javaBin, "-jar", localExecJar.toString())
                .redirectErrorStream(true).redirectOutput(bootLog.toFile());
        scrubManagedEnvironment(builder.environment());
        builder.environment().putAll(Map.ofEntries(
                Map.entry("SPRING_PROFILES_ACTIVE", "managed-local"),
                Map.entry("SERVER_ADDRESS", "127.0.0.1"),
                Map.entry("SERVER_PORT", String.valueOf(port)),
                Map.entry("QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", dataDir.toString()),
                Map.entry("QWEN_MANAGED_AGENT_AUTH_MODE", "signed"),
                Map.entry("QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY", randomHex(32)),
                Map.entry("QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER", ""),
                Map.entry("QWEN_MANAGED_AGENT_LOCAL_DIRECTORY_IMPORT_ENABLED", "true"),
                Map.entry("QWEN_MANAGED_AGENT_SERVER_ADDRESS", "127.0.0.1"),
                Map.entry("QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED", "true"),
                Map.entry("QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL", "http://127.0.0.1:" + port),
                Map.entry("QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY", randomHex(32)),
                Map.entry("QWEN_MANAGED_AGENT_WORKSPACE_ID", workspaceId),
                Map.entry("QWEN_MANAGED_AGENT_HARNESS_ENABLED", "true"),
                Map.entry("QWEN_MANAGED_AGENT_HARNESS_TOKEN", randomHex(32)),
                Map.entry("QWEN_MANAGED_AGENT_CAPABILITY_DIGEST", "sha256:" + randomHex(32)),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED", "true"),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN", randomHex(32)),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_PROVISIONER", "local-process"),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS", "true"),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY", "false"),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED", "true"),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID", "managed-local-v1"),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY", randomBase64(32)),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY", dataDir.resolve("runtime").toString()),
                Map.entry("QWEN_MANAGED_AGENT_NODE_EXECUTABLE", javaBin),
                Map.entry("QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY", dummyWorkerEntry.toString())));

        Process server = builder.start();
        try {
            HttpClient client = HttpClient.newBuilder()
                    .proxy(HttpClient.Builder.NO_PROXY)
                    .connectTimeout(Duration.ofSeconds(2))
                    .build();
            HttpResponse<String> liveness = waitForLiveness(server, client, port, Duration.ofSeconds(60));
            assertThat(liveness).as("liveness response; log:\n%s", Files.readString(bootLog)).isNotNull();
            assertThat(liveness.statusCode()).isEqualTo(200);
            assertThat(liveness.body()).contains("\"status\":\"UP\"");

            // Without a Hosted Harness poller connected, readiness reports DOWN via harnessContract.
            HttpResponse<String> readiness = client.send(
                    HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/actuator/health/readiness"))
                            .timeout(Duration.ofSeconds(5)).GET().build(),
                    HttpResponse.BodyHandlers.ofString());
            assertThat(readiness.statusCode()).isEqualTo(503);
            assertThat(readiness.body()).contains("\"status\":\"DOWN\"");

            HttpResponse<String> workspaces = client.send(
                    HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/agent/web-shell/v1/workspaces/query"))
                            .timeout(Duration.ofSeconds(5))
                            .header("Content-Type", "application/json")
                            .header("X-Qwen-Tenant-Id", "local")
                            .POST(HttpRequest.BodyPublishers.ofString("{}"))
                            .build(),
                    HttpResponse.BodyHandlers.ofString());
            assertThat(workspaces.statusCode()).isEqualTo(401);

            server.destroy();
            assertThat(server.waitFor(20, TimeUnit.SECONDS)).isTrue();
            String logText = Files.readString(bootLog);
            assertThat(logText)
                    .doesNotContain("ClassNotFoundException")
                    .doesNotContain("NoClassDefFoundError")
                    .doesNotContain("TypeNotPresentException")
                    .doesNotContain(" ERROR ");
        } finally {
            if (server.isAlive()) {
                server.destroyForcibly();
                server.waitFor(10, TimeUnit.SECONDS);
            }
        }
    }

    @Test
    void operatorRecoveryReadsDocumentedEnvironment() throws Exception {
        Path jar = Path.of(System.getProperty("managed.artifact.directory") + "/qwen-managed-agent-server-" + System.getProperty("managed.artifact.version")
                + "-exec.jar").toAbsolutePath();
        Path log = directory.resolve("operator.log");
        var builder = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-Dloader.main=com.alibaba.qwen.code.managedagent.maintenance.WorkspaceRecoveryCommand",
                "-cp", jar.toString(), "org.springframework.boot.loader.launch.PropertiesLauncher", "inspect", "unused", "1")
                .redirectErrorStream(true).redirectOutput(log.toFile());
        builder.environment().put("SPRING_DATASOURCE_URL", "jdbc:h2:mem:packaging");
        builder.environment().put("SPRING_DATASOURCE_USERNAME", "sa");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_OPERATOR_RECOVERY_ENABLED", "true");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS", "true");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_PROVISIONER", "local-process");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY", directory.resolve("missing").toString());
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID", "test");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        Process process = builder.start();
        try {
            assertThat(process.waitFor(30, TimeUnit.SECONDS)).isTrue();
            assertThat(process.exitValue()).isNotZero();
            assertThat(Files.readString(log)).contains("Original Runtime state directory is unavailable");
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
            }
        }
    }

    @Test
    void managedLocalBootMatchesAotModeAndDoesNotExportDisabledTelemetry() throws Exception {
        boolean expectAot = Boolean.parseBoolean(System.getProperty("managed.artifact.expectAot", "false"));
        Path jar = Path.of(System.getProperty("managed.local.artifact.directory"),
                "qwen-managed-agent-server-local-" + System.getProperty("managed.artifact.version") + "-exec.jar")
                .toAbsolutePath();
        Path dataDir = Files.createDirectories(directory.resolve("aot-data")).toRealPath();
        if (FileSystems.getDefault().supportedFileAttributeViews().contains("posix")) {
            Files.setPosixFilePermissions(dataDir, PosixFilePermissions.fromString("rwx------"));
        }
        Path dummyWorker = directory.resolve("dummy-worker.js");
        Files.writeString(dummyWorker, "// test placeholder\n", StandardCharsets.UTF_8);
        Path log = directory.resolve("aot-boot.log");

        int serverPort;
        try (var probe = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
            serverPort = probe.getLocalPort();
        }
        var collectorHits = new AtomicInteger();
        try (var collector = new ServerSocket(0, 8, InetAddress.getLoopbackAddress())) {
            int collectorPort = collector.getLocalPort();
            Thread acceptor = new Thread(() -> {
                while (!collector.isClosed()) {
                    try (Socket socket = collector.accept()) {
                        collectorHits.incrementAndGet();
                        socket.getOutputStream().write(
                                "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                        .getBytes(StandardCharsets.US_ASCII));
                    } catch (SocketException closed) {
                        break;
                    } catch (Exception ignored) {
                        // Best-effort loopback sink for telemetry leak detection.
                    }
                }
            }, "aot-otlp-sink");
            acceptor.setDaemon(true);
            acceptor.start();

            Path legacyDir = dataDir.resolve("legacy");
            String workspaceId = HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256")
                            .digest(legacyDir.toString().getBytes(StandardCharsets.UTF_8)))
                    .substring(0, 16);
            String javaBin = Path.of(System.getProperty("java.home"), "bin", "java").toString();

            List<String> command = new ArrayList<>();
            command.add(javaBin);
            if (expectAot) {
                command.add("-Dspring.aot.enabled=true");
            }
            command.add("-jar");
            command.add(jar.toString());

            var builder = new ProcessBuilder(command)
                    .directory(dataDir.toFile())
                    .redirectErrorStream(true)
                    .redirectOutput(log.toFile());
            var env = builder.environment();
            env.keySet().removeIf(key -> {
                String canonical = key.replace(".", "").replace("_", "").replace("-", "").toUpperCase(Locale.ROOT);
                return canonical.startsWith("SPRING")
                        || canonical.startsWith("SERVER")
                        || canonical.startsWith("MANAGEMENT")
                        || canonical.startsWith("QWEN")
                        || canonical.startsWith("OTEL")
                        || canonical.equals("JAVATOOLOPTIONS")
                        || canonical.equals("JDKJAVAOPTIONS")
                        || canonical.equals("JAVAOPTIONS");
            });
            env.put("SPRING_PROFILES_ACTIVE", "managed-local");
            env.put("SERVER_ADDRESS", "127.0.0.1");
            env.put("SERVER_PORT", Integer.toString(serverPort));
            env.put("QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY", dataDir.toString());
            env.put("QWEN_MANAGED_AGENT_AUTH_MODE", "signed");
            env.put("QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
            env.put("QWEN_MANAGED_AGENT_SERVER_ADDRESS", "127.0.0.1");
            env.put("QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED", "true");
            env.put("QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL", "http://127.0.0.1:" + serverPort);
            env.put("QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY", "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210");
            env.put("QWEN_MANAGED_AGENT_WORKSPACE_ID", workspaceId);
            env.put("QWEN_MANAGED_AGENT_WORKSPACE_CWD", legacyDir.toString());
            env.put("QWEN_MANAGED_AGENT_WORKSPACE_CREATION_ROOT", dataDir.resolve("workspaces").toString());
            env.put("QWEN_MANAGED_AGENT_HARNESS_ENABLED", "true");
            env.put("QWEN_MANAGED_AGENT_HARNESS_TOKEN", "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789");
            env.put("QWEN_MANAGED_AGENT_CAPABILITY_DIGEST", "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
            env.put("QWEN_MANAGED_AGENT_WORKSPACE_FILES_ENABLED", "true");
            env.put("QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED", "true");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED", "true");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN", "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_PROVISIONER", "local-process");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS", "true");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY", "false");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED", "true");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID", "managed-local-v1");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
            env.put("QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY", dataDir.resolve("runtime").toString());
            env.put("QWEN_MANAGED_AGENT_NODE_EXECUTABLE", javaBin);
            env.put("QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY", dummyWorker.toString());
            env.put("QWEN_MANAGED_AGENT_TELEMETRY_ENABLED", "false");
            env.put("QWEN_MANAGED_AGENT_TELEMETRY_METRICS_EXPORT_ENABLED", "false");
            env.put("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:" + collectorPort);
            env.put("QWEN_MANAGED_AGENT_TELEMETRY_OTLP_ENDPOINT", "http://127.0.0.1:" + collectorPort + "/v1/traces");

            Process process = builder.start();
            try (HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build()) {
                URI livenessUri = URI.create("http://127.0.0.1:" + serverPort + "/actuator/health/liveness");
                boolean ready = false;
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
                while (System.nanoTime() < deadline && process.isAlive()) {
                    try {
                        HttpResponse<String> response = client.send(
                                HttpRequest.newBuilder(livenessUri).timeout(Duration.ofSeconds(2)).GET().build(),
                                HttpResponse.BodyHandlers.ofString());
                        if (response.statusCode() == 200) {
                            ready = true;
                            break;
                        }
                    } catch (Exception ignored) {
                        // Server still booting.
                    }
                    Thread.sleep(50);
                }
                assertThat(ready).as("server liveness; log:\n" + Files.readString(log)).isTrue();
                HttpResponse<String> readinessResponse = client.send(
                        HttpRequest.newBuilder(
                                        URI.create("http://127.0.0.1:" + serverPort + "/actuator/health/readiness"))
                                .timeout(Duration.ofSeconds(2))
                                .GET()
                                .build(),
                        HttpResponse.BodyHandlers.ofString());
                assertThat(readinessResponse.statusCode())
                        .as("readiness endpoint must be exposed (200 or 503 without harness, never 404): "
                                + readinessResponse.body())
                        .isIn(200, 503);
                assertThat(readinessResponse.body())
                        .contains("\"readinessState\"")
                        .contains("\"db\"");
                process.destroy();
                assertThat(process.waitFor(20, TimeUnit.SECONDS)).isTrue();
                String output = Files.readString(log);
                if (expectAot) {
                    assertThat(output).contains("AOT-processed");
                } else {
                    assertThat(output).doesNotContain("AOT-processed");
                }
                assertThat(collectorHits.get())
                        .as("loopback OTLP collector must receive zero requests when telemetry is disabled at runtime")
                        .isZero();
            } finally {
                if (process.isAlive()) {
                    process.destroyForcibly();
                }
            }
        }
    }

    private static void assertAotPackaging(ZipFile executable, boolean expectAot) throws IOException {
        var manifestEntry = executable.getEntry("META-INF/MANIFEST.MF");
        assertThat(manifestEntry).isNotNull();
        Manifest manifest;
        try (var in = executable.getInputStream(manifestEntry)) {
            manifest = new Manifest(in);
        }
        boolean aotDeclared = "true".equalsIgnoreCase(
                manifest.getMainAttributes().getValue("Qwen-Managed-Local-Aot"));
        assertThat(aotDeclared)
                .as("Qwen-Managed-Local-Aot manifest entry vs managed.artifact.expectAot")
                .isEqualTo(expectAot);
        var aotInitializer = executable.getEntry("BOOT-INF/classes/" + AOT_INITIALIZER_CLASS);
        if (expectAot) {
            assertThat(aotInitializer).as("AOT initializer when -Pmanaged-local-aot is active").isNotNull();
            String telemetryDefsPrefix =
                    "BOOT-INF/classes/com/alibaba/qwen/code/managedagent/config/ManagedTelemetryConfiguration__BeanDefinitions";
            assertThat(executable.getEntry(telemetryDefsPrefix + ".class"))
                    .as("outer telemetry AOT bean definitions class name anchor")
                    .isNotNull();
            for (String disabledNested : List.of("OtelTracing", "OtelMetrics", "DruidTracing", "NoiseFiltering")) {
                assertThat(executable.getEntry(telemetryDefsPrefix + "$" + disabledNested + ".class"))
                        .as("AOT build must not bake disabled telemetry config " + disabledNested)
                        .isNull();
            }
            for (String requiredHealthDefs : List.of(
                    "BOOT-INF/classes/org/springframework/boot/actuate/autoconfigure/health/HealthEndpointConfiguration__BeanDefinitions.class",
                    "BOOT-INF/classes/org/springframework/boot/actuate/autoconfigure/health/HealthEndpointWebExtensionConfiguration__BeanDefinitions.class",
                    "BOOT-INF/classes/org/springframework/boot/actuate/autoconfigure/availability/AvailabilityHealthContributorAutoConfiguration__BeanDefinitions.class",
                    "BOOT-INF/classes/org/springframework/boot/actuate/autoconfigure/jdbc/DataSourceHealthContributorAutoConfiguration__BeanDefinitions.class")) {
                assertThat(executable.getEntry(requiredHealthDefs))
                        .as("AOT build must retain Actuator health endpoint definitions: " + requiredHealthDefs)
                        .isNotNull();
            }
        } else {
            assertThat(aotInitializer).as("AOT initializer in default non-AOT build").isNull();
        }
    }

    private static Set<String> bootInfLibNames(ZipFile zip) {
        Set<String> libs = new TreeSet<>();
        zip.stream().map(entry -> entry.getName())
                .filter(name -> name.startsWith("BOOT-INF/lib/") && name.endsWith(".jar"))
                .map(name -> name.substring("BOOT-INF/lib/".length()))
                .forEach(libs::add);
        return libs;
    }

    private static String runtimeProviderRegistration(ZipFile executable, String nestedJarName)
            throws IOException {
        var entry = executable.getEntry("BOOT-INF/lib/" + nestedJarName);
        assertThat(entry).as("embedded runtime provider jar %s", nestedJarName).isNotNull();
        try (var nested = new JarInputStream(executable.getInputStream(entry))) {
            java.util.jar.JarEntry resource;
            while ((resource = nested.getNextJarEntry()) != null) {
                if (resource.getName().equals(
                        "META-INF/services/com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory")) {
                    return new String(nested.readAllBytes(), StandardCharsets.UTF_8).trim();
                }
            }
        }
        return null;
    }

    private static int freeLoopbackPort() throws IOException {
        try (var socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        }
    }

    private static void scrubManagedEnvironment(Map<String, String> env) {
        env.keySet().removeIf(key -> {
            String upper = key.toUpperCase(Locale.ROOT);
            return upper.startsWith("SPRING_")
                    || upper.startsWith("QWEN_MANAGED_AGENT_")
                    || upper.startsWith("QWEN_HOSTED_")
                    || upper.equals("QWEN_SERVER_TOKEN")
                    || upper.equals("SERVER_PORT")
                    || upper.equals("SERVER_ADDRESS")
                    || upper.equals("JAVA_TOOL_OPTIONS");
        });
    }

    private static HttpResponse<String> waitForLiveness(Process process, HttpClient client, int port,
            Duration timeout) throws Exception {
        long deadline = System.nanoTime() + timeout.toNanos();
        URI uri = URI.create("http://127.0.0.1:" + port + "/actuator/health/liveness");
        while (System.nanoTime() < deadline) {
            if (!process.isAlive()) {
                return null;
            }
            try {
                HttpResponse<String> response = client.send(
                        HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(2)).GET().build(),
                        HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() == 200) {
                    return response;
                }
            } catch (IOException ignored) {
                // Retry until Spring Boot finishes binding the listener.
            }
            Thread.sleep(200);
        }
        return null;
    }

    private static String randomHex(int bytes) {
        byte[] raw = new byte[bytes];
        new SecureRandom().nextBytes(raw);
        return HexFormat.of().formatHex(raw);
    }

    private static String randomBase64(int bytes) {
        byte[] raw = new byte[bytes];
        new SecureRandom().nextBytes(raw);
        return Base64.getEncoder().encodeToString(raw);
    }
}
