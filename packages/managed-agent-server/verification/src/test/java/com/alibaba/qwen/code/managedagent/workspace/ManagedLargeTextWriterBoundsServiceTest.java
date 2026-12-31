package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONWriter;
import com.alibaba.qwen.code.managedagent.channel.ManagedChannelService;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ChannelPolicy;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.RegisterChannelRequest;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelDeliveryRepository;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelRouteRepository;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ChannelSegmentRepository;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.extensions.ManagedSkillGrantAuthorizer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ChannelInstanceStore;
import com.alibaba.qwen.code.managedagent.repository.ClientFilesRelay;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.managedagent.session.ClientFilesRelayService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.provisioning.ssh.SshConnectionManager;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.validation.Validation;
import jakarta.validation.Validator;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedLargeTextWriterBoundsServiceTest {
    private static final ObjectMapper JSON_MAPPER = new ObjectMapper();

    @Test
    void clientFilesRelayServiceClampsOverConfiguredPayloadLimitToMediumtextCeiling() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getClientFiles().setEnabled(true);
        properties.getClientFiles().setRelayUrl("http://127.0.0.1:4170");
        properties.getClientFiles().setMaxPayloadBytes(ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES + 1024);

        ClientFilesRelay relay = mock(ClientFilesRelay.class);
        when(relay.find("tenant", "session")).thenReturn(
                new Binding(
                        "tenant", "session", "actor", 1L, "active", "server-1",
                        DigestUtils.sha256Hex("secret-token"),
                        System.currentTimeMillis() + 60_000L, 1L, 1L, "conn-1"));

        ManagedAgentService agentService = mock(ManagedAgentService.class);
        ContextBinding wsBinding = new ContextBinding("tenant", "ws-1", 1L, "st-1", ".", "cfg-1", 1L);
        when(agentService.requireReadableSession("tenant", "actor", "session")).thenReturn(
                new SessionRecord(
                        "tenant", "session", "agent-1", "rev-1", "Title", "ACTIVE",
                        null, null, 0L, 0L, 0L, 1L, 1L, null, 1L, wsBinding,
                        "default", null, null, 0, null));
        ManagedWorkspaceRegistry workspaces = mock(ManagedWorkspaceRegistry.class);
        when(workspaces.accessOf("tenant", "actor", "ws-1")).thenReturn(WorkspaceAccess.OWNER);

        ExecutorService executor = Executors.newSingleThreadExecutor();
        ClientFilesRelayService service = new ClientFilesRelayService(
                relay,
                agentService,
                workspaces,
                properties,
                mock(HarnessConnector.class),
                JSON_MAPPER,
                executor);
        try {
            String oversized = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\""
                    + "x".repeat(ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES) + "\"}";
            assertThatThrownBy(() -> service.respond(
                    "tenant", "actor", "session", 1L, "conn-1", "req-1", oversized, null))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(error -> {
                        ManagedAgentException ex = (ManagedAgentException) error;
                        assertThat(ex.getStatus()).isEqualTo(400);
                        assertThat(ex.getCode()).isEqualTo("client_files_payload_too_large");
                    });
        } finally {
            executor.shutdownNow();
        }
    }

    @Test
    void channelPolicyBoundsAllowedSendersBothViaBeanValidationAndServiceRegister() {
        Validator validator = Validation.buildDefaultValidatorFactory().getValidator();
        ChannelPolicy ok = new ChannelPolicy("slack", "allowlist", List.of("u".repeat(256)), "followup");
        assertThat(validator.validate(ok)).isEmpty();

        ChannelPolicy tooLongSender = new ChannelPolicy("slack", "allowlist", List.of("u".repeat(257)), "followup");
        assertThat(validator.validate(tooLongSender)).isNotEmpty();

        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getChannels().setEnabled(true);
        ManagedChannelService service = new ManagedChannelService(
                mock(ChannelInstanceStore.class),
                mock(ChannelRouteRepository.class),
                mock(ChannelDeliveryRepository.class),
                mock(ChannelSegmentRepository.class),
                mock(ManagedAgentService.class),
                mock(ManagedWorkspaceRegistry.class),
                mock(HarnessConnector.class),
                JSON_MAPPER,
                properties);

        RegisterChannelRequest badSenderReq = new RegisterChannelRequest(
                "slack", "acct-1", 1L, "actor-1", "ws-1", ".", tooLongSender, null);
        assertThatThrownBy(() -> service.register("tenant", "ch-1", badSenderReq))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_request");
                });

        List<String> tooManySenders = Collections.nCopies(1025, "user-1");
        RegisterChannelRequest badCountReq = new RegisterChannelRequest(
                "slack", "acct-1", 1L, "actor-1", "ws-1", ".",
                new ChannelPolicy("slack", "allowlist", tooManySenders, "followup"), null);
        assertThatThrownBy(() -> service.register("tenant", "ch-1", badCountReq))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("invalid_request"));
    }

    @Test
    void sshWorkspaceServiceRejectsUnexpectedIdentityKeysAndOverlongPlatform() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        properties.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node(
                "mac", "Mac", "test-host", "/node", "/cli.js", "/state",
                List.of("/work"), 41270, "0.25.1",
                List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        var source = new DriverManagerDataSource("jdbc:h2:mem:ssh-bounds-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        var store = new JdbcSshWorkspaceStore(new ManagedSchemaJdbcTemplate(source),
                new DataSourceTransactionManager(source));
        var connections = mock(SshConnectionManager.class);

        Map<String, Object> extraKeyIdentity = new LinkedHashMap<>();
        extraKeyIdentity.put("root", "/work/project");
        extraKeyIdentity.put("hostId", "host-1");
        extraKeyIdentity.put("device", "1");
        extraKeyIdentity.put("inode", "2");
        extraKeyIdentity.put("birthTime", "2026-01-01T00:00:00Z");
        extraKeyIdentity.put("extra", "nope");
        when(connections.bootstrap(any(), any())).thenReturn(Map.of(
                "qwenVersion", "0.25.1",
                "platform", "darwin",
                "identity", extraKeyIdentity));

        try (var service = new SshWorkspaceService(properties, store, connections)) {
            var op1 = store.begin("tenant", "actor", "idem-extra", "mac", "/work/project", "Project");
            service.register("tenant", "actor", op1.operationId());
            var failed1 = store.get("tenant", "actor", op1.operationId());
            assertThat(failed1.status()).isEqualTo("failed");
            assertThat(failed1.failureCode()).isEqualTo("ssh_runtime_identity_mismatch");
        }

        Map<String, Object> validIdentity = Map.of(
                "root", "/work/project",
                "hostId", "host-1",
                "device", "1",
                "inode", "2",
                "birthTime", "2026-01-01T00:00:00Z");
        when(connections.bootstrap(any(), any())).thenReturn(Map.of(
                "qwenVersion", "0.25.1",
                "platform", "p".repeat(65),
                "identity", validIdentity));

        try (var service = new SshWorkspaceService(properties, store, connections)) {
            var op2 = store.begin("tenant", "actor", "idem-platform", "mac", "/work/project", "Project");
            service.register("tenant", "actor", op2.operationId());
            var failed2 = store.get("tenant", "actor", op2.operationId());
            assertThat(failed2.status()).isEqualTo("failed");
            assertThat(failed2.failureCode()).isEqualTo("ssh_runtime_identity_mismatch");
        }
    }

    @Test
    void sshSessionWorktreeOperationsRejectsUnexpectedTargetKeysBlankAnchorsAndOversizedIdentity() {
        SshWorkspaceService ssh = mock(SshWorkspaceService.class);
        SshSessionWorktreeOperations ops = new SshSessionWorktreeOperations(ssh);
        ContextBinding binding = new ContextBinding("tenant", "ws-1", 1L, "st-1", ".", "cfg-1", 1L);
        Plan plan = new Plan(
                "tenant", "ws-1", 1L, "st-1", ".", "cfg-1", 1L,
                "/work", "d1:i1:t1", ".", ".", "/work/.git", "common-id",
                null, "0".repeat(40), "wt-1", "/work/.wt/wt-1", ".", "branch-1",
                null, "mac");

        when(ssh.bootstrapWorktree(eq(binding), eq("worktree-verify"), any())).thenReturn(Map.of(
                "exists", true,
                "gitdir", "/work/.git/worktrees/wt-1",
                "target", Map.of("device", "1", "inode", "2", "unexpected", "boom")));
        assertThatThrownBy(() -> ops.verifyExisting(binding, plan))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("worktree_identity_conflict"));

        when(ssh.bootstrapWorktree(eq(binding), eq("worktree-verify"), any())).thenReturn(Map.of(
                "exists", true,
                "gitdir", "/work/.git/worktrees/wt-1",
                "target", Map.of("device", "1", "inode", "   ")));
        assertThatThrownBy(() -> ops.verifyExisting(binding, plan))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("worktree_identity_conflict"));

        when(ssh.bootstrapWorktree(eq(binding), eq("worktree-verify"), any())).thenReturn(Map.of(
                "exists", true,
                "gitdir", "g".repeat(66_000),
                "target", Map.of("device", "1", "inode", "2")));
        assertThatThrownBy(() -> ops.verifyExisting(binding, plan))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("worktree_identity_conflict"));
    }

    @Test
    void skillGrantAuthorizerRejectsPermissionDeclarationsOverMediumtextLimit() {
        ManagedSkillGrantAuthorizer authorizer = new ManagedSkillGrantAuthorizer(
                mock(ExtensionPackageRepository.class),
                mock(ManagedWorkspaceRegistry.class),
                mock(ManagedExtensionRecordStore.class),
                mock(ManagedExtensionPermissionPolicy.class),
                new ManagedAgentProperties(),
                JSON_MAPPER);

        ObjectNode descriptor = JSON_MAPPER.createObjectNode();
        ArrayNode skills = descriptor.putObject("inspection").putArray("skills");
        ObjectNode skill = skills.addObject();
        skill.put("name", "huge-skill");
        ArrayNode rules = skill.putArray("allowedTools");
        String chunk = "r".repeat(100_000);
        for (int i = 0; i < 170; i++) {
            rules.add(chunk);
        }

        assertThatThrownBy(() -> authorizer.extractPermissionDeclarationsJson(descriptor))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("extension_permission_declarations_too_large");
                });
    }

    @Test
    void childWorkspaceServiceBoundsConflictPathsWithoutThrowingAndPreservesSurrogatePairs() throws Exception {
        // Surrogate pair sitting across the truncation boundary must not leave a lone high surrogate.
        String emoji = "\uD83D\uDE00";
        String boundaryPath = "a".repeat(ChildWorkspaceService.MAX_CONFLICT_PATH_CHARS - 1) + emoji + "tail";
        List<String> boundedBoundary = ChildWorkspaceService.boundConflictPaths(List.of(boundaryPath));
        assertThat(boundedBoundary).hasSize(1);
        assertThat(boundedBoundary.getFirst()).hasSize(ChildWorkspaceService.MAX_CONFLICT_PATH_CHARS - 1);

        // Many control-char heavy paths are omitted cleanly once the 4 MiB JSON byte budget is reached.
        String controlHeavy = "\u0001".repeat(ChildWorkspaceService.MAX_CONFLICT_PATH_CHARS);
        List<String> many = new ArrayList<>();
        for (int i = 0; i < 120; i++) {
            many.add(controlHeavy);
        }
        List<String> bounded = ChildWorkspaceService.boundConflictPaths(many);
        assertThat(bounded).isNotEmpty();
        assertThat(bounded.size()).isLessThan(100);
        byte[] serialized = JSON_MAPPER.writeValueAsBytes(bounded);
        assertThat(serialized.length).isLessThanOrEqualTo(ChildWorkspaceService.MAX_CONFLICT_PATHS_BYTES);
    }

    @Test
    void runtimeStageStoreEncodeEntryJsonPreservesNullsAndRejectsOversizedEntries() {
        Map<String, Object> valid = new LinkedHashMap<>();
        valid.put("kind", "terminal");
        valid.put("captureReason", null);
        String encoded = RuntimeStageStore.encodeEntryJson(valid);
        assertThat(encoded).contains("\"captureReason\":null");

        Map<String, Object> oversized = Map.of("payload", "x".repeat(RuntimeStageStore.MAX_ENTRY_JSON_BYTES));
        assertThatThrownBy(() -> RuntimeStageStore.encodeEntryJson(oversized))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("entry_json");
    }

    @Test
    void toolExecutionRecordRejectsBigDecimalPlainAmplificationAndOversizedReferenceOrResult() {
        // 9,000 copies of 1E2048 occupy ~63 KiB in scientific form but expand to ~18.4 MiB in plain form.
        List<Object> amplified = Collections.nCopies(9_000, new BigDecimal("1E2048"));
        Map<String, Object> oversizedRef = new LinkedHashMap<>();
        oversizedRef.put("sessionId", "rs-1");
        oversizedRef.put("promptId", "turn-1");
        oversizedRef.put("callId", "call-1");
        oversizedRef.put("argsDigest", "digest-1");
        oversizedRef.put("amplified", amplified);

        assertThatThrownBy(() -> ToolExecutionRecord.prepared(
                "exec-1", "rs-1:call-1", "bind-1", 1L, "hs-1", "rs-1", "turn-1", "call-1",
                "digest-1", oversizedRef))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("reference");

        Map<String, Object> validRef = Map.of(
                "sessionId", "rs-1",
                "promptId", "turn-1",
                "callId", "call-1",
                "argsDigest", "digest-1");
        ToolExecutionRecord record = ToolExecutionRecord.prepared(
                "exec-1", "rs-1:call-1", "bind-1", 1L, "hs-1", "rs-1", "turn-1", "call-1",
                "digest-1", validRef);
        // Hot-path state/version/dispatch transitions succeed cleanly.
        ToolExecutionRecord dispatched = record
                .withDispatch("owner-1", Instant.now().plus(Duration.ofSeconds(30)), 1L,
                        ToolExecutionRecord.State.DISPATCHING)
                .authorizeDispatch(1L)
                .withVersion(2L);
        assertThat(dispatched.getVersion()).isEqualTo(2L);

        Map<String, Object> oversizedResult = new LinkedHashMap<>();
        oversizedResult.put("executionStatus", "success");
        oversizedResult.put("amplified", amplified);
        assertThatThrownBy(() -> dispatched.withResult(oversizedResult, 1L, Instant.now()))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("result");

        // Exact plain-decimal length matches Fastjson2 WriteBigDecimalAsPlain across edge cases.
        for (BigDecimal decimal : List.of(
                BigDecimal.ZERO,
                new BigDecimal("0.00"),
                new BigDecimal("0E+5"),
                new BigDecimal("-0.05"),
                new BigDecimal("12.34"),
                new BigDecimal("1E2048"),
                new BigDecimal("1E-5"))) {
            Map<String, Object> sample = Map.of("n", decimal);
            String encoded = JSON.toJSONString(sample, JSONWriter.Feature.WriteNulls,
                    JSONWriter.Feature.WriteBigDecimalAsPlain);
            int exactBytes = encoded.getBytes(StandardCharsets.UTF_8).length;
            assertThatCode(() -> BrokerValues.requireJsonUtf8BytesWithinLimit(sample, exactBytes, true, "sample"))
                    .doesNotThrowAnyException();
            assertThatThrownBy(() -> BrokerValues.requireJsonUtf8BytesWithinLimit(
                    sample, exactBytes - 1, true, "sample"))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }
}
