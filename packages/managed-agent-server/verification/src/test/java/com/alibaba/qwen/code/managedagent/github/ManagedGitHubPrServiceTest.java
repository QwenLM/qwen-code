package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.channel.ManagedChannelService;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ChannelCredential;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ChannelPolicy;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.RegisterChannelRequest;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.BindSessionPrCommand;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.InternalCreatedPr;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionPr;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelDeliveryRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelInstanceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelRouteRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelSegmentRepository;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionPrStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.managedagent.repository.ChannelInstanceStore.ChannelInstance;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.Source;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedGitHubPrServiceTest {
    private static final String TENANT = "tenant-gh";
    private static final String WORKSPACE = "ws-gh-1";
    private static final String SESSION = "sess-gh-1";
    private static final String ACTOR = "actor-op";

    private JdbcTemplate jdbc;
    private ObjectMapper json;
    private JdbcManagedSessionPrStore prStore;
    private JdbcWorkspaceGitHubCredentialStore credentialStore;
    private ManagedAgentService sessions;
    private ManagedWorkspaceRegistry workspaces;
    private ManagedSessionStore internalSessions;
    private WorkspaceGitHubExecutor executor;
    private ManagedAgentProperties properties;
    private ManagedGitHubPrService service;

    @Test
    void previewCredentialBindsTheEncryptedRevisionWithoutFallback() {
        assertThat(credentialStore.workspaceToken(TENANT, WORKSPACE)).isNull();
        credentialStore.setWorkspaceCredential(TENANT, WORKSPACE, "private-key", "example.org", true);
        assertThat(credentialStore.workspaceToken(TENANT, WORKSPACE)).isNull();
        credentialStore.setWorkspaceCredential(TENANT, WORKSPACE, "private-key", "github.com", true);
        var first = credentialStore.workspaceToken(TENANT, WORKSPACE);
        assertThat(first.token()).isEqualTo("private-key");
        assertThat(first.toString()).doesNotContain(first.token(), first.generation());
        assertThat(credentialStore.workspaceToken(TENANT, WORKSPACE)).isEqualTo(first);
        credentialStore.clearWorkspaceCredential(TENANT, WORKSPACE, true);
        assertThat(credentialStore.workspaceToken(TENANT, WORKSPACE)).isNull();
        credentialStore.setWorkspaceCredential(TENANT, WORKSPACE, "private-key", null, true);
        assertThat(credentialStore.workspaceToken(TENANT, WORKSPACE).generation()).isNotEqualTo(first.generation());
    }

    @BeforeEach
    void setUp() {
        var source = new DriverManagerDataSource(
                "jdbc:h2:mem:managed-gh-" + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
                "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new JdbcTemplate(source);
        var tx = new DataSourceTransactionManager(source);
        json = new ObjectMapper();
        var protector = new AesGcmSecretProtector("key-1", new byte[32]);
        prStore = new JdbcManagedSessionPrStore(jdbc, tx, json);
        credentialStore = new JdbcWorkspaceGitHubCredentialStore(jdbc, tx, json, protector);
        sessions = mock(ManagedAgentService.class);
        workspaces = mock(ManagedWorkspaceRegistry.class);
        internalSessions = mock(ManagedSessionStore.class);
        executor = mock(WorkspaceGitHubExecutor.class);
        properties = new ManagedAgentProperties();
        service = new ManagedGitHubPrService(
                sessions, workspaces, prStore, credentialStore, executor, internalSessions, properties, json, true);

        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, 'storage-1', 'repo', ?, ?, 'ACTIVE', 1, 1)",
                TENANT, WORKSPACE, "cfg".getBytes(), "pol".getBytes());
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, agent_revision, title, status,"
                        + " harness_boot_id, harness_event_epoch, harness_last_event_id, version,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref,"
                        + " approval_mode, tool_profile, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'agent-1', '1', 'test', 'ACTIVE', 'boot', 'ep', 0, 1,"
                        + " ?, 1, 'storage-1', '.', ?, 1, ?, ?, 'default', 'hosted-workspace-files/1', 1, 1)",
                TENANT, SESSION, WORKSPACE, "ctx".getBytes(), "cfg".getBytes(), "pol".getBytes());

        ContextBinding binding = new ContextBinding(TENANT, WORKSPACE, 1L, "storage-1", ".", "cfg", 1);
        SessionRecord session = new SessionRecord(
                TENANT, SESSION, "agent-1", "1", "test", "ACTIVE", "boot", "ep",
                0L, 0L, 0L, 1L, 1L, null, 1L, binding, "default", "workspace", null, 0);
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(session);
        when(workspaces.canRead(TENANT, ACTOR, WORKSPACE)).thenReturn(true);
        when(workspaces.accessOf(TENANT, ACTOR, WORKSPACE)).thenReturn(WorkspaceAccess.OPERATOR);
    }

    @Test
    void credentialResolutionFollowsWorkspaceThenActiveChannelThenLocalFallback() {
        // Remote default: fail closed (NONE)
        assertThat(credentialStore.resolve(TENANT, WORKSPACE, false).source()).isEqualTo(Source.NONE);
        // Local mode enabled: falls back to LOCAL_GH
        assertThat(credentialStore.resolve(TENANT, WORKSPACE, true).source()).isEqualTo(Source.LOCAL_GH);

        // Active GitHub channel token provides fallback when workspace token is unset
        insertChannel("ch-gh-1", "github", "active", 1L);
        credentialStore.setChannelCredential(TENANT, WORKSPACE, "ch-gh-1", 1L, "ghp_channel_token", "github.com");
        var fromChannel = credentialStore.resolve(TENANT, WORKSPACE, false);
        assertThat(fromChannel.source()).isEqualTo(Source.CHANNEL);
        assertThat(fromChannel.token()).isEqualTo("ghp_channel_token");

        // Workspace explicit token takes precedence over channel token
        var status = credentialStore.setWorkspaceCredential(
                TENANT, WORKSPACE, "ghp_workspace_token", "ghe.internal", false);
        assertThat(status.configured()).isTrue();
        assertThat(status.source()).isEqualTo(Source.WORKSPACE);
        assertThat(status.host()).isEqualTo("ghe.internal");
        var fromWorkspace = credentialStore.resolve(TENANT, WORKSPACE, false);
        assertThat(fromWorkspace.source()).isEqualTo(Source.WORKSPACE);
        assertThat(fromWorkspace.token()).isEqualTo("ghp_workspace_token");
        assertThat(fromWorkspace.host()).isEqualTo("ghe.internal");

        // Stored rows never contain plaintext token
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT encrypted_values, configured_keys_json FROM ma_extension_settings WHERE tenant_id = ?",
                TENANT);
        for (Map<String, Object> row : rows) {
            assertThat(String.valueOf(row.get("encrypted_values"))).doesNotContain("ghp_workspace_token");
            assertThat(String.valueOf(row.get("configured_keys_json"))).doesNotContain("ghp_workspace_token");
        }

        // Clearing workspace credential falls back to active channel again
        var afterClear = credentialStore.clearWorkspaceCredential(TENANT, WORKSPACE, false);
        assertThat(afterClear.configured()).isTrue();
        assertThat(afterClear.source()).isEqualTo(Source.CHANNEL);

        // Disconnecting the channel drops fallback back to NONE in remote mode
        jdbc.update("UPDATE ma_channel_instance SET state = 'disconnected' WHERE channel_id = ?", "ch-gh-1");
        assertThat(credentialStore.resolve(TENANT, WORKSPACE, false).source()).isEqualTo(Source.NONE);
    }

    @Test
    void remoteModeFailsClosedWithoutCredentialsAndNeverInvokesWorker() {
        assertThatThrownBy(() -> service.listWorkspacePrs(TENANT, ACTOR, WORKSPACE, ".", "open", null, null, 20))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("github_credential_required");
                });
        verifyNoInteractions(executor);
    }

    @Test
    void validatesNegotiationBeforeNormalizingDefaultsAndKeepsLegacyReadsLive() {
        for (var extra : List.of(Map.of("cacheMode", "revalidate"), Map.of("cacheMode", "unknown"),
                Map.of("refresh", true), Map.of("cacheMode", "prefer", "ifEntryId", "x"),
                Map.of("cacheMode", "revalidate", "ifEntryId", "x", "refresh", true),
                Map.of("cacheMode", "prefer", "limit", 30.1), Map.of("cacheMode", "prefer", "author", ""),
                Map.of("cacheMode", "prefer", "search", "-x"), Map.of("cacheMode", "prefer", "refresh", "true"))) {
            var request = new java.util.HashMap<String, Object>(extra);
            request.put("workspaceId", WORKSPACE);
            assertThatThrownBy(() -> service.listWorkspacePrs(TENANT, ACTOR, request))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(400));
        }
        verifyNoInteractions(executor);
        var ok = Map.<String, Object>of("kind", "ok");
        when(executor.list(eq(TENANT), eq(ACTOR), any(), any(), eq(true), eq(30), any(), any())).thenReturn(ok);
        for (var query : List.of(Map.of("workspaceId", WORKSPACE, "cacheMode", "prefer"),
                Map.of("workspaceId", WORKSPACE, "cacheMode", "prefer", "state", "open", "limit", 30))) {
            assertThat(service.listWorkspacePrs(TENANT, ACTOR, new java.util.HashMap<>(query))).isSameAs(ok);
        }
        var nullable = new java.util.HashMap<String, Object>(Map.of("workspaceId", WORKSPACE, "cacheMode", "prefer"));
        nullable.put("state", null);
        nullable.put("limit", null);
        nullable.put("cwdRelative", null);
        nullable.put("author", null);
        nullable.put("search", null);
        assertThat(service.listWorkspacePrs(TENANT, ACTOR, nullable)).isSameAs(ok);
        properties.getRuntimeBroker().setLocalGithubAuthEnabled(true);
        when(executor.execute(eq(TENANT), eq(ACTOR), eq(null), eq(WORKSPACE), eq("."), any())).thenReturn(ok);
        assertThat(service.listWorkspacePrs(TENANT, ACTOR, Map.of("workspaceId", WORKSPACE))).isSameAs(ok);
    }

    @Test
    void enforcesOpenApiLengthBoundsOnNegotiatedListRequests() {
        String maxWorkspace = "w".repeat(128);
        String overWorkspace = "w".repeat(129);
        String maxCwd = "a".repeat(1024);
        String overCwd = "a".repeat(1025);
        String unicodeCwd600 = "\uD834\uDD1E".repeat(600);
        String unicodeCwd1024 = "\uD834\uDD1E".repeat(1024);
        String unicodeCwd1025 = "\uD834\uDD1E".repeat(1025);
        for (var invalid : List.of(
                Map.<String, Object>of("workspaceId", "", "cacheMode", "prefer"),
                Map.<String, Object>of("workspaceId", " ", "cacheMode", "prefer"),
                Map.<String, Object>of("workspaceId", overWorkspace, "cacheMode", "prefer"),
                Map.<String, Object>of("workspaceId", WORKSPACE, "cwdRelative", overCwd, "cacheMode", "prefer"),
                Map.<String, Object>of("workspaceId", WORKSPACE, "cwdRelative", unicodeCwd1025,
                        "cacheMode", "prefer"))) {
            assertThatThrownBy(() -> service.listWorkspacePrs(TENANT, ACTOR, invalid))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(400);
                        assertThat(error.getCode()).isEqualTo("invalid_request");
                        assertThat(error.getMessage()).isEqualTo("Invalid GitHub list request.");
                    });
        }
        verifyNoInteractions(executor);
        when(workspaces.canRead(TENANT, ACTOR, maxWorkspace)).thenReturn(true);
        var ok = Map.<String, Object>of("kind", "ok");
        when(executor.list(eq(TENANT), eq(ACTOR), any(), any(), eq(true), eq(30), any(), any())).thenReturn(ok);
        assertThat(service.listWorkspacePrs(TENANT, ACTOR,
                Map.of("workspaceId", maxWorkspace, "cacheMode", "prefer"))).isSameAs(ok);
        assertThat(service.listWorkspacePrs(TENANT, ACTOR,
                Map.of("workspaceId", WORKSPACE, "cwdRelative", maxCwd, "cacheMode", "prefer"))).isSameAs(ok);
        assertThat(service.listWorkspacePrs(TENANT, ACTOR,
                Map.of("workspaceId", WORKSPACE, "cwdRelative", unicodeCwd600, "cacheMode", "prefer"))).isSameAs(ok);
        assertThat(service.listWorkspacePrs(TENANT, ACTOR,
                Map.of("workspaceId", WORKSPACE, "cwdRelative", unicodeCwd1024, "cacheMode", "prefer"))).isSameAs(ok);
    }

    @Test
    void enforcesOpenApiCodePointBoundsForSearchAndIfEntryId() {
        String search256 = "\uD834\uDD1E".repeat(256);
        String search257 = "\uD834\uDD1E".repeat(257);
        String entryId128 = "\uD834\uDD1E".repeat(128);
        String entryId129 = "\uD834\uDD1E".repeat(129);
        for (var invalid : List.of(
                Map.<String, Object>of("workspaceId", WORKSPACE, "search", search257, "cacheMode", "prefer"),
                Map.<String, Object>of("workspaceId", WORKSPACE, "search", "s".repeat(257), "cacheMode", "prefer"),
                Map.<String, Object>of("workspaceId", WORKSPACE, "ifEntryId", entryId129,
                        "refresh", true, "cacheMode", "prefer"),
                Map.<String, Object>of("workspaceId", WORKSPACE, "ifEntryId", "i".repeat(129),
                        "refresh", true, "cacheMode", "prefer"))) {
            assertThatThrownBy(() -> service.listWorkspacePrs(TENANT, ACTOR, invalid))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(400);
                        assertThat(error.getCode()).isEqualTo("invalid_request");
                        assertThat(error.getMessage()).isEqualTo("Invalid GitHub list request.");
                    });
        }
        verifyNoInteractions(executor);
        when(workspaces.canRead(TENANT, ACTOR, WORKSPACE)).thenReturn(true);
        var ok = Map.<String, Object>of("kind", "ok");
        when(executor.list(eq(TENANT), eq(ACTOR), any(), any(), eq(false), eq(30), any(), any())).thenReturn(ok);
        when(executor.list(eq(TENANT), eq(ACTOR), any(), any(), eq(true), eq(30), any(), any())).thenReturn(ok);
        assertThat(service.listWorkspacePrs(TENANT, ACTOR,
                Map.of("workspaceId", WORKSPACE, "search", search256, "cacheMode", "prefer"))).isSameAs(ok);
        assertThat(service.listWorkspacePrs(TENANT, ACTOR,
                Map.of("workspaceId", WORKSPACE, "ifEntryId", entryId128,
                        "refresh", true, "cacheMode", "prefer"))).isSameAs(ok);
    }

    @Test
    void localModeAllowsHostGhFallbackWhenExplicitlyEnabled() {
        properties.getRuntimeBroker().setLocalGithubAuthEnabled(true);
        AtomicReference<Map<String, Object>> captured = new AtomicReference<>();
        when(executor.execute(eq(TENANT), eq(ACTOR), eq(null), eq(WORKSPACE), eq("."), any()))
                .thenAnswer(inv -> {
                    captured.set(inv.getArgument(5));
                    return Map.of("protocolVersion", 1, "kind", "ok", "prs", List.of(), "truncated", false);
                });

        Map<String, Object> result = service.listWorkspacePrs(TENANT, ACTOR, WORKSPACE, ".", "open", null, null, 15);
        assertThat(result.get("kind")).isEqualTo("ok");
        assertThat(captured.get().get("auth")).isEqualTo(Map.of("mode", "local_gh"));
    }

    @Test
    void bindOfflineByUrlRefreshViaWorkerAndUnbindPersistAndProject() {
        // Offline URL bind works even without credentials in remote mode
        var bound = service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/repo/pull/42/files",
                null, null, null, null, null, null, "author"));
        assertThat(bound.prs()).hasSize(1);
        WebShellSessionPr pr = bound.prs().getFirst();
        assertThat(pr.number()).isEqualTo(42);
        assertThat(pr.url()).isEqualTo("https://github.com/org/repo/pull/42");
        assertThat(pr.role()).isEqualTo("author");

        // Batch query projects the bound PR and isolates across tenants
        assertThat(prStore.findSessionPrs(TENANT, List.of(SESSION)).get(SESSION)).hasSize(1);
        assertThat(prStore.findSessionPrs("other-tenant", List.of(SESSION))).isEmpty();

        // Configure workspace token and refresh state + activity via shared worker
        service.setWorkspaceCredential(TENANT, ACTOR, WORKSPACE, "ghp_refresh_tok", null, false);
        when(executor.execute(eq(TENANT), eq(ACTOR), eq(null), eq(WORKSPACE), eq("."), any()))
                .thenReturn(Map.of(
                        "protocolVersion", 1,
                        "kind", "ok",
                        "results", List.of(Map.of(
                                "requestedUrl", "https://github.com/org/repo/pull/42",
                                "url", "https://github.com/org/repo/pull/42",
                                "kind", "ok",
                                "state", "open",
                                "isDraft", false,
                                "headRefName", "feat/shared-gh",
                                "baseRefName", "main",
                                "mergeStateStatus", "clean",
                                "activity", Map.of("checks", "passing", "reviewDecision", "approved")))));

        var refreshed = service.refreshSessionPrs(TENANT, ACTOR, SESSION);
        assertThat(refreshed.prs()).hasSize(1);
        WebShellSessionPr updated = refreshed.prs().getFirst();
        assertThat(updated.state()).isEqualTo("open");
        assertThat(updated.headRefName()).isEqualTo("feat/shared-gh");
        assertThat(updated.activity().path("checks").asText()).isEqualTo("passing");

        // Unbind removes PR
        var afterUnbind = service.unbindSessionPr(TENANT, ACTOR, SESSION, 42, null);
        assertThat(afterUnbind.prs()).isEmpty();
        assertThat(prStore.findSessionPrs(TENANT, SESSION)).isEmpty();
    }

    @Test
    void bindByNumberUsesSessionScopedLocatorAndPersistsResolvedPr() {
        service.setWorkspaceCredential(TENANT, ACTOR, WORKSPACE, "ghp_bind_tok", null, false);
        when(executor.execute(eq(TENANT), eq(ACTOR), eq(SESSION), isNull(), isNull(), any()))
                .thenReturn(Map.of(
                        "protocolVersion", 1,
                        "kind", "ok",
                        "pr", Map.of(
                                "number", 321,
                                "url", "https://github.com/org/repo/pull/321",
                                "state", "open")));

        var result = service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "#321", null, null, null, null, null, null, null));

        assertThat(result.prs()).hasSize(1);
        assertThat(result.prs().getFirst().number()).isEqualTo(321);
        verify(executor).execute(eq(TENANT), eq(ACTOR), eq(SESSION), isNull(), isNull(), any());
    }

    @Test
    void bindByNumberRejectsMalformedWorkerPayloadWithoutPersisting() {
        service.setWorkspaceCredential(TENANT, ACTOR, WORKSPACE, "ghp_bind_tok", null, false);
        List<Map<String, Object>> malformed = List.of(
                Map.of("url", "https://github.com/org/repo/pull/321", "state", "open"),
                Map.<String, Object>of(
                        "number", "321", "url", "https://github.com/org/repo/pull/321", "state", "open"),
                Map.of("number", 321, "state", "open"),
                Map.of("number", 321, "url", "https://github.com/org/repo/pull/999", "state", "open"),
                Map.of("number", 321, "url", "file:///tmp/pull/321", "state", "open"));
        for (Map<String, Object> pr : malformed) {
            when(executor.execute(eq(TENANT), eq(ACTOR), eq(SESSION), isNull(), isNull(), any()))
                    .thenReturn(Map.of("protocolVersion", 1, "kind", "ok", "pr", pr));
            assertThatThrownBy(() -> service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                    SESSION, "#321", null, null, null, null, null, null, null)))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(err -> {
                        var ex = (ManagedAgentException) err;
                        assertThat(ex.getStatus()).isEqualTo(404);
                        assertThat(ex.getCode()).isEqualTo("pr_not_found");
                    });
        }
        assertThat(prStore.findSessionPrs(TENANT, SESSION)).isEmpty();
    }

    @Test
    void refreshIgnoresMalformedOrMismatchedWorkerUrlAndKeepsCanonicalBinding() {
        service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/repo/pull/42",
                null, null, "open", null, null, null, "author"));
        service.setWorkspaceCredential(TENANT, ACTOR, WORKSPACE, "ghp_refresh_tok", null, false);
        for (String workerUrl : List.of(
                "https://github.com/org/repo/pull/99",
                "file:///tmp/pull/42",
                "javascript:alert(1)")) {
            when(executor.execute(eq(TENANT), eq(ACTOR), eq(null), eq(WORKSPACE), eq("."), any()))
                    .thenReturn(Map.of(
                            "protocolVersion", 1,
                            "kind", "ok",
                            "results", List.of(Map.of(
                                    "requestedUrl", "https://github.com/org/repo/pull/42",
                                    "url", workerUrl,
                                    "kind", "ok",
                                    "state", "merged"))));
            var refreshed = service.refreshSessionPrs(TENANT, ACTOR, SESSION);
            WebShellSessionPr pr = refreshed.prs().getFirst();
            assertThat(pr.number()).isEqualTo(42);
            assertThat(pr.url()).isEqualTo("https://github.com/org/repo/pull/42");
            assertThat(pr.state()).isEqualTo("merged");
        }
    }

    @Test
    void internalAutoCaptureAuthorizesWriterInsideWriteTransactionAndBlocksStaleWriter() {
        AtomicReference<Boolean> txActiveDuringAuthorize = new AtomicReference<>(false);
        org.mockito.Mockito.doAnswer(inv -> {
            txActiveDuringAuthorize.set(TransactionSynchronizationManager.isActualTransactionActive());
            return null;
        }).when(internalSessions).authorizeOrdinary(eq(TENANT), eq(SESSION), eq("writer-tok"), any());

        var recorded = service.recordCreatedPrsInternal(
                TENANT, SESSION, "writer-tok", WORKSPACE, "writer-1", 3L,
                List.of(new InternalCreatedPr(99, "https://github.com/org/repo/pull/99", "open", "feat/auto")));
        verify(internalSessions).authorizeOrdinary(eq(TENANT), eq(SESSION), eq("writer-tok"), any());
        assertThat(txActiveDuringAuthorize.get()).isTrue();
        assertThat(recorded.prs()).hasSize(1);
        assertThat(recorded.prs().getFirst().number()).isEqualTo(99);
        assertThat(recorded.prs().getFirst().source()).isEqualTo("create");
        assertThat(recorded.prs().getFirst().headRefName()).isEqualTo("feat/auto");

        // After writer takeover / draining, authorizeOrdinary fails inside the same transaction and commits nothing
        org.mockito.Mockito.doThrow(new ManagedAgentException(409, "writer_conflict", "Writer lease superseded."))
                .when(internalSessions).authorizeOrdinary(eq(TENANT), eq(SESSION), eq("stale-tok"), any());
        assertThatThrownBy(() -> service.recordCreatedPrsInternal(
                TENANT, SESSION, "stale-tok", WORKSPACE, "writer-old", 2L,
                List.of(new InternalCreatedPr(100, "https://github.com/org/repo/pull/100", "open", "feat/stale"))))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getStatus()).isEqualTo(409));
        assertThat(prStore.findSessionPrs(TENANT, SESSION))
                .extracting(WebShellSessionPr::number)
                .containsExactly(99);
    }

    @Test
    void refreshPreservesConcurrentBindAndUnbindWithoutResurrectingUnboundPrs() {
        service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/repo/pull/1",
                null, null, "open", null, null, null, "author"));
        service.setWorkspaceCredential(TENANT, ACTOR, WORKSPACE, "ghp_refresh_tok", null, false);

        when(executor.execute(eq(TENANT), eq(ACTOR), eq(null), eq(WORKSPACE), eq("."), any()))
                .thenAnswer(inv -> {
                    // While refresh is waiting on GitHub, concurrently unbind #1 and bind #2
                    service.unbindSessionPr(TENANT, ACTOR, SESSION, 1, "https://github.com/org/repo/pull/1");
                    service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                            SESSION, "https://github.com/org/repo/pull/2",
                            null, null, "open", null, null, null, "author"));
                    return Map.of(
                            "protocolVersion", 1,
                            "kind", "ok",
                            "results", List.of(Map.of(
                                    "requestedUrl", "https://github.com/org/repo/pull/1",
                                    "url", "https://github.com/org/repo/pull/1",
                                    "kind", "ok",
                                    "state", "merged")));
                });

        var refreshed = service.refreshSessionPrs(TENANT, ACTOR, SESSION);
        assertThat(refreshed.prs()).extracting(WebShellSessionPr::number).containsExactly(2);
        assertThat(prStore.findSessionPrs(TENANT, SESSION))
                .extracting(WebShellSessionPr::number)
                .containsExactly(2);
    }

    @Test
    void unbindRejectsMismatchedNumberAndUrlAndNeverDeletesTwoPrs() {
        service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/repo/pull/1",
                null, null, "open", null, null, null, "author"));
        service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/repo/pull/2",
                null, null, "open", null, null, null, "author"));

        // Service rejects mismatched number=1 with PR #2 URL
        assertThatThrownBy(() -> service.unbindSessionPr(
                TENANT, ACTOR, SESSION, 1, "https://github.com/org/repo/pull/2"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_pr_reference");
                });
        assertThat(prStore.findSessionPrs(TENANT, SESSION))
                .extracting(WebShellSessionPr::number)
                .containsExactly(1, 2);

        // Store-level defense-in-depth also requires both number AND canonical URL match
        prStore.unbindPr(TENANT, SESSION, WORKSPACE, 1, "https://github.com/org/repo/pull/2");
        assertThat(prStore.findSessionPrs(TENANT, SESSION))
                .extracting(WebShellSessionPr::number)
                .containsExactly(1, 2);

        // Matching number + URL removes only #1
        var afterValidUnbind = service.unbindSessionPr(
                TENANT, ACTOR, SESSION, 1, "https://github.com/org/repo/pull/1");
        assertThat(afterValidUnbind.prs()).extracting(WebShellSessionPr::number).containsExactly(2);
    }

    @Test
    void unbindWithoutUrlRejectsAmbiguousCrossRepoNumberAndKeepsBothBindings() {
        service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/alpha/pull/42",
                null, null, "open", null, null, null, "author"));
        service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/bravo/pull/42",
                null, null, "open", null, null, null, "author"));

        assertThatThrownBy(() -> service.unbindSessionPr(TENANT, ACTOR, SESSION, 42, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("ambiguous_pr_number");
                });
        assertThat(prStore.findSessionPrs(TENANT, SESSION))
                .extracting(WebShellSessionPr::url)
                .containsExactly(
                        "https://github.com/org/alpha/pull/42",
                        "https://github.com/org/bravo/pull/42");

        var afterExplicit = service.unbindSessionPr(
                TENANT, ACTOR, SESSION, 42, "https://github.com/org/alpha/pull/42");
        assertThat(afterExplicit.prs())
                .extracting(WebShellSessionPr::url)
                .containsExactly("https://github.com/org/bravo/pull/42");
    }

    @Test
    void channelRegisterRejectsInvalidCredentialBeforeMutatingConnectionState() {
        JdbcChannelInstanceStore channelStore = new JdbcChannelInstanceStore(jdbc);
        ManagedChannelService channelService = newChannelService(channelStore);
        String channelId = "ch-invalid-host";
        ChannelPolicy policy = new ChannelPolicy("github", "allowlist", List.of("octocat"), "followup");

        channelService.register(TENANT, channelId, new RegisterChannelRequest(
                "github", "octocat", 1L, ACTOR, WORKSPACE, ".", policy, null));
        channelService.disconnect(TENANT, channelId);

        assertThatThrownBy(() -> channelService.register(TENANT, channelId, new RegisterChannelRequest(
                "github", "octocat", 2L, ACTOR, WORKSPACE, ".", policy,
                new ChannelCredential("ghp_tok", "https://bad host"))))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_request");
                });

        ChannelInstance untouched = channelStore.findInstance(TENANT, channelId).orElseThrow();
        assertThat(untouched.state()).isEqualTo("disconnected");
        assertThat(untouched.accountGeneration()).isEqualTo(1L);

        // Generation 1 retry still succeeds without hitting channel_generation_stale
        var retried = channelService.register(TENANT, channelId, new RegisterChannelRequest(
                "github", "octocat", 1L, ACTOR, WORKSPACE, ".", policy, null));
        assertThat(retried.accountGeneration()).isEqualTo(1L);
        assertThat(retried.state()).isEqualTo("connected");
    }

    @Test
    void concurrentChannelRegistrationCannotWriteGen1CredentialIntoGen2() {
        ChannelPolicy policy = new ChannelPolicy("github", "allowlist", List.of("octocat"), "followup");
        String channelId = "ch-race";
        AtomicBoolean injectedGen2 = new AtomicBoolean(false);
        AtomicReference<ManagedChannelService> serviceRef = new AtomicReference<>();

        JdbcChannelInstanceStore interleavingStore = new JdbcChannelInstanceStore(jdbc) {
            @Override
            public Optional<ChannelInstance> findInstance(String tenantId, String id) {
                Optional<ChannelInstance> found = super.findInstance(tenantId, id);
                if (found.isPresent()
                        && found.get().accountGeneration() == 1L
                        && injectedGen2.compareAndSet(false, true)) {
                    // Simulate generation 2 registering without a credential between gen 1 write and read-back
                    serviceRef.get().register(TENANT, channelId, new RegisterChannelRequest(
                            "github", "octocat", 2L, ACTOR, WORKSPACE, ".", policy, null));
                    return super.findInstance(tenantId, id);
                }
                return found;
            }
        };
        ManagedChannelService channelService = newChannelService(interleavingStore);
        serviceRef.set(channelService);

        channelService.register(TENANT, channelId, new RegisterChannelRequest(
                "github", "octocat", 1L, ACTOR, WORKSPACE, ".", policy,
                new ChannelCredential("ghp_gen1_secret", "github.com")));

        assertThat(injectedGen2.get()).isTrue();
        ChannelInstance current = interleavingStore.findInstance(TENANT, channelId).orElseThrow();
        assertThat(current.accountGeneration()).isEqualTo(2L);
        assertThat(credentialStore.resolve(TENANT, WORKSPACE, false).source()).isEqualTo(Source.NONE);

        // When secret protection is disabled, GitHub channel registration still commits cleanly
        var noSecretStore = new JdbcWorkspaceGitHubCredentialStore(
                jdbc, new DataSourceTransactionManager(jdbc.getDataSource()), new ObjectMapper(), null);
        ManagedChannelService noSecretService = new ManagedChannelService(
                new JdbcChannelInstanceStore(jdbc),
                new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc),
                new JdbcChannelSegmentRepository(jdbc),
                sessions,
                workspaces,
                mock(HarnessConnector.class),
                new ObjectMapper(),
                properties);
        noSecretService.configureGitHubCredentials(noSecretStore);
        var noSecretView = noSecretService.register(TENANT, "ch-no-secret", new RegisterChannelRequest(
                "github", "octocat", 1L, ACTOR, WORKSPACE, ".", policy,
                new ChannelCredential("ghp_tok", "github.com")));
        assertThat(noSecretView.state()).isEqualTo("connected");
    }

    private ManagedChannelService newChannelService(JdbcChannelInstanceStore channelStore) {
        properties.getChannels().setEnabled(true);
        ManagedChannelService channelService = new ManagedChannelService(
                channelStore,
                new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc),
                new JdbcChannelSegmentRepository(jdbc),
                sessions,
                workspaces,
                mock(HarnessConnector.class),
                new ObjectMapper(),
                properties);
        channelService.configureGitHubCredentials(credentialStore);
        return channelService;
    }

    @Test
    void channelCredentialIsGenerationBoundAndSupportsMaxLength128CharChannelId() {
        String maxLenChannel = "c".repeat(128);
        insertChannel(maxLenChannel, "github", "connected", 1L);
        credentialStore.setChannelCredential(
                TENANT, WORKSPACE, maxLenChannel, 1L, "ghp_gen1_token", "ghe.example.com:8443");
        var gen1 = credentialStore.resolve(TENANT, WORKSPACE, false);
        assertThat(gen1.source()).isEqualTo(Source.CHANNEL);
        assertThat(gen1.token()).isEqualTo("ghp_gen1_token");
        assertThat(gen1.host()).isEqualTo("ghe.example.com:8443");

        // Channel re-registers at generation 2 without storing a credential: gen-1 token must NOT be reused
        jdbc.update(
                "UPDATE ma_channel_instance SET account_generation = 2, state = 'connected'"
                        + " WHERE tenant_id = ? AND channel_id = ?",
                TENANT, maxLenChannel);
        assertThat(credentialStore.resolve(TENANT, WORKSPACE, false).source()).isEqualTo(Source.NONE);

        // Storing generation 2 token succeeds; stale generation 1 write is rejected
        credentialStore.setChannelCredential(
                TENANT, WORKSPACE, maxLenChannel, 2L, "ghp_gen2_token", "github.com:443");
        var gen2 = credentialStore.resolve(TENANT, WORKSPACE, false);
        assertThat(gen2.source()).isEqualTo(Source.CHANNEL);
        assertThat(gen2.token()).isEqualTo("ghp_gen2_token");
        assertThat(gen2.host()).isEqualTo("github.com");

        assertThatThrownBy(() -> credentialStore.setChannelCredential(
                TENANT, WORKSPACE, maxLenChannel, 1L, "ghp_stale_token", "github.com"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> assertThat(((ManagedAgentException) err).getCode())
                        .isEqualTo("stale_channel_generation"));
        assertThat(credentialStore.resolve(TENANT, WORKSPACE, false).token()).isEqualTo("ghp_gen2_token");
    }

    @Test
    void credentialHostValidationAcceptsBracketedIpv6AndTrailingDotFqdn() {
        credentialStore.validateChannelCredential("ghp_x", "[::1]:8443");
        credentialStore.validateChannelCredential("ghp_x", "ghe.example.com.:8443");
        assertThat(credentialStore.setWorkspaceCredential(
                TENANT, WORKSPACE, "ghp_x", "ghe.example.com.:8443", false).host())
                .isEqualTo("ghe.example.com:8443");
        assertThat(credentialStore.setWorkspaceCredential(
                TENANT, WORKSPACE, "ghp_x", "[::1]:8443", false).host())
                .isEqualTo("[::1]:8443");
        assertThat(credentialStore.setWorkspaceCredential(
                TENANT, WORKSPACE, "ghp_x", "github.com:443", false).host())
                .isEqualTo("github.com");
    }

    @Test
    void bindSessionPrRejectsNonCanonicalUrlsAndAcceptsWorkerSuffixes() {
        List<String> rejected = List.of(
                "https://github.com/../x/pull/1",
                "https://github.com/o/../pull/1",
                "https://github.com/./r/pull/1",
                "https://github.com/%2e%2e/x/pull/1",
                "https://github.com/" + "a".repeat(2050) + "/r/pull/1");
        for (String url : rejected) {
            assertThatThrownBy(() -> service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                    SESSION, url, null, null, null, null, null, null, null)))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(err -> {
                        var ex = (ManagedAgentException) err;
                        assertThat(ex.getStatus()).isEqualTo(400);
                        assertThat(ex.getCode()).isEqualTo("invalid_pr_reference");
                    });
        }
        var bound = service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/repo/pull/42.diff",
                null, null, null, null, null, null, null));
        assertThat(bound.prs()).hasSize(1);
        assertThat(bound.prs().getFirst().url()).isEqualTo("https://github.com/org/repo/pull/42");
    }

    @Test
    void bindOfflineUrlPersistsForWorkspaceLessSession() {
        String noWorkspaceSession = "sess-gh-nows";
        jdbc.update(
                "INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status,"
                        + " harness_event_epoch, harness_last_event_id, gmt_create, gmt_modified, approval_mode)"
                        + " VALUES (?, ?, 'agent-1', 'test', 'ACTIVE', 'ep', 0, 1, 1, 'default')",
                TENANT, noWorkspaceSession);
        SessionRecord record = new SessionRecord(
                TENANT, noWorkspaceSession, "agent-1", "1", "test", "ACTIVE", "boot", "ep",
                0L, 0L, 0L, 1L, 1L, null, 1L, null, "default", "workspace", null, 0);
        when(sessions.requireReadableSession(TENANT, ACTOR, noWorkspaceSession)).thenReturn(record);
        when(workspaces.isSessionOwner(TENANT, ACTOR, noWorkspaceSession)).thenReturn(true);

        var bound = service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                noWorkspaceSession, "https://github.com/org/repo/pull/42",
                null, null, null, null, null, null, null));
        assertThat(bound.prs()).hasSize(1);
        assertThat(prStore.findSessionPrs(TENANT, noWorkspaceSession)).hasSize(1);
    }

    @Test
    void recordCreatedPrsInternalRejectsBlankRequiredFieldsWith400() {
        List<InternalCreatedPr> sample = List.of(
                new InternalCreatedPr(7, "https://github.com/org/repo/pull/7", "open", "feat/7"));
        for (Object[] invalid : List.of(
                new Object[] {" ", "writer-1", 1L},
                new Object[] {WORKSPACE, "", 1L},
                new Object[] {WORKSPACE, "writer-1", 0L})) {
            assertThatThrownBy(() -> service.recordCreatedPrsInternal(
                    TENANT, SESSION, "tok", (String) invalid[0], (String) invalid[1],
                    (Long) invalid[2], sample))
                    .isInstanceOf(ManagedAgentException.class)
                    .satisfies(err -> {
                        var ex = (ManagedAgentException) err;
                        assertThat(ex.getStatus()).isEqualTo(400);
                        assertThat(ex.getCode()).isEqualTo("invalid_request");
                    });
        }
        verifyNoInteractions(internalSessions);
    }

    @Test
    void sessionPrMutationsEnforceOperatorAccessAndRejectDeletedSessions() {
        // READER on workspace-backed session may refresh but cannot bind/unbind or set credentials.
        when(workspaces.accessOf(TENANT, ACTOR, WORKSPACE)).thenReturn(WorkspaceAccess.READER);
        assertThat(service.refreshSessionPrs(TENANT, ACTOR, SESSION).prs()).isEmpty();
        assertThatThrownBy(() -> service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, "https://github.com/org/repo/pull/9",
                null, null, null, null, null, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(403);
                    assertThat(ex.getCode()).isEqualTo("session_operation_forbidden");
                });
        assertThatThrownBy(() -> service.unbindSessionPr(TENANT, ACTOR, SESSION, 9, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(403);
                    assertThat(ex.getCode()).isEqualTo("session_operation_forbidden");
                });
        assertThatThrownBy(() -> service.setWorkspaceCredential(
                TENANT, ACTOR, WORKSPACE, "ghp_tok", null, false))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(403);
                    assertThat(ex.getCode()).isEqualTo("workspace_forbidden");
                });

        // Soft-deleted session returns 404 session_not_found even for OPERATOR.
        when(workspaces.accessOf(TENANT, ACTOR, WORKSPACE)).thenReturn(WorkspaceAccess.OPERATOR);
        ContextBinding binding = new ContextBinding(TENANT, WORKSPACE, 1L, "storage-1", ".", "cfg", 1);
        SessionRecord deleted = new SessionRecord(
                TENANT, SESSION, "agent-1", "1", "test", "ACTIVE", "boot", "ep",
                0L, 0L, 0L, 1L, 1L, 999L, 1L, binding, "default", "workspace", null, 0);
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(deleted);
        assertThatThrownBy(() -> service.unbindSessionPr(TENANT, ACTOR, SESSION, 9, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(404);
                    assertThat(ex.getCode()).isEqualTo("session_not_found");
                });
    }

    @Test
    void storeRejectsGrowingPayloadAbove64KiBWith413AndAllowsShrinkingLegacyRewrite() throws Exception {
        var hugeActivity = json.createObjectNode().put("blob", "x".repeat(70_000));
        WebShellSessionPr oversized = new WebShellSessionPr(
                1, "https://github.com/org/repo/pull/1", "2026-12-20T00:00:00Z",
                "open", "feat/1", "main", false, "clean", "manual", "author", hugeActivity);
        assertThatThrownBy(() -> prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(oversized)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(413);
                    assertThat(ex.getCode()).isEqualTo("payload_too_large");
                });

        String legacySession = "sess-gh-legacy";
        List<WebShellSessionPr> legacyPrs = new ArrayList<>();
        for (int number = 1; number <= 9; number++) {
            legacyPrs.add(new WebShellSessionPr(
                    number,
                    "https://github.com/org/repo/pull/" + number,
                    "2026-12-20T00:00:00Z",
                    "open", "feat/" + number, "main", false, "clean", "manual", "author",
                    json.createObjectNode().put("blob", "x".repeat(8200))));
        }
        ObjectNode legacyRoot = json.createObjectNode();
        legacyRoot.put("version", 1);
        var legacyArray = legacyRoot.putArray("prs");
        for (WebShellSessionPr legacyPr : legacyPrs) {
            legacyArray.add(json.valueToTree(legacyPr));
        }
        byte[] legacyBytes = legacyRoot.toString().getBytes(StandardCharsets.UTF_8);
        assertThat(legacyBytes.length)
                .isGreaterThan(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES);
        String digest = DigestUtils.sha256Hex(legacyBytes);
        String resourceId = JdbcManagedSessionPrStore.RESOURCE_KIND + ":" + digest;
        jdbc.update(
                "INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                        + " schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                        + " VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, 'REFERENCED', 1)",
                TENANT, WORKSPACE, legacySession, resourceId, JdbcManagedSessionPrStore.RESOURCE_KIND,
                legacyBytes.length, digest, legacyBytes);
        jdbc.update(
                "INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id, session_id,"
                        + " domain, record_id, revision, record_resource_id, gmt_create)"
                        + " VALUES ('DOMAIN', ?, ?, ?, ?, ?, 1, ?, 1)",
                TENANT, WORKSPACE, legacySession, JdbcManagedSessionPrStore.DOMAIN,
                JdbcManagedSessionPrStore.RECORD_ID, resourceId);
        assertThat(prStore.findSessionPrs(TENANT, legacySession)).hasSize(9);

        WebShellSessionPr growing = new WebShellSessionPr(
                10,
                "https://github.com/org/repo/pull/10",
                "2026-12-20T00:00:00Z",
                "open", "feat/10", "main", false, "clean", "manual", "author",
                json.createObjectNode().put("blob", "x".repeat(9000)));
        assertThatThrownBy(() -> prStore.upsertPrs(TENANT, legacySession, WORKSPACE, List.of(growing)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(413);
                    assertThat(ex.getCode()).isEqualTo("payload_too_large");
                });

        List<WebShellSessionPr> afterUnbind =
                prStore.unbindPr(TENANT, legacySession, WORKSPACE, 1, null);
        assertThat(afterUnbind).hasSize(8);
        assertThat(prStore.findSessionPrs(TENANT, legacySession)).hasSize(8);
    }

    @Test
    void storePreservesCommentActivityOnDegradedRefreshAndReplacesOnFreshComments() throws Exception {
        var initialActivity = json.readTree("""
                {"observedAt":"2026-12-20T01:00:00Z","commentsObservedAt":"2026-12-20T01:00:00Z",
                 "headSha":"AAAA1111","checks":"passing","reviewDecision":"changes_requested",
                 "approvedBy":["alice"],"changesRequestedBy":["bob"],
                 "unresolvedReviewThreads":2,
                 "unresolvedReviewThreadAuthors":[{"author":"bob","count":2}],
                 "latestComment":{"author":"bob","at":"2026-12-20T00:59:00Z"}}""");
        String prUrl = "https://github.com/org/repo/pull/50";
        WebShellSessionPr initial = new WebShellSessionPr(
                50, prUrl, "2026-12-20T00:00:00Z",
                "open", "feat/50", "main", false, "clean", "manual", "author", initialActivity);
        prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(initial));
        assertThat(prStore.findSessionPrs(TENANT, List.of(SESSION, "missing"))).containsKey(SESSION);

        var viewOnlyActivity = json.readTree("""
                {"observedAt":"2026-12-20T02:00:00Z","headSha":"AAAA1111","checks":"failing"}""");
        List<WebShellSessionPr> afterDegraded = prStore.applyRefreshUpdates(
                TENANT, SESSION, WORKSPACE,
                Map.of(prUrl, new WebShellSessionPr(
                        50, prUrl, initial.createdAt(), "open", "feat/50", "main",
                        false, "dirty", "manual", "author", viewOnlyActivity)));
        var mergedActivity = afterDegraded.getFirst().activity();
        assertThat(mergedActivity.path("checks").asText()).isEqualTo("failing");
        assertThat(mergedActivity.path("commentsObservedAt").asText()).isEqualTo("2026-12-20T01:00:00Z");
        assertThat(mergedActivity.path("reviewDecision").asText()).isEqualTo("changes_requested");
        assertThat(mergedActivity.path("approvedBy").get(0).asText()).isEqualTo("alice");
        assertThat(mergedActivity.path("changesRequestedBy").get(0).asText()).isEqualTo("bob");
        assertThat(mergedActivity.path("unresolvedReviewThreads").asInt()).isEqualTo(2);
        assertThat(mergedActivity.path("unresolvedReviewThreadAuthors").get(0).path("author").asText())
                .isEqualTo("bob");
        var persistedDegraded = prStore.findSessionPrs(TENANT, SESSION).getFirst().activity();
        assertThat(persistedDegraded.path("checks").asText()).isEqualTo("failing");
        assertThat(persistedDegraded.path("approvedBy").get(0).asText()).isEqualTo("alice");
        assertThat(persistedDegraded.path("latestComment").path("author").asText()).isEqualTo("bob");

        var freshCommentsActivity = json.readTree("""
                {"observedAt":"2026-12-20T03:00:00Z","commentsObservedAt":"2026-12-20T03:00:00Z",
                 "headSha":"AAAA1111","checks":"passing","approvedBy":["alice"],"changesRequestedBy":[]}""");
        List<WebShellSessionPr> afterFresh = prStore.applyRefreshUpdates(
                TENANT, SESSION, WORKSPACE,
                Map.of(prUrl, new WebShellSessionPr(
                        50, prUrl, initial.createdAt(), "open", "feat/50", "main",
                        false, "clean", "manual", "author", freshCommentsActivity)));
        assertThat(afterFresh.getFirst().activity().has("unresolvedReviewThreads")).isFalse();
        assertThat(afterFresh.getFirst().activity().path("changesRequestedBy")).isEmpty();
        var persistedFresh = prStore.findSessionPrs(TENANT, SESSION).getFirst().activity();
        assertThat(persistedFresh.has("unresolvedReviewThreads")).isFalse();
        assertThat(persistedFresh.path("commentsObservedAt").asText()).isEqualTo("2026-12-20T03:00:00Z");
    }

    @Test
    void storeDropsApprovalsWhenDegradedRefreshChangesHeadCommit() throws Exception {
        String prUrl = "https://github.com/org/repo/pull/60";
        var initialActivity = json.readTree("""
                {"observedAt":"2026-12-20T01:00:00Z","commentsObservedAt":"2026-12-20T01:00:00Z",
                 "headSha":"AAAA1111","checks":"passing","reviewDecision":"approved",
                 "approvedBy":["alice"],"approvedByTotal":1,"changesRequestedBy":["bob"],
                 "unresolvedReviewThreads":2,
                 "latestComment":{"author":"bob","at":"2026-12-20T00:59:00Z"}}""");
        WebShellSessionPr initial = new WebShellSessionPr(
                60, prUrl, "2026-12-20T00:00:00Z",
                "open", "feat/60", "main", false, "clean", "manual", "author", initialActivity);
        prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(initial));

        var newHeadDegraded = json.readTree("""
                {"observedAt":"2026-12-20T02:00:00Z","headSha":"BBBB2222",
                 "checks":"failing","reviewDecision":"review_required"}""");
        List<WebShellSessionPr> refreshed = prStore.applyRefreshUpdates(
                TENANT, SESSION, WORKSPACE,
                Map.of(prUrl, new WebShellSessionPr(
                        60, prUrl, initial.createdAt(), "open", "feat/60", "main",
                        false, "dirty", "manual", "author", newHeadDegraded)));

        var merged = refreshed.getFirst().activity();
        assertThat(merged.path("checks").asText()).isEqualTo("failing");
        assertThat(merged.path("reviewDecision").asText()).isEqualTo("review_required");
        assertThat(merged.has("approvedBy")).isFalse();
        assertThat(merged.has("approvedByTotal")).isFalse();
        assertThat(merged.path("commentsObservedAt").asText()).isEqualTo("2026-12-20T01:00:00Z");
        assertThat(merged.path("latestComment").path("author").asText()).isEqualTo("bob");
        assertThat(merged.path("unresolvedReviewThreads").asInt()).isEqualTo(2);
        var persisted = prStore.findSessionPrs(TENANT, SESSION).getFirst().activity();
        assertThat(persisted.has("approvedBy")).isFalse();
        assertThat(persisted.has("approvedByTotal")).isFalse();
        assertThat(persisted.path("reviewDecision").asText()).isEqualTo("review_required");
    }

    @Test
    void storeKeepsNewerCommentObservationWhenOlderRefreshArrives() throws Exception {
        String prUrl = "https://github.com/org/repo/pull/61";
        var newerActivity = json.readTree("""
                {"observedAt":"2026-12-20T02:00:00Z","commentsObservedAt":"2026-12-20T02:00:00Z",
                 "headSha":"AAAA1111","checks":"passing","reviewDecision":"approved",
                 "approvedBy":["alice"],"unresolvedReviewThreads":3,
                 "latestComment":{"author":"t2","at":"2026-12-20T01:59:00Z"}}""");
        WebShellSessionPr initial = new WebShellSessionPr(
                61, prUrl, "2026-12-20T00:00:00Z",
                "open", "feat/61", "main", false, "clean", "manual", "author", newerActivity);
        prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(initial));

        var olderActivity = json.readTree("""
                {"observedAt":"2026-12-20T01:00:00Z","commentsObservedAt":"2026-12-20T01:00:00Z",
                 "headSha":"AAAA1111","checks":"failing","reviewDecision":"changes_requested",
                 "approvedBy":["bob"],"changesRequestedBy":["bob"],
                 "unresolvedReviewThreads":1,
                 "latestComment":{"author":"t1","at":"2026-12-20T00:59:00Z"}}""");
        List<WebShellSessionPr> refreshed = prStore.applyRefreshUpdates(
                TENANT, SESSION, WORKSPACE,
                Map.of(prUrl, new WebShellSessionPr(
                        61, prUrl, initial.createdAt(), "open", "feat/61", "main",
                        false, "dirty", "manual", "author", olderActivity)));

        var merged = refreshed.getFirst().activity();
        assertThat(refreshed.getFirst().mergeStateStatus()).isEqualTo("clean");
        assertThat(merged.path("observedAt").asText()).isEqualTo("2026-12-20T02:00:00Z");
        assertThat(merged.path("checks").asText()).isEqualTo("passing");
        assertThat(merged.path("commentsObservedAt").asText()).isEqualTo("2026-12-20T02:00:00Z");
        assertThat(merged.path("latestComment").path("author").asText()).isEqualTo("t2");
        assertThat(merged.path("unresolvedReviewThreads").asInt()).isEqualTo(3);
        assertThat(merged.path("approvedBy").get(0).asText()).isEqualTo("alice");
        assertThat(merged.path("reviewDecision").asText()).isEqualTo("approved");
        assertThat(merged.has("changesRequestedBy")).isFalse();
        var persisted = prStore.findSessionPrs(TENANT, SESSION).getFirst();
        assertThat(persisted.mergeStateStatus()).isEqualTo("clean");
        assertThat(persisted.activity().path("observedAt").asText()).isEqualTo("2026-12-20T02:00:00Z");
        assertThat(persisted.activity().path("checks").asText()).isEqualTo("passing");
        assertThat(persisted.activity().path("commentsObservedAt").asText()).isEqualTo("2026-12-20T02:00:00Z");
        assertThat(persisted.activity().path("latestComment").path("author").asText()).isEqualTo("t2");
    }

    @Test
    void storeKeepsCurrentApprovalsWhenAnOlderHeadArrivesLate() throws Exception {
        String prUrl = "https://github.com/org/repo/pull/62";
        var newerActivity = json.readTree("""
                {"observedAt":"2026-12-20T02:00:00Z","commentsObservedAt":"2026-12-20T02:00:00Z",
                 "headSha":"BBBB2222","checks":"failing","mergeStateStatus":"blocked",
                 "reviewDecision":"approved","approvedBy":["alice"],"approvedByTotal":1,
                 "unresolvedReviewThreads":0}""");
        WebShellSessionPr initial = new WebShellSessionPr(
                62, prUrl, "2026-12-20T00:00:00Z",
                "open", "feat/62", "main", false, "blocked", "manual", "author", newerActivity);
        prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(initial));

        var olderActivity = json.readTree("""
                {"observedAt":"2026-12-20T01:00:00Z","commentsObservedAt":"2026-12-20T01:00:00Z",
                 "headSha":"AAAA1111","checks":"passing","mergeStateStatus":"clean",
                 "reviewDecision":"review_required","unresolvedReviewThreads":0}""");
        List<WebShellSessionPr> refreshed = prStore.applyRefreshUpdates(
                TENANT, SESSION, WORKSPACE,
                Map.of(prUrl, new WebShellSessionPr(
                        62, "https://github.com/old/repo/pull/62", initial.createdAt(), "open", "feat/62", "main",
                        false, "clean", "manual", "author", olderActivity)));

        assertThat(refreshed).containsExactly(initial);
        assertThat(prStore.findSessionPrs(TENANT, SESSION)).containsExactly(initial);
    }

    @Test
    void lateCommentsDoNotOverrideTheNewerHeadsReviewDecision() throws Exception {
        String url = "https://github.com/org/repo/pull/63";
        var view = json.readTree("""
                {"observedAt":"2026-12-20T02:00:00Z","headSha":"BBBB2222",
                 "checks":"passing","reviewDecision":"changes_requested"}""");
        var initial = new WebShellSessionPr(63, url, "2026-12-20T00:00:00Z",
                "open", "feat/63", "main", false, "blocked", "manual", "author", view);
        prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(initial));

        var comments = json.readTree("""
                {"observedAt":"2026-12-20T01:00:00Z","commentsObservedAt":"2026-12-20T01:00:00Z",
                 "headSha":"AAAA1111","reviewDecision":"approved","approvedBy":["alice"],
                 "latestComment":{"author":"bob"}}""");
        var delayed = new WebShellSessionPr(63, url, initial.createdAt(),
                "open", "feat/63", "main", false, "clean", "manual", "author", comments);
        prStore.applyRefreshUpdates(TENANT, SESSION, WORKSPACE, Map.of(url, delayed));

        var stored = prStore.findSessionPrs(TENANT, SESSION).getFirst().activity();
        assertThat(stored.path("headSha").asText()).isEqualTo("BBBB2222");
        assertThat(stored.path("reviewDecision").asText()).isEqualTo("changes_requested");
        assertThat(stored.has("approvedBy")).isFalse();
        assertThat(stored.path("commentsObservedAt").asText()).isEqualTo("2026-12-20T01:00:00Z");
        assertThat(stored.path("latestComment").path("author").asText()).isEqualTo("bob");
    }

    @Test
    void storeFailsClosedWhenStoredDigestIsTampered() throws Exception {
        String prUrl = "https://github.com/org/repo/pull/51";
        var activity = json.readTree("""
                {"observedAt":"2026-12-20T01:00:00Z","checks":"passing"}""");
        prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(new WebShellSessionPr(
                51, prUrl, "2026-12-20T00:00:00Z",
                "open", "feat/51", "main", false, "clean", "manual", "author", activity)));
        jdbc.update(
                "UPDATE ma_resource SET sha256 = 'deadbeef' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThatThrownBy(() -> prStore.findSessionPrs(TENANT, SESSION))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("integrity verification");
    }

    @Test
    void storeRejectsDanglingResourceReferenceWithoutOverwritingBindings() throws Exception {
        String prUrl = "https://github.com/org/repo/pull/52";
        var activity = json.readTree("""
                {"observedAt":"2026-12-20T01:00:00Z","checks":"passing"}""");
        prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(new WebShellSessionPr(
                52, prUrl, "2026-12-20T00:00:00Z",
                "open", "feat/52", "main", false, "clean", "manual", "author", activity)));
        Map<String, Object> before = jdbc.queryForMap(
                "SELECT record_resource_id, revision FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                TENANT, SESSION, JdbcManagedSessionPrStore.DOMAIN, JdbcManagedSessionPrStore.RECORD_ID);
        jdbc.update("DELETE FROM ma_resource WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);

        assertThatThrownBy(() -> prStore.findSessionPrs(TENANT, SESSION))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("integrity verification");
        assertThatThrownBy(() -> prStore.findSessionPrs(TENANT, List.of(SESSION, "missing")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("integrity verification");
        assertThatThrownBy(() -> prStore.upsertPrs(TENANT, SESSION, WORKSPACE, List.of(new WebShellSessionPr(
                53, "https://github.com/org/repo/pull/53", "2026-12-20T00:00:00Z",
                "open", "feat/53", "main", false, "clean", "manual", "author", activity))))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("integrity verification");

        Map<String, Object> after = jdbc.queryForMap(
                "SELECT record_resource_id, revision FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                TENANT, SESSION, JdbcManagedSessionPrStore.DOMAIN, JdbcManagedSessionPrStore.RECORD_ID);
        assertThat(after).isEqualTo(before);
        assertThat(prStore.findSessionPrs(TENANT, "session-with-no-bindings")).isEmpty();
    }

    @Test
    void storeRejectsAllIntegrityMetadataMismatchesAndMalformedPayloads() throws Exception {
        var activity = json.readTree("""
                {"observedAt":"2026-12-20T01:00:00Z","checks":"passing"}""");
        List<String> tampers = List.of(
                "kind = 'other-kind'",
                "state = 'DELETED'",
                "storage_kind = 'OTHER'",
                "byte_length = byte_length + 1",
                "inline_bytes = NULL");
        for (int index = 0; index < tampers.size(); index++) {
            String sessionId = "sess-tamper-" + index;
            prStore.upsertPrs(TENANT, sessionId, WORKSPACE, List.of(new WebShellSessionPr(
                    1, "https://github.com/org/repo/pull/1", "2026-12-20T00:00:00Z",
                    "open", "feat/1", "main", false, "clean", "manual", "author", activity)));
            jdbc.update(
                    "UPDATE ma_resource SET " + tampers.get(index) + " WHERE tenant_id = ? AND session_id = ?",
                    TENANT, sessionId);
            assertThatThrownBy(() -> prStore.findSessionPrs(TENANT, sessionId))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("integrity verification");
        }

        String malformedSession = "sess-malformed-payload";
        prStore.upsertPrs(TENANT, malformedSession, WORKSPACE, List.of(new WebShellSessionPr(
                2, "https://github.com/org/repo/pull/2", "2026-12-20T00:00:00Z",
                "open", "feat/2", "main", false, "clean", "manual", "author", activity)));
        byte[] malformed = "{}".getBytes(StandardCharsets.UTF_8);
        jdbc.update(
                "UPDATE ma_resource SET inline_bytes = ?, byte_length = ?, sha256 = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                malformed, malformed.length, DigestUtils.sha256Hex(malformed), TENANT, malformedSession);
        assertThatThrownBy(() -> prStore.findSessionPrs(TENANT, malformedSession))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Malformed stored session PR bindings");

        String emptySession = "sess-empty-payload";
        prStore.upsertPrs(TENANT, emptySession, WORKSPACE, List.of(new WebShellSessionPr(
                3, "https://github.com/org/repo/pull/3", "2026-12-20T00:00:00Z",
                "open", "feat/3", "main", false, "clean", "manual", "author", activity)));
        byte[] empty = new byte[0];
        jdbc.update(
                "UPDATE ma_resource SET inline_bytes = ?, byte_length = 0, sha256 = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                empty, DigestUtils.sha256Hex(empty), TENANT, emptySession);
        assertThatThrownBy(() -> prStore.findSessionPrs(TENANT, emptySession))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("payload is empty");
    }

    @Test
    void channelCredentialLookupMatchesMixedCaseGitHubPlatform() {
        insertChannel("ch-mixed-case", "GitHub", "connected", 1L);
        credentialStore.setChannelCredential(
                TENANT, WORKSPACE, "ch-mixed-case", 1L, "ghp_mixed_tok", "ghe.example.com");
        var resolved = credentialStore.resolve(TENANT, WORKSPACE, false);
        assertThat(resolved.source()).isEqualTo(Source.CHANNEL);
        assertThat(resolved.token()).isEqualTo("ghp_mixed_tok");
        assertThat(resolved.host()).isEqualTo("ghe.example.com");
    }

    @Test
    void channelRegistrationRollsBackInstanceRowWhenCredentialWriteFails() {
        SecretProtector failingProtector = mock(SecretProtector.class);
        when(failingProtector.protect(any(), any())).thenThrow(new RuntimeException("kms down"));
        var failingCredStore = new JdbcWorkspaceGitHubCredentialStore(
                jdbc, new DataSourceTransactionManager(jdbc.getDataSource()), json, failingProtector);
        var channelStore = new JdbcChannelInstanceStore(jdbc);
        properties.getChannels().setEnabled(true);
        var channelService = new ManagedChannelService(
                channelStore,
                new JdbcChannelRouteRepository(jdbc),
                new JdbcChannelDeliveryRepository(jdbc),
                new JdbcChannelSegmentRepository(jdbc),
                sessions,
                workspaces,
                mock(HarnessConnector.class),
                json,
                properties);
        channelService.configureGitHubCredentials(failingCredStore);
        var policy = new ChannelPolicy("github", "allowlist", List.of("octocat"), "followup");

        assertThatThrownBy(() -> channelService.register(TENANT, "ch-rollback", new RegisterChannelRequest(
                "github", "octocat", 1L, ACTOR, WORKSPACE, ".", policy,
                new ChannelCredential("ghp_fail_tok", "github.com"))))
                .isInstanceOf(RuntimeException.class)
                .hasMessageContaining("kms down");
        assertThat(channelStore.findInstance(TENANT, "ch-rollback")).isEmpty();
    }

    @Test
    void bindSessionPrByUrlAndNumberCanonicalizesAndRejectsNumberMismatch() {
        var bound = service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, null, 42, "https://github.com/org/repo/pull/42/files",
                "OPEN", "feat/42", "main", false, "author"));
        assertThat(bound.prs()).hasSize(1);
        assertThat(bound.prs().getFirst().url()).isEqualTo("https://github.com/org/repo/pull/42");
        assertThat(bound.prs().getFirst().state()).isEqualTo("open");

        assertThatThrownBy(() -> service.bindSessionPr(TENANT, ACTOR, new BindSessionPrCommand(
                SESSION, null, 43, "https://github.com/org/repo/pull/42",
                "open", null, null, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(err -> {
                    var ex = (ManagedAgentException) err;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_pr_reference");
                });
        assertThat(prStore.findSessionPrs(TENANT, SESSION)).hasSize(1);
    }

    private void insertChannel(String channelId, String platform, String state, long accountGeneration) {
        jdbc.update(
                "INSERT INTO ma_channel_instance (tenant_id, channel_id, platform, account_id,"
                        + " account_generation, state, actor_id, workspace_id, cwd_relative,"
                        + " policy_json, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'acct-1', ?, ?, ?, ?, '.', '{}', 1, 1)",
                TENANT, channelId, platform, accountGeneration, state, ACTOR, WORKSPACE);
    }
}
