package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollmentTokenResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingPollResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingStartResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerReplyCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcPersonalWorkerNodeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcPersonalWorkerPairingStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcPersonalWorkerRelayStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class PersonalWorkerS1CoreTest {
    private static final class MutableClock extends Clock {
        private final AtomicLong millis;

        MutableClock(long initialMillis) {
            this.millis = new AtomicLong(initialMillis);
        }

        void advance(Duration delta) {
            millis.addAndGet(delta.toMillis());
        }

        @Override
        public ZoneOffset getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(java.time.ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return Instant.ofEpochMilli(millis.get());
        }
    }

    private static final class FixedProvider<T> implements ObjectProvider<T> {
        private final T value;

        FixedProvider(T value) {
            this.value = value;
        }

        @Override
        public T getObject(Object... args) {
            return value;
        }

        @Override
        public T getIfAvailable() {
            return value;
        }

        @Override
        public T getIfUnique() {
            return value;
        }

        @Override
        public T getObject() {
            return value;
        }

        @Override
        public Stream<T> stream() {
            return value == null ? Stream.empty() : Stream.of(value);
        }
    }

    private record Harness(
            JdbcTemplate jdbc,
            MutableClock clock,
            PersonalWorkerNodeService nodeService,
            PersonalWorkerRelayService relayService) {}

    private static Harness createHarness(ManagedAgentSettings.PersonalWorker personalConfig) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:pw-core-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        source.setUser("sa");
        source.setPassword("");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        ObjectMapper mapper = new ObjectMapper();
        byte[] rawKey = new byte[32];
        for (int i = 0; i < rawKey.length; i++) {
            rawKey[i] = (byte) (i + 1);
        }
        SecretProtector protector =
                AesGcmSecretProtector.fromBase64(
                        "k1", Base64.getEncoder().encodeToString(rawKey), Map.of());
        var nodeStore = new JdbcPersonalWorkerNodeStore(jdbc, mapper);
        var pairingStore = new JdbcPersonalWorkerPairingStore(jdbc);
        var relayStore =
                new JdbcPersonalWorkerRelayStore(jdbc, mapper, new FixedProvider<>(protector));
        MutableClock clock = new MutableClock(1_760_000_000_000L);
        ManagedAgentProperties baseProps = new ManagedAgentProperties();
        ManagedAgentSettings settings =
                new ManagedAgentSettings() {
                    @Override
                    public Harness getHarness() {
                        return baseProps.getHarness();
                    }

                    @Override
                    public boolean admitsPublicChildAgents() {
                        return baseProps.admitsPublicChildAgents();
                    }

                    @Override
                    public boolean isExternalWorkspaceFilesConfigured() {
                        return baseProps.isExternalWorkspaceFilesConfigured();
                    }

                    @Override
                    public Automation getAutomation() {
                        return baseProps.getAutomation();
                    }

                    @Override
                    public Channels getChannels() {
                        return baseProps.getChannels();
                    }

                    @Override
                    public EventTransport getEventTransport() {
                        return baseProps.getEventTransport();
                    }

                    @Override
                    public SessionStore getSessionStore() {
                        return baseProps.getSessionStore();
                    }

                    @Override
                    public ClientFiles getClientFiles() {
                        return baseProps.getClientFiles();
                    }

                    @Override
                    public PersonalWorker getPersonalWorker() {
                        return personalConfig;
                    }

                    @Override
                    public ToolPublication getToolPublication() {
                        return baseProps.getToolPublication();
                    }

                    @Override
                    public Artifacts getArtifacts() {
                        return baseProps.getArtifacts();
                    }

                    @Override
                    public ManagedExtensions getManagedExtensions() {
                        return baseProps.getManagedExtensions();
                    }

                    @Override
                    public Extensions getExtensions() {
                        return baseProps.getExtensions();
                    }

                    @Override
                    public Dispatch getDispatch() {
                        return baseProps.getDispatch();
                    }

                    @Override
                    public Events getEvents() {
                        return baseProps.getEvents();
                    }

                    @Override
                    public RuntimeBroker getRuntimeBroker() {
                        return baseProps.getRuntimeBroker();
                    }

                    @Override
                    public String getAgentRevision() {
                        return baseProps.getAgentRevision();
                    }

                    @Override
                    public List<String> getDefinitionToolProfiles() {
                        return baseProps.getDefinitionToolProfiles();
                    }

                    @Override
                    public List<String> getDefinitionModels() {
                        return baseProps.getDefinitionModels();
                    }

                    @Override
                    public List<? extends ModelOption> getModelCatalog() {
                        return baseProps.getModelCatalog();
                    }
                };
        var nodeService = new PersonalWorkerNodeService(nodeStore, pairingStore, settings, clock);
        var relayService = new PersonalWorkerRelayService(nodeService, relayStore, settings, clock);
        return new Harness(jdbc, clock, nodeService, relayService);
    }

    private static ManagedAgentSettings.PersonalWorker enabledConfig(
            int maxNodesPerActor, int maxQueueDepth) {
        return new ManagedAgentSettings.PersonalWorker() {
            @Override
            public boolean isEnabled() {
                return true;
            }

            @Override
            public int getMaxNodesPerActor() {
                return maxNodesPerActor;
            }

            @Override
            public int getMaxQueueDepthPerNode() {
                return maxQueueDepth;
            }
        };
    }

    @Test
    void deviceFlowPairingAuthenticatesOnceAndEnforcesOwnerIsolationAndRevocation() {
        Harness h = createHarness(enabledConfig(2, 8));

        PairingStartResult started = h.nodeService().startPairing("MacBook Pro", "darwin", "0.31.0", 1);
        assertThat(started.userCode()).matches("[A-Z0-9]{4}-[A-Z0-9]{4}");

        PairingPollResult pending = h.nodeService().pollPairing(started.deviceCode());
        assertThat(pending.status()).isEqualTo("pending");
        assertThat(pending.deviceToken()).isNull();

        h.nodeService().approvePairing("tenant-a", "alice", started.userCode(), "Alice Mac");

        PairingPollResult approved = h.nodeService().pollPairing(started.deviceCode());
        assertThat(approved.status()).isEqualTo("approved");
        assertThat(approved.nodeId()).startsWith("pwn_");
        assertThat(approved.deviceToken()).startsWith("qw_wrk_");
        assertThat(approved.displayName()).isEqualTo("Alice Mac");

        // Second poll after consumption is refused; device token is never returned twice.
        assertThatThrownBy(() -> h.nodeService().pollPairing(started.deviceCode()))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code")
                .isEqualTo("personal_worker_pairing_consumed");

        // Authentication binds the exact owner principal.
        AuthenticatedWorkerNode auth = h.nodeService().authenticateBearerToken(approved.deviceToken());
        assertThat(auth).isNotNull();
        assertThat(auth.tenantId()).isEqualTo("tenant-a");
        assertThat(auth.actorId()).isEqualTo("alice");
        assertThat(auth.nodeId()).isEqualTo(approved.nodeId());

        // Cross-actor and cross-tenant lookups collapse to 404.
        assertThatThrownBy(() -> h.nodeService().requireOwnedNode("tenant-a", "bob", approved.nodeId()))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code")
                .containsExactly(404, "personal_worker_not_found");
        assertThatThrownBy(() -> h.nodeService().requireOwnedNode("tenant-b", "alice", approved.nodeId()))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code")
                .containsExactly(404, "personal_worker_not_found");

        // Token rotation invalidates the old credential and activates the new one.
        String rotated = h.nodeService().rotateToken(auth);
        assertThat(h.nodeService().authenticateBearerToken(approved.deviceToken())).isNull();
        AuthenticatedWorkerNode rotatedAuth = h.nodeService().authenticateBearerToken(rotated);
        assertThat(rotatedAuth).isNotNull();
        assertThat(rotatedAuth.tokenGeneration()).isEqualTo(2L);

        // Revocation invalidates credential immediately.
        WorkerNode revoked = h.nodeService().revokeNode("tenant-a", "alice", approved.nodeId());
        assertThat(revoked.state()).isEqualTo(PersonalWorkerModels.NODE_REVOKED);
        assertThat(h.nodeService().authenticateBearerToken(rotated)).isNull();
    }

    @Test
    void enrollmentTokenConsumesOnceAndEnforcesActorQuota() {
        Harness h = createHarness(enabledConfig(1, 8));

        EnrollmentTokenResult issued =
                h.nodeService().createEnrollmentToken("tenant-a", "alice", "Home Linux");
        assertThat(issued.enrollmentToken()).startsWith("qw_enr_");

        EnrollResult enrolled =
                h.nodeService().enrollWithToken(issued.enrollmentToken(), "Fallback", "linux", "0.31.0", 1);
        assertThat(enrolled.displayName()).isEqualTo("Home Linux");
        assertThat(enrolled.tenantId()).isEqualTo("tenant-a");
        assertThat(enrolled.actorId()).isEqualTo("alice");

        // Replay of one-time enrollment token is rejected.
        assertThatThrownBy(
                        () ->
                                h.nodeService()
                                        .enrollWithToken(
                                                issued.enrollmentToken(), "Fallback", "linux", "0.31.0", 1))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code")
                .containsExactly(401, "invalid_enrollment_token");

        // Actor quota (1) blocks a second enrollment token.
        assertThatThrownBy(
                        () -> h.nodeService().createEnrollmentToken("tenant-a", "alice", "Second Box"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code")
                .containsExactly(409, "personal_worker_quota_exceeded");
    }

    @Test
    void outboundRelayEncryptsBodyFencesConnectionIdAndWakesBrokerEndToEnd() throws Exception {
        Harness h = createHarness(enabledConfig(4, 2));
        EnrollmentTokenResult issued =
                h.nodeService().createEnrollmentToken("tenant-a", "alice", "Dev Mac");
        EnrollResult enrolled =
                h.nodeService().enrollWithToken(issued.enrollmentToken(), "Dev Mac", "darwin", "0.31.0", 1);
        AuthenticatedWorkerNode auth = h.nodeService().authenticateBearerToken(enrolled.deviceToken());

        // Sending before the worker has connected fails fast with 503 personal_worker_offline.
        assertThatThrownBy(
                        () ->
                                h.relayService()
                                        .send(
                                                "tenant-a",
                                                enrolled.nodeId(),
                                                null,
                                                0L,
                                                PersonalWorkerModels.KIND_PROBE_DIR,
                                                "POST",
                                                "/probe",
                                                Map.of(),
                                                "{\"path\":\"/work\"}",
                                                Duration.ofSeconds(5)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("status", "code")
                .containsExactly(503, "personal_worker_offline");

        // Bring the worker online via heartbeat/poll.
        WorkerPollCommand pollCmd =
                new WorkerPollCommand(
                        "conn-1",
                        "boot-1",
                        "host-1",
                        1,
                        "0.31.0",
                        "darwin",
                        List.of("files/1", "fg-shell/1"),
                        List.of("/Users/alice/work"),
                        4,
                        0L);
        assertThat(h.relayService().poll(auth, pollCmd)).isEmpty();

        String secretMarker = "lease-secret-plaintext-sentinel";
        String headerSecretMarker = "header-lease-secret-sentinel";
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            Future<RelayResponse> brokerCall =
                    executor.submit(
                            () ->
                                    h.relayService()
                                            .send(
                                                    "tenant-a",
                                                    enrolled.nodeId(),
                                                    "bind-1",
                                                    1L,
                                                    PersonalWorkerModels.KIND_PROVISION,
                                                    "POST",
                                                    "/provision",
                                                    Map.of(
                                                            "x-test", "1",
                                                            "Authorization", "Bearer " + headerSecretMarker),
                                                    "{\"leaseToken\":\"" + secretMarker + "\"}",
                                                    Duration.ofSeconds(5)));

            // Worker polls with a short hold and receives the decrypted request.
            List<RelayRequest> claimed =
                    h.relayService()
                            .poll(
                                    auth,
                                    new WorkerPollCommand(
                                            "conn-1",
                                            "boot-1",
                                            "host-1",
                                            1,
                                            "0.31.0",
                                            "darwin",
                                            List.of("files/1", "fg-shell/1"),
                                            List.of("/Users/alice/work"),
                                            4,
                                            3000L));
            assertThat(claimed).hasSize(1);
            RelayRequest req = claimed.getFirst();
            assertThat(req.bodyPayload()).contains(secretMarker);
            assertThat(req.headers().get("Authorization"))
                    .isEqualTo("Bearer " + headerSecretMarker);

            // Verify persisted SQL columns do NOT store plaintext body or Authorization secrets.
            String rawSqlBody =
                    h.jdbc().queryForObject(
                            "SELECT body_ciphertext FROM ma_personal_worker_request WHERE request_id=?",
                            String.class,
                            req.requestId());
            assertThat(rawSqlBody).isNotNull().doesNotContain(secretMarker);
            String rawSqlHeaders =
                    h.jdbc().queryForObject(
                            "SELECT headers_json FROM ma_personal_worker_request WHERE request_id=?",
                            String.class,
                            req.requestId());
            assertThat(rawSqlHeaders)
                    .isNotNull()
                    .contains("enc:v1:")
                    .doesNotContain(headerSecretMarker);

            // Stale/wrong connectionId reply is fenced off and ignored.
            assertThat(
                            h.relayService()
                                    .reply(
                                            auth,
                                            req.requestId(),
                                            new WorkerReplyCommand(
                                                    "conn-stale", 200, Map.of(), "hijacked", null)))
                    .isFalse();

            // Correct connectionId completes the Broker waiter immediately.
            assertThat(
                            h.relayService()
                                    .reply(
                                            auth,
                                            req.requestId(),
                                            new WorkerReplyCommand(
                                                    "conn-1",
                                                    200,
                                                    Map.of("content-type", "application/json"),
                                                    "{\"ok\":true}",
                                                    null)))
                    .isTrue();

            RelayResponse response = brokerCall.get(3, TimeUnit.SECONDS);
            assertThat(response.ok()).isTrue();
            assertThat(response.body()).isEqualTo("{\"ok\":true}");

            // Large > 8 KiB body AND > 8 KiB Authorization header must use chunked encryption,
            // never falling back to plaintext in SQL (Thread #4).
            String largeBodySentinel = "LARGE_BODY_SECRET_SENTINEL_24KB";
            String largeBody = largeBodySentinel + "-" + "X".repeat(24 * 1024);
            String largeHeaderSentinel = "LARGE_HEADER_SECRET_SENTINEL_10KB";
            String largeAuthHeader = "Bearer " + largeHeaderSentinel + "-" + "H".repeat(10 * 1024);
            Future<RelayResponse> largeCall =
                    executor.submit(
                            () ->
                                    h.relayService()
                                            .send(
                                                    "tenant-a",
                                                    enrolled.nodeId(),
                                                    "bind-1",
                                                    1L,
                                                    PersonalWorkerModels.KIND_RUNTIME_HTTP,
                                                    "POST",
                                                    "/internal/managed-runtime/v2/execute",
                                                    Map.of("Authorization", largeAuthHeader),
                                                    largeBody,
                                                    Duration.ofSeconds(5)));
            List<RelayRequest> largeClaimed =
                    h.relayService()
                            .poll(
                                    auth,
                                    new WorkerPollCommand(
                                            "conn-1",
                                            "boot-1",
                                            "host-1",
                                            1,
                                            "0.31.0",
                                            "darwin",
                                            List.of("files/1", "fg-shell/1"),
                                            List.of("/Users/alice/work"),
                                            4,
                                            3000L));
            assertThat(largeClaimed).hasSize(1);
            RelayRequest largeReq = largeClaimed.getFirst();
            assertThat(largeReq.bodyPayload()).isEqualTo(largeBody);
            assertThat(largeReq.headers().get("Authorization")).isEqualTo(largeAuthHeader);
            String rawLargeSqlBody =
                    h.jdbc().queryForObject(
                            "SELECT body_ciphertext FROM ma_personal_worker_request WHERE request_id=?",
                            String.class,
                            largeReq.requestId());
            assertThat(rawLargeSqlBody)
                    .isNotNull()
                    .startsWith("enc:chunks:v1:")
                    .doesNotContain(largeBodySentinel);
            String rawLargeSqlHeaders =
                    h.jdbc().queryForObject(
                            "SELECT headers_json FROM ma_personal_worker_request WHERE request_id=?",
                            String.class,
                            largeReq.requestId());
            assertThat(rawLargeSqlHeaders)
                    .isNotNull()
                    .contains("enc:chunks:v1:")
                    .doesNotContain(largeHeaderSentinel);
            assertThat(
                            h.relayService()
                                    .reply(
                                            auth,
                                            largeReq.requestId(),
                                            new WorkerReplyCommand("conn-1", 200, Map.of(), "{\"ok\":true}", null)))
                    .isTrue();
            assertThat(largeCall.get(3, TimeUnit.SECONDS).ok()).isTrue();
        } finally {
            executor.shutdownNow();
        }

        // After offlineGracePeriod elapses, sweep marks the node OFFLINE.
        h.clock().advance(Duration.ofSeconds(60));
        assertThat(h.nodeService().sweepStaleState()).isGreaterThanOrEqualTo(1);
        assertThat(h.nodeService().findNodeForBroker("tenant-a", enrolled.nodeId()).onlineState())
                .isEqualTo(PersonalWorkerModels.OFFLINE);
    }
}
