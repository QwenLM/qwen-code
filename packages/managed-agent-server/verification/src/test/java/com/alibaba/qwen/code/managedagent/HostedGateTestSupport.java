package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.DaemonEvent;
import com.alibaba.qwen.code.daemon.HarnessEventStream;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.StreamHarnessEvents;
import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.ImportMetadata;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Target;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionPackageService;
import com.alibaba.qwen.code.managedagent.harness.HarnessPoolConnector;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.managedagent.session.HarnessWorkPoll;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.DispatcherType;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.core.Ordered;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.util.ReflectionUtils;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.lang.reflect.Field;
import java.net.BindException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.Principal;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.IntSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// #14147: the helpers the hosted gate probes and ITs used to carry as
// per-class private copies (the FG6e/FG8/FG10a rounds; see
// docs/design/2026-10-17-hosted-gate-shared-helpers.md). Per-letter
// mechanics — the relay's loop control, the fault arms, the case
// choreography — stay in the letters; only the byte-identical machinery
// lives here.
public final class HostedGateTestSupport {
    static final String PULL_BINDING_KEY = "0123456789abcdef0123456789abcdef";
    private static final ObjectMapper JSON = new ObjectMapper();

    static List<JsonNode> comparablePublicEvents(List<JsonNode> events) {
        var ids = new HashMap<String, Integer>();
        return events.stream().map(event -> {
            var copy = (ObjectNode) event.deepCopy();
            copy.remove(List.of("sequence", "created_at", "event_id"));
            normalizeEventIds(copy, List.of("session_id", "turn_id", "item_id", "content_part_id"), ids);
            if (copy.get("data") instanceof ObjectNode data) {
                data.remove("sourceSequence");
                normalizeEventIds(data, List.of("sessionId", "turnId", "itemId", "contentPartId", "actionId", "operationId"), ids);
            }
            return (JsonNode) copy;
        }).toList();
    }

    private static void normalizeEventIds(ObjectNode event, List<String> keys, Map<String, Integer> ids) {
        for (String key : keys) {
            if (event.path(key).isTextual()) {
                event.put(key, ids.computeIfAbsent(event.path(key).textValue(), id -> ids.size() + 1));
            }
        }
    }

    // Bounds of reservePort's window: below the default ephemeral ranges of
    // Linux (32768-60999) and macOS (49152-65535).
    static final int PORT_FLOOR = 20_000;
    static final int PORT_CEILING = 28_000;

    // Every consumer binds this address, so the probes do too.
    private static final String LOOPBACK = "127.0.0.1";

    // One counter for the fork. Two forks on one host can walk overlapping
    // numbers; the random start makes it unlikely that both hand out the same
    // one at the same moment, and the probe skips one already listening.
    private static final AtomicInteger NEXT_PORT = new AtomicInteger(PORT_FLOOR
            + ThreadLocalRandom.current().nextInt(PORT_CEILING - PORT_FLOOR));

    // The window helps only while it lies below the host's ephemeral range.
    // Linux publishes that range; a host tuned to start it lower falls back
    // to kernel-chosen ports.
    private static final boolean WINDOW_BELOW_EPHEMERAL = windowBelow(ephemeralFloor(
            Path.of("/proc/sys/net/ipv4/ip_local_port_range")));
    private static final AtomicBoolean FALLBACK_REPORTED = new AtomicBoolean();
    private static final Set<Integer> KERNEL_PORTS = ConcurrentHashMap.newKeySet();

    private HostedGateTestSupport() {
    }

    // A Hosted IT advertises ports before the process that binds them is up:
    // Spring and the Harness each need the other's address at boot. Probing
    // with port 0 and closing the socket leaves the number in the kernel's
    // ephemeral range, where the kernel can hand it straight back out -- to
    // the local end of an outgoing connection, or to anyone else binding
    // port 0 -- before its owner binds it. The boot then fails with "Address
    // already in use". Below the ephemeral range the kernel never picks a
    // port on its own, so only a bind by number can take one, and the counter
    // gives no number to two reservations in the fork until it wraps after
    // 8000. The probe skips a number some process already listens on at
    // 127.0.0.1, where consumers bind, or on Linux at the wildcard address.
    // On a host whose ephemeral range starts below the window's ceiling, the
    // numbers come from the kernel as they used to, still never one handed
    // out before in the fork.
    static int reservePort() {
        if (WINDOW_BELOW_EPHEMERAL) {
            return reservePort(NEXT_PORT);
        }
        if (FALLBACK_REPORTED.compareAndSet(false, true)) {
            System.err.println("reservePort: this host's ephemeral port range"
                    + " starts below " + PORT_CEILING + ", so reserved ports"
                    + " come from the kernel and can be taken before their"
                    + " owner binds them");
        }
        return kernelPort(KERNEL_PORTS, HostedGateTestSupport::kernelChosenPort);
    }

    static int reservePort(AtomicInteger next) {
        BindException last = null;
        for (int attempt = 0; attempt < PORT_CEILING - PORT_FLOOR; attempt++) {
            int candidate = next.getAndUpdate(HostedGateTestSupport::followingPort);
            try (ServerSocket probe = new ServerSocket()) {
                probe.bind(new InetSocketAddress(LOOPBACK, candidate));
                return candidate;
            } catch (BindException occupied) {
                // Bound by a process outside this counter; try the next one.
                last = occupied;
            } catch (IOException error) {
                throw new UncheckedIOException(error);
            }
        }
        throw new IllegalStateException("No free loopback port in ["
                + PORT_FLOOR + ", " + PORT_CEILING + ")", last);
    }

    static int followingPort(int port) {
        return port + 1 >= PORT_CEILING ? PORT_FLOOR : port + 1;
    }

    // The kernel can return a number it returned a moment ago once that
    // probe has closed; skip any number already handed out in the fork.
    static int kernelPort(Set<Integer> handedOut, IntSupplier kernel) {
        for (int attempt = 0; attempt < 1000; attempt++) {
            int port = kernel.getAsInt();
            if (handedOut.add(port)) {
                return port;
            }
        }
        throw new IllegalStateException("The kernel kept returning reserved ports");
    }

    private static int kernelChosenPort() {
        try (ServerSocket probe = new ServerSocket()) {
            probe.bind(new InetSocketAddress(LOOPBACK, 0));
            return probe.getLocalPort();
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    static boolean windowBelow(int ephemeralFloor) {
        return ephemeralFloor >= PORT_CEILING;
    }

    // The low bound of a Linux ip_local_port_range file, or MAX_VALUE where
    // there is none to read. Integer sysctls answer only a read at offset 0,
    // and Files.readString starts a size-0 file with a one-byte read, so read
    // with a buffer that takes the whole line at once.
    static int ephemeralFloor(Path range) {
        try (InputStream in = Files.newInputStream(range)) {
            String text = new String(in.readAllBytes(), StandardCharsets.US_ASCII);
            return Integer.parseInt(text.trim().split("\\s+")[0]);
        } catch (IOException | NumberFormatException unreadable) {
            return Integer.MAX_VALUE;
        }
    }

    // Something can still bind a reserved number between the probe and the
    // application's own bind: a process outside the fork, or, on a host that
    // takes the kernel fallback, anything binding port 0 or connecting out.
    // Retry such a boot with fresh ports a bounded number of times; a bind
    // conflict is the only retried failure.
    static ConfigurableApplicationContext bootWithFreshPorts(Runnable probe,
            java.util.function.Supplier<ConfigurableApplicationContext> boot) {
        for (int attempt = 1; ; attempt++) {
            probe.run();
            try {
                return boot.get();
            } catch (RuntimeException error) {
                if (attempt == 3 || !bindConflict(error)) {
                    throw error;
                }
            }
        }
    }

    private static boolean bindConflict(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof java.net.BindException) {
                return true;
            }
        }
        return false;
    }

    static String quote(String text) {
        return "'" + text.replace("'", "'\"'\"'") + "'";
    }

    static String camel(String key) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < key.length(); i++) {
            char c = key.charAt(i);
            if (c == '_' && i + 1 < key.length()) {
                out.append(Character.toUpperCase(key.charAt(++i)));
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }

    /** The Session stream's committed public events, in sequence. */
    static List<Map<String, Object>> sessionLedger(JdbcTemplate jdbc,
            String tenant, String session) {
        return jdbc.queryForList("SELECT schema_version, projection_version,"
                + " sequence_id, CAST(event_id AS CHAR) AS event_id,"
                + " CAST(session_id AS CHAR) AS session_id,"
                + " CAST(turn_id AS CHAR) AS turn_id,"
                + " CAST(item_id AS CHAR) AS item_id,"
                + " CAST(content_part_id AS CHAR) AS content_part_id,"
                + " event_type, gmt_create, data_json, is_terminal"
                + " FROM ma_public_event WHERE tenant_id = ? AND"
                + " session_id = ? AND stream_kind = 'SESSION' AND"
                + " stream_id = '' ORDER BY sequence_id", tenant, session);
    }

    /**
     * One ledger row exactly as the surface serves it: snake_case and seconds
     * publicly, camelCase and milliseconds on the WebShell, nulls omitted.
     */
    static JsonNode servedEvent(Map<String, Object> row, String surface)
            throws IOException {
        boolean web = "webshell".equals(surface);
        Object created = row.get("gmt_create");
        long millis = created instanceof Timestamp stamp
                ? stamp.getTime()
                : ((Number) created).longValue();
        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("schema_version", row.get("schema_version"));
        fields.put("projection_version", row.get("projection_version"));
        fields.put("sequence", row.get("sequence_id"));
        fields.put("event_id", row.get("event_id"));
        fields.put("session_id", row.get("session_id"));
        fields.put("turn_id", row.get("turn_id"));
        fields.put("item_id", row.get("item_id"));
        fields.put("content_part_id", row.get("content_part_id"));
        fields.put("type", row.get("event_type"));
        fields.put("created_at", web ? millis : millis / 1000);
        fields.put("data", JSON.readTree(row.get("data_json").toString()));
        Object terminal = row.get("is_terminal");
        fields.put("terminal", terminal instanceof Boolean flag ? flag
                : ((Number) terminal).intValue() != 0);
        ObjectNode node = JSON.createObjectNode();
        fields.forEach((key, value) -> {
            if (value != null) {
                node.set(web ? camel(key) : key, JSON.valueToTree(value));
            }
        });
        return JSON.readTree(JSON.writeValueAsString(node));
    }

    static List<JsonNode> evidenceEvents(Path evidence, String kind)
            throws IOException {
        if (!Files.exists(evidence)) {
            return List.of();
        }
        List<JsonNode> result = new ArrayList<>();
        for (String line : Files.readAllLines(evidence)) {
            JsonNode event = JSON.readTree(line);
            if (kind.equals(event.path("event").asText())) {
                result.add(event);
            }
        }
        return result;
    }

    static String turnStatus(JdbcTemplate jdbc, String tenant, String session,
            String turn) {
        return jdbc.queryForObject("SELECT status FROM ma_turn WHERE"
                + " tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, turn);
    }

    // Keep a newly admitted close invisible until the fixture owns its claim.
    static OperationRecord admitAndClaimClose(TransactionTemplate transactions,
            ManagedAgentStore store, String tenant, String sessionId,
            String key, String owner) {
        return transactions.execute(ignored -> {
            var admission = store.beginWorkspaceLifecycle(tenant, sessionId,
                    OperationKind.CLOSE, "actor", DigestUtils.sha256Hex("actor"),
                    key, "sha256:" + DigestUtils.sha256Hex(key), true, 2);
            return store.claimOperation(tenant, sessionId,
                    admission.operation().operationId(), owner,
                    Duration.ofMinutes(10)).orElseThrow();
        });
    }

    // The tenant-pinned authentication filter (FG6e's and FG8's probes
    // carried it verbatim apart from the fixture name;
    // HostedPublicWorkspaceIT's header-driven variant is a different
    // mechanism — per-request actor — and stays there).
    static FilterRegistrationBean<Filter> authentication(String tenant,
            String fixtureName) {
        AuthenticatedTenantActor actor = new AuthenticatedTenantActor() {
            public String tenantId() {
                return tenant;
            }

            public String actorId() {
                return "actor";
            }

            public String getName() {
                return fixtureName;
            }
        };
        FilterRegistrationBean<Filter> registration =
                new FilterRegistrationBean<>((request, response, chain) ->
                        chain.doFilter(new HttpServletRequestWrapper(
                                (HttpServletRequest) request) {
                            @Override
                            public Principal getUserPrincipal() {
                                return actor;
                            }
                        }, response));
        registration.setOrder(Ordered.HIGHEST_PRECEDENCE);
        registration.setAsyncSupported(true);
        registration.setDispatcherTypes(DispatcherType.REQUEST,
                DispatcherType.ASYNC);
        registration.addUrlPatterns("/v1/agents/*",
                "/api/agent/web-shell/v1/*");
        return registration;
    }

    // The relay's shared mechanics: the fixture-tokened client, the boot-id
    // capability check, the parseSession reflection bridge, and the event
    // stream built from the Session's own resume cursors. The probes keep
    // the loop control (FG6e's terminal latch, FG8's stop-and-close).
    record RelayStream(HostedHarnessClient client, HarnessSessionRef ref,
            HarnessEventStream stream) implements AutoCloseable {
        @Override
        public void close() throws Exception {
            // Multi-resource semantics, preserved from the probes' nested
            // try-with-resources: a failing stream close (a
            // DaemonTransportException from the underlying input) must
            // still close the client, or its scheduler, heartbeat and
            // HTTP executors never shut down.
            try {
                stream.close();
            } finally {
                client.close();
            }
        }
    }

    static RelayStream openRelayStream(JsonNode request, String sessionId,
            String parseDescription) {
        var client = HostedHarnessClient.builder()
                .baseUri(URI.create(request.path("baseUrl").asText()))
                .bearerToken("hosted-process-fixture-token")
                .capabilityDigest("sha256:" + "a".repeat(64)).build();
        try {
            assertThat(client.capabilities().getBootId())
                    .isEqualTo(request.path("bootId").asText());
            HarnessSessionRef ref = ReflectionTestUtils.invokeMethod(client,
                    "parseSession", request.path("created").toString(),
                    sessionId, parseDescription);
            var stream = client.streamEvents(StreamHarnessEvents.builder()
                    .session(ref).lastEventId(ref.getHarnessLastEventId())
                    .eventEpoch(ref.getHarnessEventEpoch()).build());
            return new RelayStream(client, ref, stream);
        } catch (Throwable error) {
            try {
                client.close();
            } catch (Throwable closeError) {
                error.addSuppressed(closeError);
            }
            throw error;
        }
    }

    static ProjectedEvent projectEvent(HarnessEventProjector projector,
            DaemonEvent event, String turnId) {
        return projector.project(
                new SourceEvent(event.getId(), event.getType(),
                        event.getData(), event.getPromptId(),
                        event.getMetadata()),
                turnId);
    }

    // The append with the relay's idempotency key shape. Returns the key.
    static String appendProjected(ManagedAgentStore store, String tenant,
            String sessionId, RelayStream relay, DaemonEvent event,
            ProjectedEvent projected, String turnId) {
        String key = relay.ref().getHarnessBootId() + ":"
                + relay.stream().getEventEpoch() + ":" + event.getId();
        store.appendPublicEventIfAbsent(tenant, sessionId, turnId,
                projected.type(), projected.data(), projected.terminal(),
                key);
        return key;
    }

    /** Creates a cgroup for the extensions of one test, which Linux needs. */
    static Path createCgroup(String name) throws IOException {
        String delegated = System.getenv("QWEN_MANAGED_HOOK_CGROUP_ROOT");
        assertThat(delegated).as("Run Maven inside a delegated Linux cgroup v2 subtree").isNotBlank();
        return Files.createDirectory(Path.of(delegated).resolve(name + "-" + UUID.randomUUID()));
    }

    static void removeCgroup(Path cgroup) throws IOException {
        Files.writeString(cgroup.resolve("cgroup.kill"), "1");
        await().atMost(Duration.ofSeconds(10)).until(() -> Files.readAllLines(
                cgroup.resolve("cgroup.events")).contains("populated 0"));
        try (var entries = Files.walk(cgroup)) {
            for (Path entry : entries.filter(Files::isDirectory).sorted(Comparator.reverseOrder()).toList()) {
                Files.delete(entry);
            }
        }
    }

    /** Serves the links through which a Harness fetches a package that it prepares. The caller stops the server. */
    static HttpServer servePackageLinks(ConfigurableApplicationContext spring) throws IOException {
        Map<String, byte[]> linkObjects = new ConcurrentHashMap<>();
        HttpServer linkServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        linkServer.createContext("/", exchange -> {
            try (exchange) {
                String key = exchange.getRequestURI().getRawPath().replaceFirst("^/", "");
                if ("GET".equals(exchange.getRequestMethod())) {
                    byte[] data = linkObjects.get(key);
                    if (data == null) {
                        exchange.sendResponseHeaders(404, -1);
                        return;
                    }
                    exchange.getResponseHeaders().set("Content-Type", "application/octet-stream");
                    exchange.sendResponseHeaders(200, data.length);
                    exchange.getResponseBody().write(data);
                } else if ("PUT".equals(exchange.getRequestMethod())) {
                    byte[] data = exchange.getRequestBody().readAllBytes();
                    linkObjects.put(key, data);
                    exchange.sendResponseHeaders(200, -1);
                } else {
                    exchange.sendResponseHeaders(405, -1);
                }
            }
        });
        int linkPort = linkServer.getAddress().getPort();
        var linkStore = new ToolPublicationObjectStore() {
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                linkObjects.putIfAbsent(key, bytes);
            }

            @Override
            public URI presign(String key, String method, Instant expiresAt) {
                return URI.create("http://127.0.0.1:" + linkPort + "/" + key);
            }

            @Override
            public InputStream open(String key) {
                byte[] bytes = linkObjects.get(key);
                if (bytes == null) {
                    throw new IllegalStateException("Missing staged object " + key);
                }
                return new ByteArrayInputStream(bytes);
            }

            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                byte[] bytes = linkObjects.get(key);
                return new ByteArrayInputStream(bytes, (int) offset, (int) length);
            }

            @Override
            public void deleteIfPresent(String key) {
                linkObjects.remove(key);
            }

            @Override
            public void validateConfiguration() {
            }
        };
        ((HarnessPoolConnector) connectorOwning(spring.getBean(HarnessConnector.class)))
                .usePackagePreparationLinks(linkStore, 120_000L);
        spring.getBean(HarnessWorkPoll.class)
                .usePackagePreparationLinks(linkStore);
        linkServer.start();
        return linkServer;
    }

    /** Publishes the package in {@code source} through a Harness and returns the pin a new Session selects. */
    static Pin publishExtension(ConfigurableApplicationContext spring, String tenant, String workspace, Path source)
            throws Exception {
        Path archive = source.resolveSibling(source.getFileName() + ".tar.gz");
        List<String> command = new ArrayList<>(List.of("tar", "-czf", archive.toString(), "-C", source.toString()));
        try (var entries = Files.list(source)) {
            entries.map(entry -> entry.getFileName().toString()).sorted().forEach(command::add);
        }
        ProcessBuilder archiveCommand = new ProcessBuilder(command);
        archiveCommand.environment().put("COPYFILE_DISABLE", "1");
        Process tar = archiveCommand.start();
        assertThat(tar.waitFor(10, TimeUnit.SECONDS)).isTrue();
        assertThat(tar.exitValue()).isZero();
        String digest;
        try (var input = Files.newInputStream(archive)) {
            digest = DigestUtils.sha256Hex(input);
        }
        String platform = "Linux".equals(System.getProperty("os.name")) ? "linux" : "darwin";
        Map<String, Object> scope = Map.of("tenantId", tenant, "workspaceId", workspace,
                "actorKey", DigestUtils.sha256Hex("actor"));
        var envelope = new LinkedHashMap<String, Object>(scope);
        envelope.put("input", JSON.convertValue(new ImportMetadata("extension", new Target(platform, "any"), digest, 1, null),
                JSON.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, Object.class)));
        var service = spring.getBean(ManagedExtensionPackageService.class);
        HttpServer linkServer = servePackageLinks(spring);
        try {
            try (var input = Files.newInputStream(archive);
                    var prepared = spring.getBean(HarnessConnector.class).preparePackage(envelope, input)) {
                JsonNode tree = JSON.valueToTree(prepared.descriptor());
                String preparedDigest = tree.path("packageDigest").asText();
                Manifest manifest = service.decodeManifest(Base64.getUrlEncoder().withoutPadding()
                        .encodeToString(JSON.writeValueAsBytes(tree.get("manifest"))));
                var published = service.publish(tenant, "actor", workspace, null,
                        preparedDigest, source.getFileName().toString(), manifest, prepared.archive());
                assertThat(published.state()).isEqualTo("settled");
                return new Pin(published.extensionId(), published.revision(), published.packageDigest(), null);
            }
        } finally {
            linkServer.stop(0);
        }
    }

    // The 16 tool-publication property lines the publication fixtures tune.
    static List<String> toolPublicationArgs(int servicePort, String bucket,
            long executionBytes) {
        return List.of(
                "--qwen.managed-agent.tool-publication.enabled=true",
                "--qwen.managed-agent.tool-publication.oss-endpoint=https://oss-cn-hangzhou.aliyuncs.com",
                "--qwen.managed-agent.tool-publication.oss-region=cn-hangzhou",
                "--qwen.managed-agent.tool-publication.oss-bucket=" + bucket,
                "--qwen.managed-agent.tool-publication.service-base-url=http://127.0.0.1:"
                        + servicePort,
                "--qwen.managed-agent.tool-publication.execution-bytes="
                        + executionBytes,
                "--qwen.managed-agent.tool-publication.session-bytes=1073741824",
                "--qwen.managed-agent.tool-publication.tenant-bytes=1073741824",
                "--qwen.managed-agent.tool-publication.active-captures=4",
                "--qwen.managed-agent.tool-publication.entry-concurrency=4",
                "--qwen.managed-agent.tool-publication.operation-timeout=10s",
                "--qwen.managed-agent.tool-publication.claim-timeout=5s",
                "--qwen.managed-agent.tool-publication.verification-bytes-per-second=1048576",
                "--qwen.managed-agent.tool-publication.max-verification-timeout=20m",
                "--qwen.managed-agent.tool-publication.gc-enabled=true",
                "--qwen.managed-agent.tool-publication.deletion-grace=0s");
    }

    // The OSS stub both publication fixtures wire, with the union of their
    // method sets: the in-memory object arms serve the IT that really
    // publishes; a fixture that never publishes (FG8) simply never calls
    // them, and any other method still throws, naming the fixture.
    // A publication fixture may fault the physical write. `beforePut` runs
    // before the object is stored; `afterPut` runs after it but before the
    // caller sees the ack, so a committed object can be paired with a lost
    // acknowledgement without adding a second store implementation.
    interface PublicationFaults {
        default void beforePut(String key, byte[] bytes) {
        }

        default void afterPut(String key, byte[] bytes) {
        }
    }

    static void stubPublicationOss(ConfigurableApplicationContext context,
            Map<String, byte[]> objects, String fixtureName) {
        stubPublicationOss(context, objects, fixtureName, null);
    }

    static void stubPublicationOss(ConfigurableApplicationContext context,
            Map<String, byte[]> objects, String fixtureName,
            PublicationFaults faults) {
        stubPublicationOss(context, objects, fixtureName, faults, null);
    }

    static void stubPublicationOss(ConfigurableApplicationContext context,
            Map<String, byte[]> objects, String fixtureName,
            PublicationFaults faults, Map<String, Integer> putCounts) {
        var acl = new com.aliyun.oss.model.AccessControlList();
        acl.setCannedACL(com.aliyun.oss.model.CannedAccessControlList.Private);
        var oss = org.mockito.Mockito.mock(com.aliyun.oss.OSS.class,
                invocation -> switch (invocation.getMethod().getName()) {
                    case "getBucketVersioning" ->
                        new com.aliyun.oss.model.BucketVersioningConfiguration();
                    case "getBucketAcl" -> acl;
                    case "putObject" -> {
                        var put = (com.aliyun.oss.model.PutObjectRequest)
                                invocation.getArgument(0);
                        byte[] bytes = put.getInputStream().readAllBytes();
                        if (putCounts != null) {
                            putCounts.merge(put.getKey(), 1, Integer::sum);
                        }
                        if (faults != null) {
                            faults.beforePut(put.getKey(), bytes);
                        }
                        if (objects.putIfAbsent(put.getKey(), bytes)
                                != null) {
                            throw new com.aliyun.oss.OSSException(
                                    "Object already exists",
                                    "FileAlreadyExists", "request", "host",
                                    put.getBucketName(), put.getKey(),
                                    "resource");
                        }
                        if (faults != null) {
                            faults.afterPut(put.getKey(), bytes);
                        }
                        yield new com.aliyun.oss.model.PutObjectResult();
                    }
                    case "getObject" -> {
                        byte[] bytes = objects.get(
                                invocation.<String>getArgument(1));
                        if (bytes == null) {
                            throw new com.aliyun.oss.OSSException(
                                    "Object not found", "NoSuchKey",
                                    "request", "host",
                                    invocation.getArgument(0),
                                    invocation.getArgument(1), "resource");
                        }
                        var object = new com.aliyun.oss.model.OSSObject();
                        object.setObjectContent(
                                new java.io.ByteArrayInputStream(bytes));
                        yield object;
                    }
                    case "deleteObject" -> {
                        objects.remove(invocation.<String>getArgument(1));
                        yield null;
                    }
                    case "shutdown" -> null;
                    case "toString" -> fixtureName;
                    default -> throw new AssertionError(
                            "Unexpected OSS access in " + fixtureName + ": "
                                    + invocation.getMethod().getName());
                });
        context.addBeanFactoryPostProcessor(beanFactory -> beanFactory
                .registerSingleton("toolPublicationOss", new AliyunObjectStoreClient(oss)));
    }

    // The extension-record JDBC read, led by the Session's (tenant_id, session_id): the
    // unindexed tenant+session-only form scans every byte the lane has
    // written so far, so the record read leads with the same key.
    static List<JsonNode> extensionRecords(JdbcTemplate jdbc, String tenant,
            String sessionId, String domain) {
        try {
            var rows = jdbc.queryForList(
                    "SELECT record_id, record_resource_id FROM"
                            + " ma_session_record WHERE tenant_id = ? AND session_id = ? AND"
                            + " domain = ? ORDER BY gmt_create, record_id",
                    tenant, sessionId, domain);
            var records = new ArrayList<JsonNode>();
            for (var row : rows) {
                var resources = jdbc.queryForList(
                        "SELECT CONVERT(inline_bytes USING utf8mb4) AS body"
                                + " FROM ma_resource WHERE tenant_id = ?"
                                + " AND session_id = ? AND resource_id = ?",
                        tenant, sessionId, row.get("record_resource_id"));
                assertThat(resources).as(domain + " record body").hasSize(1);
                records.add(JSON.readTree(
                        resources.getFirst().get("body").toString()));
            }
            return records;
        } catch (java.io.IOException error) {
            throw new IllegalStateException(error);
        }
    }

    static JsonNode extensionRecord(JdbcTemplate jdbc, String tenant,
            String sessionId, String domain) {
        var records = extensionRecords(jdbc, tenant, sessionId, domain);
        assertThat(records).as(domain + " records").hasSize(1);
        return records.getFirst();
    }

    // The Harness-private routes identify the caller by the client id its
    // attach minted and the process generation it attached to; the connector
    // keeps both on its private attachment ref for the Session. Null when
    // Spring holds no attachment to it.
    static HarnessSessionRef attachment(HarnessConnector connector,
            String sessionId) {
        return attachment(connector, sessionId, null);
    }

    static HarnessSessionRef attachment(HarnessConnector connector,
            String sessionId, String requiredBootId) {
        for (Map<?, ?> map : attachmentMapsOf(connector)) {
            for (Object value : map.values()) {
                if (value instanceof HarnessSessionRef ref
                        && sessionId.equals(ref.getHarnessSessionId())
                        && (requiredBootId == null || requiredBootId.equals(ref.getHarnessBootId()))) {
                    return ref;
                }
            }
        }
        return null;
    }

    static HarnessConnector connectorHolding(HarnessConnector connector,
            String sessionId) {
        HarnessConnector owner = connectorOwning(connector);
        if (declaredField(owner, "attachments", Map.class) != null) {
            return owner;
        }
        if (declaredField(owner, "channels", Map.class) != null) {
            Map<?, ?> channels = (Map<?, ?>) ReflectionTestUtils.getField(owner, "channels");
            if (channels != null) {
                for (Object channel : channels.values()) {
                    HarnessConnector leaf = (HarnessConnector) ReflectionTestUtils.getField(channel, "connector");
                    Map<?, ?> map = (Map<?, ?>) ReflectionTestUtils.getField(leaf, "attachments");
                    if (map != null) {
                        for (Object value : map.values()) {
                            if (value instanceof HarnessSessionRef ref
                                    && sessionId.equals(ref.getHarnessSessionId())) {
                                return leaf;
                            }
                        }
                    }
                }
            }
        }
        return owner;
    }

    static void clearAttachments(HarnessConnector connector) {
        for (Map<?, ?> map : attachmentMapsOf(connector)) {
            map.clear();
        }
    }

    static JsonNode readHarnessHealth(Path healthFile) {
        if (healthFile == null || !Files.isRegularFile(healthFile)) {
            return null;
        }
        try {
            JsonNode health = JSON.readTree(Files.readString(healthFile));
            return "qwen-hosted-harness-health/1".equals(health.path("format").asText())
                    ? health : null;
        } catch (IOException ignored) {
            return null;
        }
    }

    static JsonNode awaitHarnessHealth(Process harness, Path healthFile, Path log)
            throws Exception {
        long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
        while (System.nanoTime() < deadline) {
            if (!harness.isAlive()) {
                String output = log != null && Files.exists(log) ? Files.readString(log) : "";
                throw new AssertionError("Hosted Harness exited before writing health file: " + output);
            }
            JsonNode health = readHarnessHealth(healthFile);
            if (health != null
                    && health.path("pid").asLong(-1L) == harness.pid()
                    && !health.path("bootId").asText("").isBlank()) {
                return health;
            }
            Thread.sleep(50);
        }
        String output = log != null && Files.exists(log) ? Files.readString(log) : "";
        throw new AssertionError("Hosted Harness did not write health file " + healthFile
                + " within 30s: " + output);
    }

    static HarnessRequestStore.Reply sendPullSessionRequest(
            ConfigurableApplicationContext spring, String tenant, String sessionId,
            String requiredBootId, String method, String path,
            Map<String, String> headers, byte[] body, Duration timeout) throws Exception {
        var placements = spring.getBean(HarnessPlacementStore.class);
        var requests = spring.getBean(HarnessRequestStore.class);
        var placement = placements.get(tenant, sessionId);
        if (placement == null || placement.bootId() == null) {
            return null;
        }
        if (requiredBootId != null && !requiredBootId.equals(placement.bootId())) {
            return null;
        }
        String requestId = UUID.randomUUID().toString();
        requests.enqueue(placement, requestId,
                new HarnessRequestStore.Exchange(method, path, headers, body), timeout.toMillis());
        long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            var outcome = requests.find(tenant, requestId);
            if (outcome == null || outcome.state() == HarnessRequestStore.State.EXPIRED) {
                return null;
            }
            if (outcome.state() == HarnessRequestStore.State.ANSWERED) {
                return outcome.reply();
            }
            Thread.sleep(50);
        }
        var closed = requests.close(tenant, requestId);
        return closed != null && closed.state() == HarnessRequestStore.State.ANSWERED
                ? closed.reply() : null;
    }

    static void awaitHarnessContract(ConfigurableApplicationContext spring) {
        var harness = spring.getBean(HarnessConnector.class);
        long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
        while (harness.awaitsContract()) {
            if (System.nanoTime() >= deadline) {
                throw new AssertionError("Hosted Harness did not negotiate a pull contract within 30s");
            }
            try {
                Thread.sleep(50);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(interrupted);
            }
        }
    }

    // The bean Spring hands out can be a decorator around the connector that
    // owns the private state these gates read, so resolve the owner once and
    // let every read share it. A chain that owns neither attachments nor
    // channels stops at its last connector, so the caller's getField still
    // names the missing field instead of failing somewhere less obvious. A
    // delegate that is itself null falls back to the connector we started
    // from, for the same reason: getField(null, …) complains about the
    // missing target instead of naming the field the caller asked for.
    public static HarnessConnector connectorOwning(HarnessConnector connector) {
        HarnessConnector owner = connector;
        while (owner != null
                && declaredField(owner, "attachments", Map.class) == null
                && declaredField(owner, "channels", Map.class) == null) {
            Field delegate = declaredField(owner, "delegate", HarnessConnector.class);
            if (delegate == null) {
                break;
            }
            ReflectionUtils.makeAccessible(delegate);
            owner = (HarnessConnector) ReflectionUtils.getField(delegate, owner);
        }
        return owner != null ? owner : connector;
    }

    static Map<?, ?> attachmentsOf(HarnessConnector connector) {
        return (Map<?, ?>) ReflectionTestUtils.getField(
                connectorOwning(connector), "attachments");
    }

    private static List<Map<?, ?>> attachmentMapsOf(HarnessConnector connector) {
        HarnessConnector owner = connectorOwning(connector);
        if (declaredField(owner, "channels", Map.class) != null) {
            Map<?, ?> channels = (Map<?, ?>) ReflectionTestUtils.getField(owner, "channels");
            var maps = new ArrayList<Map<?, ?>>();
            if (channels != null) {
                for (Object channel : channels.values()) {
                    Object leaf = ReflectionTestUtils.getField(channel, "connector");
                    if (leaf != null) {
                        Map<?, ?> map = (Map<?, ?>) ReflectionTestUtils.getField(leaf, "attachments");
                        if (map != null) {
                            maps.add(map);
                        }
                    }
                }
            }
            return maps;
        }
        return List.of(attachmentsOf(connector));
    }

    // findField's type argument matches the declared type exactly, not by
    // assignability, so a delegate declared as a concrete connector would be
    // missed. Match on the name and check assignability instead. A field that
    // exists and holds null is still a field: the caller reads its value.
    private static Field declaredField(HarnessConnector owner, String name,
            Class<?> type) {
        Field field = ReflectionUtils.findField(owner.getClass(), name);
        return field != null && type.isAssignableFrom(field.getType()) ? field : null;
    }
}
