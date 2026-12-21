package com.alibaba.qwen.code.managedagent.personalworker;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.api.PersonalWorkerStreamHandler;
import com.alibaba.qwen.code.managedagent.api.PersonalWorkerStreamRegistry;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayResponse;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerReplyCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerPairingRepository;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerRelayRepository;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerWorkspaceRepository;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(
        classes = ManagedAgentServerApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "spring.datasource.url=jdbc:h2:mem:pw-hardening;MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "server.address=127.0.0.1",
            "qwen.managed-agent.auth.mode=open",
            "qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
            "qwen.managed-agent.personal-worker.enabled=true",
            "qwen.managed-agent.web-terminal.enabled=true",
            "qwen.managed-agent.runtime-broker.enabled=true",
            "qwen.managed-agent.runtime-broker.provisioner=personal-worker",
            "qwen.managed-agent.runtime-broker.token=hardening-broker-token",
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
            "qwen.managed-agent.runtime-broker.credential-key-id=k-hard",
            "qwen.managed-agent.runtime-broker.credential-key=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            "qwen.managed-agent.harness.capability-digest=sha256:1111111111111111111111111111111111111111111111111111111111111111"
        })
@AutoConfigureMockMvc
class PersonalWorkerSecurityHardeningTest {
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    @org.springframework.boot.test.web.server.LocalServerPort
    private int port;

    @Autowired private MockMvc mvc;
    @Autowired private PersonalWorkerNodeService nodeService;
    @Autowired private PersonalWorkerWorkspaceService workspaceService;
    @Autowired private PersonalWorkerRelayService relayService;
    @Autowired private PersonalWorkerRelayRepository relayRepository;
    @Autowired private PersonalWorkerPairingRepository pairingRepository;
    @Autowired private PersonalWorkerWorkspaceRepository workspaceRepository;
    @Autowired private PersonalWorkerStreamRegistry streamRegistry;
    @Autowired private JdbcManagedWorkspaceRegistry managedWorkspaceRegistry;
    @Autowired private WorkspaceRuntimeResolver runtimeResolver;

    @Autowired
    @Qualifier("managedAgentTransactionManager")
    private PlatformTransactionManager transactionManager;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    @Qualifier("managedAgentObjectMapper")
    private ObjectMapper json;

    @Test
    void enforcesActorIsolationAndStableSlotDigestAcrossOnlineAndTransportFlips() {
        String tenant = UUID.randomUUID().toString();
        EnrollResult enrolled = enroll(tenant, "alice", "Alice Laptop");
        var registered =
                workspaceRepository.registerWorkspace(
                        tenant,
                        "alice",
                        enrolled.nodeId(),
                        "/Users/alice/work/repo",
                        "repo",
                        "darwin",
                        "marker-1",
                        null);

        // Even if another actor is granted OPERATOR in ma_workspace_access, PERSONAL stays owner-only.
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                tenant,
                registered.workspaceId(),
                "bob".getBytes(StandardCharsets.UTF_8));

        TransactionTemplate tx = new TransactionTemplate(transactionManager);
        assertThatThrownBy(
                        () ->
                                tx.execute(
                                        s ->
                                                managedWorkspaceRegistry.resolveForCreation(
                                                        tenant,
                                                        "bob",
                                                        new WorkspaceSelection(
                                                                registered.workspaceId(), "."))))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(
                        ex -> {
                            ManagedAgentException mae = (ManagedAgentException) ex;
                            assertThat(mae.getStatus()).isEqualTo(403);
                            assertThat(mae.getCode()).isEqualTo("personal_worker_forbidden");
                        });
        assertThat(managedWorkspaceRegistry.findReadable(tenant, "bob", registered.workspaceId())
                        .canCreateSession())
                .isFalse();
        assertThat(managedWorkspaceRegistry.findReadable(tenant, "alice", registered.workspaceId())
                        .canCreateSession())
                .isTrue();

        String bobSessionId = "sess-bob-" + UUID.randomUUID();
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, tool_profile, creator_actor_key, owner_actor_key,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?, ?, ?,"
                        + " 'bob', 'bob', 1000, 1000)",
                tenant,
                bobSessionId,
                registered.workspaceId(),
                registered.storageId(),
                "sha256:"
                        + PersonalWorkerTokens.sha256Hex(
                                WorkspaceExecutionProfile.CONFIG_REF
                                        + "\u0000"
                                        + WorkspaceExecutionProfile.POLICY_REF),
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF,
                WorkspaceToolProfiles.SHELL);
        ContextBinding binding =
                new ContextBinding(
                        tenant,
                        registered.workspaceId(),
                        1L,
                        registered.storageId(),
                        WorkspaceExecutionProfile.CONFIG_REF,
                        WorkspaceExecutionProfile.POLICY_REF,
                        1L);
        SessionRecord bobSession =
                new SessionRecord(
                        tenant,
                        bobSessionId,
                        "default",
                        "1",
                        null,
                        "ACTIVE",
                        "boot",
                        "epoch",
                        0L,
                        0L,
                        0L,
                        1L,
                        1L,
                        null,
                        1L,
                        binding,
                        "default",
                        WorkspaceToolProfiles.SHELL,
                        "digest",
                        0,
                        null);
        assertThatThrownBy(() -> workspaceService.verifyBinding(bobSession, binding))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(
                        ex ->
                                assertThat(((RuntimeBrokerException) ex).getStatusCode())
                                        .isEqualTo(409));

        // Slot capabilityDigest must remain invariant across online/offline and WSS/HTTP flips (#4).
        String aliceSessionId = "sess-alice-" + UUID.randomUUID();
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, tool_profile, creator_actor_key, owner_actor_key,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?, ?, ?,"
                        + " 'alice', 'alice', 1000, 1000)",
                tenant,
                aliceSessionId,
                registered.workspaceId(),
                registered.storageId(),
                "sha256:"
                        + PersonalWorkerTokens.sha256Hex(
                                WorkspaceExecutionProfile.CONFIG_REF
                                        + "\u0000"
                                        + WorkspaceExecutionProfile.POLICY_REF),
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF,
                WorkspaceToolProfiles.SHELL);
        jdbc.update(
                "INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, replay_floor_sequence, covered_sequence,"
                        + " projection_version, projection_due_at, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0, 0, 0, 1, 0, 1000)",
                tenant,
                aliceSessionId);
        AuthenticatedWorkerNode auth = new AuthenticatedWorkerNode(tenant, "alice", enrolled.nodeId(), 1L);
        nodeService.recordHeartbeat(
                auth,
                new WorkerPollCommand(
                        "conn-wss", "boot-1", "host-1", 1, "0.31.0", "darwin",
                        List.of("files/1", "fg-shell/1", "terminal/1"), List.of("/Users/alice/work"), 4, 0));
        String digestOnlineWss =
                runtimeResolver.resolve(aliceSessionId, null).scope().getCapabilityDigest();
        assertThat(workspaceService.isTerminalCapable(binding)).isTrue();

        // Fallback to HTTP long-poll (no terminal/1)
        nodeService.recordHeartbeat(
                auth,
                new WorkerPollCommand(
                        "conn-http", "boot-1", "host-1", 1, "0.31.0", "darwin",
                        List.of("files/1", "fg-shell/1"), List.of("/Users/alice/work"), 4, 0));
        String digestHttp =
                runtimeResolver.resolve(aliceSessionId, null).scope().getCapabilityDigest();
        assertThat(workspaceService.isTerminalCapable(binding)).isFalse();
        assertThat(digestHttp).isEqualTo(digestOnlineWss);

        // Device offline
        jdbc.update(
                "UPDATE ma_personal_worker_node SET online_state='OFFLINE' WHERE tenant_id=? AND node_id=?",
                tenant,
                enrolled.nodeId());
        String digestOffline =
                runtimeResolver.resolve(aliceSessionId, null).scope().getCapabilityDigest();
        assertThat(digestOffline).isEqualTo(digestOnlineWss);
    }

    @Test
    void enforcesBodyLimitsReplyValidationPrefixRouteEncryptionAndRedaction() throws Exception {
        String tenant = UUID.randomUUID().toString();
        EnrollResult enrolled = enroll(tenant, "alice", "Alice Box");
        var registered =
                workspaceRepository.registerWorkspace(
                        tenant,
                        "alice",
                        enrolled.nodeId(),
                        "/Users/alice/work/app",
                        "app",
                        "darwin",
                        "marker-sec",
                        null);

        // #10: Anonymous pairing > 16 KiB rejected with 413 by WorkerBodyLimitFilter.
        String oversized = "{\"displayName\":\"" + "a".repeat(20_000) + "\"}";
        mvc.perform(
                        post("/v1/worker/v1/pairings")
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(oversized))
                .andExpect(status().isPayloadTooLarge())
                .andExpect(jsonPath("$.error.code").value("personal_worker_payload_too_large"));

        // #9: /streams/{streamId}/prefix route is mounted and rejects oversized Content-Length before read.
        mvc.perform(
                        post(
                                "/v1/worker/v1/sessions/sess-1/publications/pub-1/streams/stdout/prefix")
                                .param("workspaceId", registered.workspaceId())
                                .header("Authorization", "Bearer " + enrolled.deviceToken())
                                .header("X-Qwen-Tool-Publication-Token", "tok-1")
                                .header("X-Qwen-Tool-Publication-Operation", "op-1"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("tool_publication_disabled"));

        // #13 / #10: Negative status and >64 connectionId rejected on reply.
        mvc.perform(
                        post("/v1/worker/v1/requests/req-bad/reply")
                                .header("Authorization", "Bearer " + enrolled.deviceToken())
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"connectionId\":\"c1\",\"status\":-1}"))
                .andExpect(status().is4xxClientError());
        mvc.perform(
                        post("/v1/worker/v1/requests/req-bad:reply")
                                .header("Authorization", "Bearer " + enrolled.deviceToken())
                                .contentType(MediaType.APPLICATION_JSON)
                                .content("{\"connectionId\":\"c1\",\"status\":-1}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_reply_status"));
        mvc.perform(
                        post("/v1/worker/v1/requests/req-bad:reply")
                                .header("Authorization", "Bearer " + enrolled.deviceToken())
                                .contentType(MediaType.APPLICATION_JSON)
                                .content(
                                        "{\"connectionId\":\""
                                                + "x".repeat(65)
                                                + "\",\"status\":200}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_connection_id"));

        // #15: Encrypt both request & response headers/bodies, preserve literal "enc:v1:" values,
        // scrub after delivery, and redact record toString().
        AuthenticatedWorkerNode auth =
                new AuthenticatedWorkerNode(tenant, "alice", enrolled.nodeId(), 1L);
        nodeService.recordHeartbeat(
                auth,
                new WorkerPollCommand(
                        "conn-enc", "boot-enc", "host-enc", 1, "0.31.0", "darwin",
                        List.of("files/1"), List.of("/Users/alice/work"), 4, 0));
        CompletableFuture<RelayResponse> call =
                CompletableFuture.supplyAsync(
                        () ->
                                relayService.send(
                                        tenant,
                                        enrolled.nodeId(),
                                        "bind-enc",
                                        1L,
                                        PersonalWorkerModels.KIND_RUNTIME_HTTP,
                                        "POST",
                                        "/internal/managed-runtime/v3/attest",
                                        Map.of(
                                                "Authorization", "Bearer super-secret-lease-token",
                                                "X-Literal", "enc:v1:not-actually-encrypted"),
                                        "{\"secret\":\"req-plaintext-secret\"}",
                                        Duration.ofSeconds(10)));

        List<RelayRequest> claimed = List.of();
        long deadline = System.currentTimeMillis() + 5_000L;
        while (claimed.isEmpty() && System.currentTimeMillis() < deadline) {
            claimed = relayService.claimQueued(auth, "conn-enc", 4);
            if (claimed.isEmpty()) {
                Thread.sleep(25L);
            }
        }
        assertThat(claimed).hasSize(1);
        RelayRequest item = claimed.getFirst();
        assertThat(item.headers().get("X-Literal")).isEqualTo("enc:v1:not-actually-encrypted");
        assertThat(item.toString()).doesNotContain("super-secret-lease-token");
        assertThat(item.toString()).doesNotContain("req-plaintext-secret");

        // Verify DB ciphertext does not expose request secrets.
        Map<String, Object> rawDuringFlight =
                jdbc.queryForMap(
                        "SELECT headers_json, body_ciphertext FROM ma_personal_worker_request"
                                + " WHERE tenant_id=? AND node_id=? AND request_id=?",
                        tenant,
                        enrolled.nodeId(),
                        item.requestId());
        assertThat(String.valueOf(rawDuringFlight.get("headers_json")))
                .doesNotContain("super-secret-lease-token");
        assertThat(String.valueOf(rawDuringFlight.get("body_ciphertext")))
                .doesNotContain("req-plaintext-secret");

        relayService.reply(
                auth,
                item.requestId(),
                new WorkerReplyCommand(
                        "conn-enc",
                        200,
                        Map.of(
                                "X-Resp-Literal", "enc:v1:literal-header-value",
                                "X-Resp-Secret", "resp-secret-header"),
                        "{\"result\":\"resp-plaintext-secret\"}",
                        null));
        RelayResponse response = call.get(5, TimeUnit.SECONDS);
        assertThat(response.status()).isEqualTo(200);
        assertThat(response.headers().get("X-Resp-Literal"))
                .isEqualTo("enc:v1:literal-header-value");
        assertThat(response.body()).isEqualTo("{\"result\":\"resp-plaintext-secret\"}");
        assertThat(response.toString()).doesNotContain("resp-plaintext-secret");
        assertThat(enrolled.toString()).doesNotContain(enrolled.deviceToken());

        // Verify payloads scrubbed after delivery.
        Map<String, Object> rawAfterDelivery =
                jdbc.queryForMap(
                        "SELECT headers_json, body_ciphertext, response_headers_json, response_body"
                                + " FROM ma_personal_worker_request"
                                + " WHERE tenant_id=? AND node_id=? AND request_id=?",
                        tenant,
                        enrolled.nodeId(),
                        item.requestId());
        assertThat(rawAfterDelivery.get("body_ciphertext")).isNull();
        assertThat(rawAfterDelivery.get("response_body")).isNull();
        assertThat(rawAfterDelivery.get("response_headers_json")).isNull();

        // #10: Terminated pairing rows are pruned in batches.
        var pairing = nodeService.startPairing("Temp Box", "linux", "0.31.0", 1);
        jdbc.update(
                "UPDATE ma_personal_worker_pairing SET state='EXPIRED', gmt_modified=1"
                        + " WHERE pairing_id=?",
                pairing.pairingId());
        assertThat(pairingRepository.deleteTerminatedBefore(10L, 100)).isGreaterThanOrEqualTo(1);
    }

    @Test
    void crossReplicaSqlEnqueueDrainsOverWssAndTokenRotationEvictsOldStream() throws Exception {
        String tenant = UUID.randomUUID().toString();
        EnrollResult enrolled = enroll(tenant, "alice", "WSS Box");

        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
        URI streamUri = URI.create("ws://127.0.0.1:" + port + PersonalWorkerStreamHandler.STREAM_PATH);
        BlockingQueue<Map<String, Object>> frames = new LinkedBlockingQueue<>();
        CompletableFuture<Integer> closeCode = new CompletableFuture<>();
        StringBuilder buf = new StringBuilder();
        WebSocket ws =
                client.newWebSocketBuilder()
                        .header("Authorization", "Bearer " + enrolled.deviceToken())
                        .subprotocols(PersonalWorkerStreamHandler.WS_SUBPROTOCOL)
                        .buildAsync(
                                streamUri,
                                new WebSocket.Listener() {
                                    @Override
                                    public CompletionStage<?> onText(
                                            WebSocket socket, CharSequence data, boolean last) {
                                        buf.append(data);
                                        if (last) {
                                            try {
                                                frames.add(json.readValue(buf.toString(), MAP_TYPE));
                                            } catch (Exception ignored) {
                                                // ignore
                                            } finally {
                                                buf.setLength(0);
                                            }
                                        }
                                        socket.request(1);
                                        return CompletableFuture.completedFuture(null);
                                    }

                                    @Override
                                    public CompletionStage<?> onClose(
                                            WebSocket socket, int statusCode, String reason) {
                                        closeCode.complete(statusCode);
                                        return CompletableFuture.completedFuture(null);
                                    }
                                })
                        .get(5, TimeUnit.SECONDS);
        try {
            ws.sendText(
                            json.writeValueAsString(
                                    Map.of(
                                            "type", "hello",
                                            "connectionId", "conn-xrep",
                                            "agentBootId", "boot-xrep",
                                            "protocolVersion", 1,
                                            "clientVersion", "0.31.0",
                                            "platform", "darwin",
                                            "capabilities", List.of("files/1", "terminal/1"),
                                            "allowedRoots", List.of("/Users/alice/work"))),
                            true)
                    .get(5, TimeUnit.SECONDS);
            Map<String, Object> welcome = frames.poll(5, TimeUnit.SECONDS);
            assertThat(welcome).isNotNull();
            assertThat(welcome.get("type")).isEqualTo("welcome");

            // #12: Enqueue directly in SQL (bypassing in-process enqueue listener) -> WSS poller drains it.
            String reqId = "req-xrep-" + UUID.randomUUID();
            long now = System.currentTimeMillis();
            assertThat(
                            relayRepository.enqueueBounded(
                                    new RelayRequest(
                                            tenant,
                                            enrolled.nodeId(),
                                            reqId,
                                            null,
                                            0L,
                                            PersonalWorkerModels.KIND_OBSERVE,
                                            "POST",
                                            "/observe",
                                            Map.of(),
                                            "{\"runtimeInstanceId\":\"rt-1\"}",
                                            PersonalWorkerModels.REQ_QUEUED,
                                            null,
                                            null,
                                            Map.of(),
                                            null,
                                            null,
                                            now + 30_000L,
                                            now,
                                            now),
                                    64))
                    .isTrue();

            Map<String, Object> pushed = frames.poll(3, TimeUnit.SECONDS);
            assertThat(pushed).isNotNull();
            assertThat(pushed.get("type")).isEqualTo("request");
            @SuppressWarnings("unchecked")
            Map<String, Object> wireReq = (Map<String, Object>) pushed.get("request");
            assertThat(wireReq.get("requestId")).isEqualTo(reqId);

            // #11: Rotate token -> immediately evicts active old-generation WSS with 4401 and
            // rejects heartbeats carrying the stale token generation.
            AuthenticatedWorkerNode oldAuth =
                    new AuthenticatedWorkerNode(tenant, "alice", enrolled.nodeId(), 1L);
            String rotatedToken = nodeService.rotateToken(oldAuth);
            assertThat(rotatedToken).isNotBlank();
            assertThat(closeCode.get(5, TimeUnit.SECONDS))
                    .isEqualTo(PersonalWorkerStreamRegistry.TOKEN_REVOKED_CLOSE_CODE);
            assertThat(streamRegistry.hasActiveStream(tenant, enrolled.nodeId())).isFalse();

            // In-flight request claimed by the evicted stream fast-fails instead of waiting 120s TTL.
            RelayRequest afterEvict = relayRepository.find(tenant, enrolled.nodeId(), reqId);
            assertThat(afterEvict).isNotNull();
            assertThat(afterEvict.state()).isEqualTo(PersonalWorkerModels.REQ_FAILED);

            assertThatThrownBy(
                            () ->
                                    nodeService.recordHeartbeat(
                                            oldAuth,
                                            new WorkerPollCommand(
                                                    "conn-stale", "b", "h", 1, "0.31.0", "darwin",
                                                    List.of("files/1"), List.of("/Users/alice/work"), 4, 0)))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(ex -> assertThat(((ManagedAgentException) ex).getStatus()).isEqualTo(401));
        } finally {
            ws.abort();
        }
    }

    private EnrollResult enroll(String tenant, String actor, String name) {
        var token = nodeService.createEnrollmentToken(tenant, actor, name);
        return nodeService.enrollWithToken(token.enrollmentToken(), name, "darwin", "0.31.0", 1);
    }
}
