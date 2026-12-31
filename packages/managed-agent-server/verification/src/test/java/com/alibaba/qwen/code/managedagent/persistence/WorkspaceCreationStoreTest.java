package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.api.WorkspaceDiscoveryController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.workspace.WorkspaceDiscoveryService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Clock;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class WorkspaceCreationStoreTest {
    @TempDir
    Path temp;
    protected JdbcTemplate jdbc;
    protected DataSource source;
    protected ManagedAgentProperties properties;
    protected WorkspaceStorageGuard guard;
    protected JdbcManagedWorkspaceRegistry registry;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:create-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setUp() throws Exception {
        source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setWorkspaceCreationRoot(Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        properties.getRuntimeBroker().setStateDirectory(Files.createDirectory(temp.resolve("runtime")).toRealPath().toString());
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        guard = new WorkspaceStorageGuard(jdbc, new DataSourceTransactionManager(source), properties,
                path -> {
                    var attributes = Files.readAttributes(path, "unix:dev,ino");
                    return new StorageIdentityReader.Identity(path.toString(), "a".repeat(64),
                            Long.toUnsignedString(((Number) attributes.get("dev")).longValue()),
                            Long.toUnsignedString(((Number) attributes.get("ino")).longValue()),
                            "2026-10-15T00:00:00.123456789Z");
                });
    }

    protected WorkspaceCreationStore store(WorkspaceStorageGuard storage) {
        return new WorkspaceCreationStore(jdbc, new DataSourceTransactionManager(source), storage,
                registry, properties, new ObjectMapper(), Clock.systemUTC());
    }

    @Test
    void createsSeparateRegisteredRootsAndSurvivesRestart() throws Exception {
        var first = store(guard).create("tenant", "actor", "  First  ", "one");
        var second = store(guard).create("tenant", "actor", "Second", "two");
        assertThat(first.displayName()).isEqualTo("First");
        assertThat(first.canCreateSession()).isTrue();
        assertThat(jdbc.queryForList("SELECT result_json FROM ma_request_receipt", String.class))
                .allSatisfy(value -> assertThat(value).doesNotContain("\"localRoot\""));
        assertThat(second.workspaceId()).isNotEqualTo(first.workspaceId());
        assertThat(registry.findReadable("tenant", "other", first.workspaceId())).isNull();
        assertThat(registry.findReadable("other", "actor", first.workspaceId())).isNull();
        String storage = storage(first.workspaceId());
        Path root = guard.createdStorageRoot("tenant", storage);
        assertThat(root).startsWith(Path.of(properties.getRuntimeBroker().getWorkspaceCreationRoot()));
        assertThat(Files.exists(root.resolve(".qwen-managed-storage.json"))).isTrue();
        assertThat(guard.inspect("tenant", storage)).contains("state=ready", "identity=match", "marker=match");
        Files.writeString(root.resolve("kept.txt"), "durable");
        assertThat(store(guard).create("tenant", "actor", "First", "one")).isEqualTo(first);
        assertThat(Files.readString(new WorkspaceCreationRoots(jdbc, properties)
                .resolve("tenant", storage, false).resolve("kept.txt"))).isEqualTo("durable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace WHERE is_default", Integer.class)).isZero();
        guard.verify(binding(first.workspaceId()));
        jdbc.update("UPDATE ma_workspace SET state = 'REMOVED' WHERE workspace_id = ?", first.workspaceId());
        assertThat(guard.createdStorageRoot("tenant", storage)).isEqualTo(root);
    }

    @Test
    void webShellActionsKeepFilesAndClosedHistoryButHideTheRetiredGroup() throws Exception {
        var json = new ObjectMapper();
        var creation = store(guard);
        var controller = new WorkspaceDiscoveryController(new WorkspaceDiscoveryService(registry, json), creation,
                properties, mock(ManagedArtifactReader.class));
        var mvc = MockMvcBuilders.standaloneSetup(controller)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(json)).build();
        String id = creation.create("tenant", "actor", "Before", "one").workspaceId();
        String storage = storage(id);
        Path file = Files.writeString(guard.createdStorageRoot("tenant", storage).resolve("kept"), "data");
        String body = "{\"workspaceId\":\"" + id + "\"}";
        mvc.perform(action("query", "{}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data[0].capabilities.remove").value(true));
        mvc.perform(action("rename", "{\"workspaceId\":\"" + id + "\",\"displayName\":true}"))
                .andExpect(status().isBadRequest());
        mvc.perform(action("rename", "{\"workspaceId\":\"" + id + "\",\"displayName\":\"  After  \"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.ok").value(true));
        mvc.perform(action("get", body)).andExpect(status().isOk())
                .andExpect(jsonPath("$.displayName").value("After"))
                .andExpect(jsonPath("$.capabilities.rename").value(true));
        assertThat(store(guard).create("tenant", "actor", "Before", "one").displayName()).isEqualTo("After");
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, workspace_id, workspace_storage_id, status,"
                + " workspace_generation, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref,"
                + " gmt_create, gmt_modified) VALUES ('tenant', 'history', 'qwen-code', ?, ?, 'CLOSED', 1, '.', 'context', 1, 'config', 'policy', 1, 1)", id, storage);
        String list = "SELECT session_id FROM ma_session" + AgentStoreRows.AUTHORIZED_SESSION_WHERE;
        assertThat(jdbc.queryForList(list, String.class, "tenant", "actor", "actor")).containsExactly("history");
        mvc.perform(action("remove", "{\"workspaceId\":\"" + id + "\",\"force\":true}"))
                .andExpect(status().isBadRequest());
        mvc.perform(action("remove", body)).andExpect(status().isOk()).andExpect(jsonPath("$.ok").value(true));
        mvc.perform(action("query", "{}")).andExpect(jsonPath("$.data.length()").value(0));
        mvc.perform(action("get", body)).andExpect(status().isNotFound());
        assertThat(jdbc.queryForList(list, String.class, "tenant", "actor", "actor")).isEmpty();
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE session_id = 'history'", String.class)).isEqualTo("CLOSED");
        assertThat(Files.readString(file)).isEqualTo("data");
        assertThatThrownBy(() -> new TransactionTemplate(new DataSourceTransactionManager(source)).execute(status ->
                registry.resolveForCreation("tenant", "actor", new WorkspaceSelection(id, "."))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        mvc.perform(action("removed/query", "{}"))
                .andExpect(jsonPath("$.data[0].workspaceId").value(id));
        mvc.perform(action("restore", body)).andExpect(status().isOk())
                .andExpect(jsonPath("$.displayName").value("After"))
                .andExpect(jsonPath("$.state").value("active"));
        assertThat(jdbc.queryForList(list, String.class, "tenant", "actor", "actor")).containsExactly("history");
        assertThat(Files.readString(file)).isEqualTo("data");
    }

    @Test
    void restoresOnlyTheOriginalImportedProjectAfterExplicitConfirmation() throws Exception {
        Path project = localProject("first");
        Path sibling = localProject("second");
        var creation = store(guard);
        var original = importProject(project, "import");
        String id = original.workspaceId();
        creation.remove("tenant", "actor", id);
        assertThat(creation.removed("tenant", "actor", project.toString()))
                .containsExactly(new WorkspaceCreationStore.RemovedWorkspace(id, original.displayName()));
        assertThat(creation.removed("tenant", "actor", sibling.toString())).isEmpty();
        assertThat(creation.removed("tenant", "other", null)).isEmpty();
        assertThatThrownBy(() -> creation.restore("tenant", "actor", id, sibling.toString()))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> creation.restore("foreign", "actor", id, null))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'");
        assertThatThrownBy(() -> creation.restore("tenant", "actor", id, null))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        jdbc.update("UPDATE ma_workspace_access SET role = 'OWNER'");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = ?", StorageOwnerMembership.gitHolder("a".repeat(64)));
        assertThatThrownBy(() -> creation.restore("tenant", "actor", id, null))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThat(registry.findReadable("tenant", "actor", id).state()).isEqualTo("REMOVED");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL");
        assertThat(creation.restore("tenant", "actor", id, project.toString())).isEqualTo(original);
        assertThat(creation.removed("tenant", "actor", null)).isEmpty();
        assertThat(Files.readString(project.resolve("README.md"))).isEqualTo("existing content");
    }

    private static MockHttpServletRequestBuilder action(String verb, String body) {
        return post("/api/agent/web-shell/v1/workspaces/" + verb).header(TenantContextFilter.HEADER, "tenant")
                .contentType(MediaType.APPLICATION_JSON).content(body).principal(new AuthenticatedTenantActor() {
                    public String getName() { return "actor"; }
                    public String tenantId() { return "tenant"; }
                    public String actorId() { return "actor"; }
                });
    }

    @Test
    void actionsRecheckOwnershipDefaultAndFencesAfterDiscovery() {
        var creation = store(guard);
        String id = creation.create("tenant", "actor", "Before", "one").workspaceId();
        assertThat(creation.actions("tenant", "actor", List.of(id)).get(id).remove()).isTrue();
        assertThatThrownBy(() -> creation.rename("foreign", "actor", id, "After"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        assertThatThrownBy(() -> creation.rename("tenant", "actor", id, "bad\nname"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("invalid_workspace_name"));
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'");
        assertThat(creation.actions("tenant", "actor", List.of(id))).isEmpty();
        assertThatThrownBy(() -> creation.rename("tenant", "actor", id, "After")).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> creation.remove("tenant", "actor", id)).isInstanceOf(ManagedAgentException.class);
        jdbc.update("UPDATE ma_workspace_access SET role = 'OWNER'");
        jdbc.update("UPDATE ma_workspace SET is_default = TRUE");
        assertThat(creation.actions("tenant", "actor", List.of(id)).get(id).remove()).isFalse();
        assertThatThrownBy(() -> creation.remove("tenant", "actor", id)).isInstanceOf(ManagedAgentException.class);
        jdbc.update("UPDATE ma_workspace SET is_default = FALSE");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = ?", StorageOwnerMembership.gitHolder("a".repeat(64)));
        assertThatThrownBy(() -> creation.remove("tenant", "actor", id)).isInstanceOf(ManagedAgentException.class);
        jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL");
        creation.create("tenant", "actor", "Alias", "two", id, ".");
        var shared = creation.actions("tenant", "actor", List.of(id)).get(id);
        assertThat(shared.sharedStorage()).isTrue();
        assertThat(shared.remove()).isFalse();
        assertThatThrownBy(() -> creation.remove("tenant", "actor", id)).isInstanceOf(ManagedAgentException.class);
        assertThat(registry.findReadable("tenant", "actor", id).displayName()).isEqualTo("Before");
    }

    @Test
    void actionsReportBusySeparatelyAndTerminalHistoryDoesNotBlock() {
        var creation = store(guard);
        String id = creation.create("tenant", "actor", "Before", "terminal").workspaceId();
        String storage = storage(id);
        assertThat(creation.actions("tenant", "actor", List.of(id)).get(id))
                .isEqualTo(new WorkspaceCreationStore.Actions(true, true, false, false));
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, workspace_id, workspace_storage_id, status,"
                + " workspace_generation, cwd_relative, context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref,"
                + " gmt_create, gmt_modified) VALUES ('tenant', 'live', 'qwen-code', ?, ?, 'ACTIVE', 1, '.', 'context', 1, 'config', 'policy', 1, 1)",
                id, storage);
        var busy = creation.actions("tenant", "actor", List.of(id)).get(id);
        assertThat(busy.remove()).isFalse();
        assertThat(busy.blocked()).isTrue();
        assertThatThrownBy(() -> creation.remove("tenant", "actor", id))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE session_id = 'live'");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id,"
                + " workspace_id, session_id, target_kind, target_id, execution_call_id, request_json, request_digest, phase,"
                + " state, gmt_create, gmt_modified) VALUES (?, 'SESSION', 'scope', 'projection', 'TOOL_RESULT_PROJECTION',"
                + " 'tenant', ?, 'live', 'TOOL_EXECUTION', 'target', 'call', '{}', 'digest', 'PROJECTING', 'READY', 1, 1)",
                ManagedSchemaKeys.key("projection"), id);
        jdbc.update("INSERT INTO ma_schedule (tenant_id, schedule_id, session_id, workspace_id, actor_id, record_revision,"
                + " definition_revision, definition_digest, goal, cron, timezone, session_mode, overlap, catch_up, is_enabled,"
                + " state, armed_at, gmt_create, gmt_modified) VALUES ('tenant', 'retired', 'live', ?, 'actor', 1, 1, ?,"
                + " 'goal', '* * * * *', 'UTC', 'reuse', 'skip', 'skip', 0, 'retired', 1, 1, 1)", id, "a".repeat(64));
        for (String[] settled : List.of(
                new String[] {"upload", "WORKSPACE_UPLOAD", "completed"},
                new String[] {"watch", "PR_WATCH_INJECT", "admitted"},
                new String[] {"quarantined", "TOOL_RESULT_PROJECTION", "QUARANTINED"},
                new String[] {"recovery", "WORKSPACE_RECOVERY", "SEALED"},
                new String[] {"invalidated", "WORKSPACE_RECOVERY", "INVALIDATED"},
                new String[] {"import-expired", "SESSION_IMPORT", "EXPIRED"})) {
            jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                    + " tenant_id, workspace_id, session_id, target_kind, target_id, execution_call_id, request_json,"
                    + " request_digest, phase, state, gmt_create, gmt_modified) VALUES (?, 'SESSION', 'scope', ?, ?,"
                    + " 'tenant', ?, 'live', 'TOOL_EXECUTION', 'target', 'call', '{}', 'digest', 'DONE', ?, 1, 1)",
                    ManagedSchemaKeys.key(settled[0]), settled[0], settled[1], id, settled[2]);
        }
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                + " error_code, gmt_create, gmt_modified) VALUES ('tenant', 'live', 'frozen', 'prompt', '[]', ?,"
                + " 'RUNNING', 'hosted_workflow_recovery_blocked', 1, 1)", "d".repeat(71));
        jdbc.update("UPDATE ma_storage_owner SET member_count = 1");
        var member = creation.actions("tenant", "actor", List.of(id)).get(id);
        assertThat(member.remove()).isFalse();
        assertThat(member.blocked()).isTrue();
        assertThatThrownBy(() -> creation.remove("tenant", "actor", id))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        jdbc.update("UPDATE ma_storage_owner SET member_count = 0");
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class,"
                + " provisioner_kind, runtime_generation, binding_state, provision_seed_ciphertext,"
                + " runtime_credential_ciphertext, attestation_generation, is_drain_requested,"
                + " operation_generation, observation_generation, record_version, last_active_at)"
                + " VALUES ('tool-binding', ?, ?, 'tenant', ?, 1, '/tmp/ws', ?, 'SESSION', 'local-process',"
                + " 1, 'RELEASED', ?, ?, 1, 0, 1, 0, 1, 1)",
                "req-tool".getBytes(StandardCharsets.UTF_8), "scope-tool".getBytes(StandardCharsets.UTF_8), id,
                "cap-tool".getBytes(StandardCharsets.UTF_8), "seed".getBytes(StandardCharsets.UTF_8),
                "cred".getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_tool_execution (execution_call_id, idempotency_key, binding_id,"
                + " runtime_generation, harness_session_id, runtime_session_id, turn_id, tool_call_id,"
                + " request_digest, reference_json, execution_state, last_sequence, is_cancel_requested,"
                + " dispatch_generation, record_version) VALUES ('exec-open', 'idem-open', 'tool-binding',"
                + " 1, 'live', 'rt-open', 'turn-1', 'cmd-1', 'sha256:digest', '{}', 'EXECUTING', 0, 0, 0, 0)");
        var executing = creation.actions("tenant", "actor", List.of(id)).get(id);
        assertThat(executing.remove()).isFalse();
        assertThat(executing.blocked()).isTrue();
        assertThatThrownBy(() -> creation.remove("tenant", "actor", id))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        jdbc.update("UPDATE ma_tool_execution SET execution_state = 'SETTLED' WHERE execution_call_id = 'exec-open'");
        var idle = creation.actions("tenant", "actor", List.of(id)).get(id);
        assertThat(idle.remove()).isTrue();
        assertThat(idle.blocked()).isFalse();
        creation.remove("tenant", "actor", id);
        assertThat(creation.restore("tenant", "actor", id, null).state()).isEqualTo("ACTIVE");
        jdbc.update("DELETE FROM ma_storage_owner WHERE tenant_id = 'tenant'");
        var damaged = creation.actions("tenant", "actor", List.of(id)).get(id);
        assertThat(damaged.remove()).isFalse();
        assertThat(damaged.blocked()).isTrue();
    }

    @Test
    void uncertainRegistrationResumesSameRootAndOperation() {
        var interrupted = spy(guard);
        doAnswer(call -> {
            call.callRealMethod();
            throw new IllegalStateException("lost response after registration");
        }).when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "Retry", "retry"))
                .isInstanceOf(IllegalStateException.class);
        var before = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        var receipt = jdbc.queryForMap("SELECT * FROM ma_request_receipt");
        assertThat(receipt.get("state")).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        String storage = "created-" + receipt.get("receipt_key");
        assertThat(guard.createdStorageRoot("tenant", storage)).isNull();
        var created = store(guard).create("tenant", "actor", "Retry", "retry");
        assertThat(storage(created.workspaceId())).isEqualTo(storage);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(before);
    }

    @Test
    void replayDoesNotRestoreRevokedAccessOrReRegisterHeldStorage() {
        var created = store(guard).create("tenant", "actor", "Held", "held");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'already-held'");
        assertThat(store(guard).create("tenant", "actor", "Held", "held")).isEqualTo(created);
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Different", "held"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        jdbc.update("DELETE FROM ma_workspace_access");
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Held", "held"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_not_found"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        jdbc.update("DELETE FROM ma_workspace");
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Held", "held")).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
    }

    @Test
    void concurrentSameKeyCreatesOneWorkspace() throws Exception {
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var tasks = List.of(
                    pool.submit(() -> {
                        barrier.await();
                        return store(guard).create("tenant", "actor", "Concurrent", "same");
                    }),
                    pool.submit(() -> {
                        barrier.await();
                        return store(guard).create("tenant", "actor", "Concurrent", "same");
                    }));
            assertThat(tasks.get(0).get(20, TimeUnit.SECONDS)).isEqualTo(tasks.get(1).get(20, TimeUnit.SECONDS));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    @Test
    void createsWorkspaceWithCodePointBoundaryDisplayName() {
        String emojiName = "a".repeat(127) + "😀";
        assertThat(emojiName.length()).isEqualTo(129);
        var created = store(guard).create("tenant", "actor", emojiName, "emoji-name");
        assertThat(created.displayName()).isEqualTo(emojiName);
        assertThat(store(guard).create("tenant", "actor", emojiName, "emoji-name")).isEqualTo(created);
    }

    @Test
    void validatesNamesAndDisabledConfiguration() {
        for (String name : List.of(" ", "a\nb", "x".repeat(129), "a".repeat(128) + "😀")) {
            assertThatThrownBy(() -> store(guard).create("tenant", "actor", name, UUID.randomUUID().toString()))
                    .isInstanceOf(ManagedAgentException.class);
        }
        properties.getRuntimeBroker().setWorkspaceCreationRoot("");
        assertThat(store(guard).enabled()).isFalse();
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Name", "key")).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isZero();
    }

    @Test
    void refusesSymlinkAndReplacedRootsAndUnbackedStorage() throws Exception {
        assertThat(guard.createdStorageRoot("tenant", "created-" + "a".repeat(64))).isNull();
        var created = store(guard).create("tenant", "actor", "Root", "root");
        Path root = guard.createdStorageRoot("tenant", storage(created.workspaceId()));
        Path moved = root.resolveSibling("moved");
        Files.move(root, moved);
        Files.createSymbolicLink(root, moved);
        assertThatThrownBy(() -> guard.createdStorageRoot("tenant", storage(created.workspaceId()))).isInstanceOf(RuntimeException.class);
        Files.delete(root);
        Files.createDirectory(root);
        Files.copy(moved.resolve(".qwen-managed-storage.json"), root.resolve(".qwen-managed-storage.json"));
        assertThatThrownBy(() -> guard.verify(binding(created.workspaceId()))).isInstanceOf(RuntimeException.class);
    }

    @Test
    void initialToolTurnAdmitsCompletedDynamicStorage() {
        var created = store(guard).create("tenant", "actor", "Tools", "tools");
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var admitted = new TransactionTemplate(new DataSourceTransactionManager(source)).execute(status ->
                sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant")
                        .actorId("actor")
                        .idempotencyKey("session-key")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .input(List.of(java.util.Map.of("type", "input_text", "text", "Read a file")))
                        .payloadDigest("payload-digest")
                        .selection(new WorkspaceSelection(created.workspaceId(), "."))
                        .build()));
        assertThat(admitted.sessionId()).isNotBlank();
        assertThatThrownBy(() -> store(guard).remove("tenant", "actor", created.workspaceId()))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThat(registry.findReadable("tenant", "actor", created.workspaceId()).state()).isEqualTo("ACTIVE");
    }

    @Test
    void refusesOverlappingPrivateRootsAndMalformedReceipt() throws Exception {
        Path base = Path.of(properties.getRuntimeBroker().getWorkspaceCreationRoot());
        properties.getRuntimeBroker().setStateDirectory(base.resolve("private").toString());
        assertThatThrownBy(() -> new WorkspaceCreationRoots(jdbc, properties)).isInstanceOf(IllegalStateException.class);
        properties.getRuntimeBroker().setStateDirectory("");
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "alias", base.toString())));
        assertThatThrownBy(() -> new WorkspaceCreationRoots(jdbc, properties)).isInstanceOf(IllegalStateException.class);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of());
        var created = store(guard).create("tenant", "actor", "Intact", "intact");
        String storage = storage(created.workspaceId());
        jdbc.update("UPDATE ma_request_receipt SET result_json = '{}' WHERE namespace = 'WORKSPACE_CREATE'");
        assertThatThrownBy(() -> guard.createdStorageRoot("tenant", storage)).isInstanceOf(RuntimeException.class);
    }

    private String storage(String workspace) {
        return jdbc.queryForObject("SELECT storage_id FROM ma_workspace WHERE workspace_id = ?", String.class, workspace);
    }

    @Test
    void selectsExistingProjectAndPersistsItsDefaultWithoutRegisteringStorageAgain() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "projects");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        Path project = Files.createDirectory(root.resolve("existing-project"));
        Files.writeString(project.resolve("README.md"), "existing project");
        var before = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'existing-runtime'");
        var created = store(guard).create("tenant", "actor", "Project", "selected",
                parent.workspaceId(), "./existing-project/");
        assertThat(created.defaultCwdRelative()).isEqualTo("existing-project");
        assertThat(storage(created.workspaceId())).isEqualTo(storage(parent.workspaceId()));
        assertThat(Files.readString(project.resolve("README.md"))).isEqualTo("existing project");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).containsEntry("holder_id", "existing-runtime")
                .containsEntry("mount_registration_id", before.get("mount_registration_id"));
        assertThat(new JdbcManagedWorkspaceRegistry(jdbc).findReadable("tenant", "actor", created.workspaceId())
                .defaultCwdRelative()).isEqualTo("existing-project");
        assertThat(store(guard).create("tenant", "actor", "Project", "selected", parent.workspaceId(),
                "existing-project")).isEqualTo(created);
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Project", "selected",
                parent.workspaceId(), ".")).isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        jdbc.update("DELETE FROM ma_workspace_access WHERE workspace_id = ?", parent.workspaceId());
        assertThat(store(guard).create("tenant", "actor", "Project", "selected", parent.workspaceId(),
                "existing-project")).isEqualTo(created);
        jdbc.update("DELETE FROM ma_workspace_access WHERE workspace_id = ?", created.workspaceId());
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Project", "selected",
                parent.workspaceId(), "existing-project")).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void browsesOnlyOwnedRealDirectoriesAndRefusesUnsafeSelections() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "browse");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        Files.createDirectory(root.resolve("project"));
        Files.createDirectory(root.resolve(".git"));
        Files.createDirectory(root.resolve(".qwen-child-workspaces"));
        Files.createSymbolicLink(root.resolve("outside"), temp);
        var page = store(guard).directories("tenant", "actor", parent.workspaceId(), ".");
        assertThat(page.root()).isEqualTo(root.toString());
        assertThat(page.directories()).extracting(WorkspaceCreationStore.Directory::name).containsExactly("project");
        for (String path : List.of("../", "outside", ".git", ".qwen-child-workspaces")) {
            String code = "outside".equals(path) ? "workspace_unavailable" : "invalid_cwd";
            assertThatThrownBy(() -> store(guard).directories("tenant", "actor", parent.workspaceId(), path))
                    .isInstanceOfAny(ManagedAgentException.class, RuntimeBrokerException.class)
                    .hasFieldOrPropertyWithValue("code", code);
            assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Unsafe", "unsafe-" + path,
                    parent.workspaceId(), path)).isInstanceOfAny(ManagedAgentException.class, RuntimeBrokerException.class)
                    .hasFieldOrPropertyWithValue("code", code);
        }
        assertThatThrownBy(() -> store(guard).directories("other", "actor", parent.workspaceId(), "."))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> store(guard).directories("tenant", "other", parent.workspaceId(), "."))
                .isInstanceOf(ManagedAgentException.class);
        for (String role : List.of("READER", "OPERATOR")) {
            jdbc.update("UPDATE ma_workspace_access SET role = ?", role);
            assertThatThrownBy(() -> store(guard).directories("tenant", "actor", parent.workspaceId(), "."))
                    .isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Refused", "role-" + role,
                    parent.workspaceId(), "project")).isInstanceOf(ManagedAgentException.class);
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
    }

    @Test
    void truncatesOnlyWhenAnotherEligibleDirectoryRemains() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "directory-limit");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        for (int index = 0; index < 100; index++) {
            Files.createDirectory(root.resolve("project-" + index));
            Files.writeString(root.resolve("ignored-" + index), "not a directory");
        }
        var complete = store(guard).directories("tenant", "actor", parent.workspaceId(), ".");
        assertThat(complete.directories()).hasSize(100);
        assertThat(complete.truncated()).isFalse();
        Files.createDirectory(root.resolve("one-more-project"));
        var limited = store(guard).directories("tenant", "actor", parent.workspaceId(), ".");
        assertThat(limited.directories()).hasSize(100);
        assertThat(limited.truncated()).isTrue();
    }

    @Test
    void preservesTheRawEntryScanBudgetWhenEntriesAreFilteredOut() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "directory-scan-limit");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        for (int index = 0; index < 1025; index++) {
            Files.writeString(root.resolve("ignored-" + index), "not a directory");
        }
        var page = store(guard).directories("tenant", "actor", parent.workspaceId(), ".");
        assertThat(page.directories()).isEmpty();
        assertThat(page.truncated()).isTrue();
    }

    @Test
    void localDirectorySelectionRefusesRemoteStorageEvenIfGeneralVerificationSucceeds() {
        var parent = store(guard).create("tenant", "actor", "Projects", "remote-parent");
        assertThat(parent.canSelectDirectory()).isTrue();
        jdbc.update("UPDATE ma_storage SET storage_kind = 'SSH_LOCAL' WHERE tenant_id = ? AND storage_id = ?",
                "tenant", storage(parent.workspaceId()));
        assertThat(registry.findReadable("tenant", "actor", parent.workspaceId()).canSelectDirectory()).isFalse();
        assertThat(registry.listReadable("tenant", "actor", null, 10))
                .allSatisfy(item -> assertThat(item.canSelectDirectory()).isFalse());
        var remoteAware = spy(guard);
        org.mockito.Mockito.doNothing().when(remoteAware).verify(org.mockito.ArgumentMatchers.any());
        assertThatThrownBy(() -> remoteAware.verifiedRoot(binding(parent.workspaceId())))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThatThrownBy(() -> store(guard).directories("tenant", "actor", parent.workspaceId(), "."))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Remote", "remote-selection",
                parent.workspaceId(), ".")).isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
    }

    @Test
    void pendingSelectionCannotRebindAfterSourceGenerationChanges() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "pending-parent");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        Files.createDirectory(root.resolve("project"));
        var interrupted = spy(guard);
        var count = new java.util.concurrent.atomic.AtomicInteger();
        doAnswer(invocation -> {
            if (count.incrementAndGet() == 2) {
                throw new IllegalStateException("interrupted after receipt");
            }
            return invocation.callRealMethod();
        }).when(interrupted).verifiedRoot(org.mockito.ArgumentMatchers.any());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "Project", "pending-selection",
                parent.workspaceId(), "project")).isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE state = 'PENDING'", Integer.class))
                .isEqualTo(1);
        jdbc.update("UPDATE ma_workspace SET workspace_generation = 2 WHERE workspace_id = ?", parent.workspaceId());
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Project", "pending-selection",
                parent.workspaceId(), "project")).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
    }

    @Test
    void concurrentSelectionPublishesOneWorkspace() throws Exception {
        var parent = store(guard).create("tenant", "actor", "Projects", "concurrent-parent");
        Path root = guard.createdStorageRoot("tenant", storage(parent.workspaceId()));
        Files.createDirectory(root.resolve("project"));
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            java.util.concurrent.Callable<JdbcManagedWorkspaceRegistry.WorkspaceSummary> action = () -> {
                barrier.await();
                return store(guard).create("tenant", "actor", "Project", "concurrent-project",
                        parent.workspaceId(), "project");
            };
            var first = pool.submit(action);
            var second = pool.submit(action);
            assertThat(first.get(20, TimeUnit.SECONDS)).isEqualTo(second.get(20, TimeUnit.SECONDS));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    private Path localProject(String name) throws Exception {
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        Path projects = temp.resolve("projects");
        Files.createDirectories(projects);
        Path project = Files.createDirectory(projects.resolve(name));
        Files.createDirectory(project.resolve(".git"));
        Files.writeString(project.resolve("README.md"), "existing content");
        return project.toRealPath();
    }

    private JdbcManagedWorkspaceRegistry.WorkspaceSummary importProject(Path project, String key) {
        return store(guard).create("tenant", "actor", project.getFileName().toString(), key, null, null, project.toString());
    }

    @Test
    void importsAnExistingProjectWithoutRegisteredParentAndResolvesAfterRestart() throws Exception {
        Path project = localProject("first");
        properties.getRuntimeBroker().setWorkspaceCreationRoot("");
        var created = importProject(project, "import");
        assertThat(created.defaultCwdRelative()).isEqualTo("first");
        assertThat(created.canSelectDirectory()).isTrue();
        assertThat(registry.accessOf("tenant", "actor", created.workspaceId()).name()).isEqualTo("OWNER");
        assertThat(registry.findReadable("tenant", "other", created.workspaceId())).isNull();
        assertThat(guard.createdStorageRoot("tenant", storage(created.workspaceId()))).isEqualTo(project.getParent());
        assertThat(Files.readString(project.resolve("README.md"))).isEqualTo("existing content");
        assertThat(Files.exists(project.resolve(".qwen-managed-storage.json"))).isFalse();
        assertThat(Files.exists(project.getParent().resolve(".qwen-managed-storage.json"))).isFalse();
        assertThat(Files.exists(Path.of(properties.getRuntimeBroker().getStateDirectory())
                .resolve("imported-projects").resolve(storage(created.workspaceId())).resolve(".qwen-managed-storage.json"))).isTrue();
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(false);
        assertThat(new WorkspaceCreationRoots(jdbc, properties).resolve("tenant", storage(created.workspaceId()), false))
                .isEqualTo(project.getParent());
        guard.verify(new ContextBinding("tenant", created.workspaceId(), 1, storage(created.workspaceId()), "first", "config", 1));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var admitted = new TransactionTemplate(new DataSourceTransactionManager(source)).execute(status ->
                sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant")
                        .actorId("actor")
                        .idempotencyKey("local-session")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .input(List.of(java.util.Map.of("type", "input_text", "text", "Read README.md")))
                        .payloadDigest("payload-digest")
                        .selection(new WorkspaceSelection(created.workspaceId(), created.defaultCwdRelative()))
                        .build()));
        assertThat(admitted.sessionId()).isNotBlank();
    }

    @Test
    void importsPlainDirectoryBesidePrivateStateWithoutRegisteringItsParent() throws Exception {
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        Path project = Files.createDirectory(temp.resolve("Work")).toRealPath();
        var created = importProject(project, "work");
        String storage = storage(created.workspaceId());
        assertThat(created.defaultCwdRelative()).isEqualTo(".");
        assertThat(new WorkspaceCreationRoots(jdbc, properties).resolve("tenant", storage, false)).isEqualTo(project);
        guard.verify(new ContextBinding("tenant", created.workspaceId(), 1, storage, ".", "config", 1));
        assertThat(importProject(project, "work")).isEqualTo(created);
        assertThatThrownBy(() -> importProject(project.getParent(), "parent"))
                .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        for (boolean gitFile : List.of(false, true)) {
            Path worktree = Files.createDirectory(temp.resolve("git-worktree-" + gitFile)).toRealPath();
            if (gitFile) {
                Files.writeString(worktree.resolve(".git"), "gitdir: /elsewhere\n");
            } else {
                Files.createDirectory(worktree.resolve(".git"));
            }
            assertThatThrownBy(() -> importProject(worktree, "worktree-" + gitFile))
                    .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
            Path child = Files.createDirectory(worktree.resolve("sub")).toRealPath();
            assertThatThrownBy(() -> importProject(child, "worktree-child-" + gitFile))
                    .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        }
    }

    @Test
    void importsWritableProjectBesidePrivateStateInsideReadOnlyParent() throws Exception {
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        Path parent = Files.createDirectory(temp.resolve("parent")).toRealPath();
        Path project = Files.createDirectory(parent.resolve("Work")).toRealPath();
        Path second = Files.createDirectory(parent.resolve("Work2")).toRealPath();
        Path readOnlyProject = Files.createDirectory(parent.resolve("ReadOnlyWork")).toRealPath();
        Path privateRuntime = Files.createDirectory(parent.resolve("runtime"));
        Path privateCreated = Files.createDirectory(parent.resolve("created"));
        properties.getRuntimeBroker().setStateDirectory(privateRuntime.toString());
        properties.getRuntimeBroker().setWorkspaceCreationRoot(privateCreated.toString());
        Files.setPosixFilePermissions(parent, PosixFilePermissions.fromString("r-xr-xr-x"));
        try {
            org.junit.jupiter.api.Assumptions.assumeFalse(Files.isWritable(parent));
            var created = importProject(project, "work");
            assertThat(created.defaultCwdRelative()).isEqualTo(".");
            assertThat(new WorkspaceCreationRoots(jdbc, properties)
                    .resolve("tenant", storage(created.workspaceId()), false)).isEqualTo(project);

            Path otherState = Files.createDirectory(temp.resolve("other-state")).toRealPath();
            Path otherCreated = Files.createDirectory(temp.resolve("other-created")).toRealPath();
            properties.getRuntimeBroker().setStateDirectory(otherState.toString());
            properties.getRuntimeBroker().setWorkspaceCreationRoot(otherCreated.toString());
            assertThatThrownBy(() -> importProject(second, "public-parent"))
                    .hasFieldOrPropertyWithValue("code", "invalid_local_directory");

            properties.getRuntimeBroker().setStateDirectory(privateRuntime.toString());
            properties.getRuntimeBroker().setWorkspaceCreationRoot(privateCreated.toString());
            Files.setPosixFilePermissions(readOnlyProject, PosixFilePermissions.fromString("r-xr-xr-x"));
            try {
                org.junit.jupiter.api.Assumptions.assumeFalse(Files.isWritable(readOnlyProject));
                assertThatThrownBy(() -> importProject(readOnlyProject, "readonly-project"))
                        .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
            } finally {
                Files.setPosixFilePermissions(readOnlyProject, PosixFilePermissions.fromString("rwxr-xr-x"));
            }
        } finally {
            Files.setPosixFilePermissions(parent, PosixFilePermissions.fromString("rwxr-xr-x"));
        }
    }

    @Test
    void importsASecondProjectWithoutRegisteringHeldParentAgain() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var original = importProject(first, "first");
        var before = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'running-runtime'");
        var next = importProject(second, "second");
        assertThat(next.defaultCwdRelative()).isEqualTo("second");
        assertThat(storage(next.workspaceId())).isEqualTo(storage(original.workspaceId()));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).containsEntry("holder_id", "running-runtime")
                .containsEntry("mount_registration_id", before.get("mount_registration_id"));
    }

    @Test
    void importedRequestReplayFreezesPathAndNeverRestoresRevokedAccess() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var created = importProject(first, "same");
        assertThat(importProject(first, "same")).isEqualTo(created);
        assertThatThrownBy(() -> importProject(second, "same")).hasFieldOrPropertyWithValue("code", "idempotency_conflict");
        jdbc.update("DELETE FROM ma_workspace_access");
        assertThatThrownBy(() -> importProject(first, "same")).hasFieldOrPropertyWithValue("code", "workspace_not_found");
        assertThatThrownBy(() -> importProject(first, "new")).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
    }

    @Test
    void webShellCreateRefusesRemovedReplayAndSiblingImportWithStorageRemovedConflict() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var json = new ObjectMapper();
        var creation = store(guard);
        var mvc = MockMvcBuilders.standaloneSetup(new WorkspaceDiscoveryController(
                new WorkspaceDiscoveryService(registry, json), creation, properties, mock(ManagedArtifactReader.class)))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(json)).build();
        String body = "{\"displayName\":\"first\",\"idempotencyKey\":\"same-key\",\"localPath\":\"" + first + "\"}";
        String createdBody = mvc.perform(action("create", body))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        String removedId = json.readTree(createdBody).get("workspaceId").asText();
        creation.remove("tenant", "actor", removedId);

        mvc.perform(action("create", body))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_storage_removed"))
                .andExpect(jsonPath("$.error.message").value("A removed workspace still owns this folder's storage. Restore it before importing another folder from the same parent directory."))
                .andExpect(jsonPath("$.error.removedWorkspaceId").value(removedId));
        mvc.perform(action("create", "{\"displayName\":\"second\",\"idempotencyKey\":\"sibling-key\",\"localPath\":\""
                        + second + "\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_storage_removed"))
                .andExpect(jsonPath("$.error.removedWorkspaceId").value(removedId));
    }

    @Test
    void refusesDisabledImportAndMixedRequestsBeforeCreatingReceipts() throws Exception {
        Path project = localProject("project");
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(false);
        assertThatThrownBy(() -> importProject(project, "disabled"))
                .hasFieldOrPropertyWithValue("code", "workspace_creation_unavailable");
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Mixed", "mixed", "source", ".", project.toString()))
                .hasFieldOrPropertyWithValue("code", "invalid_request");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isZero();
    }

    @Test
    void refusesPrivateSymlinkAndMissingDirectoriesWithoutGrantingAccess() throws Exception {
        Path project = localProject("project");
        Path privateState = Files.createDirectory(project.getParent().resolve("private-state"));
        properties.getRuntimeBroker().setStateDirectory(privateState.toString());
        assertThatThrownBy(() -> importProject(project, "overlap")).hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        assertThatThrownBy(() -> store(guard).localDirectories(privateState.toString()))
                .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        assertThat(store(guard).localDirectories(project.getParent().toString()).directories())
                .extracting(WorkspaceCreationStore.Directory::name).containsExactly("project");
        properties.getRuntimeBroker().setStateDirectory("");
        Path link = Files.createSymbolicLink(project.getParent().resolve("link"), project);
        for (String path : List.of("relative", link.toString(), project.resolve("missing").toString(),
                project.resolve(".git").toString())) {
            assertThatThrownBy(() -> store(guard).create("tenant", "actor", "Invalid", "bad-" + UUID.randomUUID(), null, null, path))
                    .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
    }

    @Test
    void pendingImportPinsPhysicalIdentityAndDoesNotRegisterReplacementRoot() throws Exception {
        Path project = localProject("project");
        var interrupted = spy(guard);
        org.mockito.Mockito.doThrow(new IllegalStateException("interrupted before registration"))
                .when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "project", "pending", null, null, project.toString()))
                .isInstanceOf(IllegalStateException.class);
        Files.move(project.getParent(), temp.resolve("old-projects"));
        Files.createDirectories(project);
        assertThatThrownBy(() -> importProject(project, "pending")).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isZero();
        assertThat(Files.exists(project.getParent().resolve(".qwen-managed-storage.json"))).isFalse();
    }

    @Test
    void pendingImportCanReuseAnotherCompletedImportOfItsPinnedParent() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var interrupted = spy(guard);
        org.mockito.Mockito.doThrow(new IllegalStateException("interrupted before registration"))
                .when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "first", "pending", null, null, first.toString()))
                .isInstanceOf(IllegalStateException.class);
        var completed = importProject(second, "completed");
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'running-runtime'");
        var retried = importProject(first, "pending");
        assertThat(storage(retried.workspaceId())).isEqualTo(storage(completed.workspaceId()));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
        assertThat(retried.defaultCwdRelative()).isEqualTo("first");
    }

    @Test
    void concurrentImportsOfTheSameRequestPublishOneWorkspace() throws Exception {
        Path project = localProject("project");
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            java.util.concurrent.Callable<JdbcManagedWorkspaceRegistry.WorkspaceSummary> action = () -> {
                barrier.await();
                return importProject(project, "concurrent-import");
            };
            var first = pool.submit(action);
            var second = pool.submit(action);
            assertThat(first.get(20, TimeUnit.SECONDS)).isEqualTo(second.get(20, TimeUnit.SECONDS));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
    }

    @Test
    void unrelatedMissingImportedRootDoesNotBlockAnotherImport() throws Exception {
        Path first = localProject("first");
        importProject(first, "first");
        Files.move(first.getParent(), temp.resolve("archived-projects"));
        Path other = Files.createDirectories(temp.resolve("other-projects/second")).toRealPath();
        assertThat(importProject(other, "second").defaultCwdRelative()).isEqualTo("second");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
    }

    @Test
    void pendingAndCompletedImportsRecheckPrivateStateAfterConfigurationChanges() throws Exception {
        Path project = localProject("project");
        var interrupted = spy(guard);
        org.mockito.Mockito.doThrow(new IllegalStateException("interrupted before registration"))
                .when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "project", "pending-private", null, null,
                project.toString())).isInstanceOf(IllegalStateException.class);
        properties.getRuntimeBroker().setStateDirectory(project.getParent().resolve("private-runtime").toString());
        assertThatThrownBy(() -> importProject(project, "pending-private"))
                .hasFieldOrPropertyWithValue("code", "invalid_local_directory");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isZero();
        properties.getRuntimeBroker().setStateDirectory("");
        var created = importProject(project, "pending-private");
        properties.getRuntimeBroker().setStateDirectory(project.getParent().resolve("private-runtime").toString());
        assertThatThrownBy(() -> new WorkspaceCreationRoots(jdbc, properties).resolve("tenant", storage(created.workspaceId()), false))
                .hasFieldOrPropertyWithValue("code", "workspace_unavailable");
    }

    @Test
    void siblingImportAfterRemovingOwnerGuidesRestoreWithoutLeakingOrCreatingReceipts() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var creation = store(guard);
        var original = importProject(first, "first-a");
        creation.remove("tenant", "actor", original.workspaceId());
        int receipts = jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class);
        int workspaces = jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class);

        assertThatThrownBy(() -> importProject(second, "second-b"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_storage_removed");
                    assertThat(error.getDetails()).containsEntry("removedWorkspaceId", original.workspaceId());
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class))
                .isEqualTo(receipts);
        assertThatThrownBy(() -> store(guard).create("tenant", "other", "second", "other-b", null, null,
                second.toString()))
                .isInstanceOfSatisfying(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(workspaces);
        assertThat(creation.removed("tenant", "actor", second.toString())).isEmpty();

        assertThat(creation.restore("tenant", "actor", original.workspaceId(), first.toString()))
                .isEqualTo(original);
        var sibling = importProject(second, "second-b");
        assertThat(sibling.defaultCwdRelative()).isEqualTo("second");
        assertThat(storage(sibling.workspaceId())).isEqualTo(storage(original.workspaceId()));
    }

    @Test
    void pendingLocalRootRetryCannotAliasOverRestoredOwnerStorage() throws Exception {
        Path first = localProject("first");
        Path second = localProject("second");
        var interrupted = spy(guard);
        org.mockito.Mockito.doThrow(new IllegalStateException("interrupted"))
                .when(interrupted).registerCreated(anyString(), anyString(), anyString());
        assertThatThrownBy(() -> store(interrupted).create("tenant", "actor", "first", "pending-k1", null, null,
                first.toString())).isInstanceOf(IllegalStateException.class);
        String pendingJson = jdbc.queryForObject(
                "SELECT result_json FROM ma_request_receipt WHERE state = 'PENDING'", String.class);
        String pendingStorage = new ObjectMapper().readTree(pendingJson).get("storageId").asText();

        var owner = importProject(second, "completed-owner");
        var creation = store(guard);
        creation.remove("tenant", "actor", owner.workspaceId());
        assertThatThrownBy(() -> importProject(first, "pending-k1"))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_storage_removed"));
        assertThat(creation.restore("tenant", "actor", owner.workspaceId(), second.toString())).isEqualTo(owner);

        assertThatThrownBy(() -> guard.registerCreated("tenant", pendingStorage, UUID.randomUUID().toString()))
                .isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
        creation.remove("tenant", "actor", owner.workspaceId());
        assertThat(creation.restore("tenant", "actor", owner.workspaceId(), second.toString())).isEqualTo(owner);
    }

    private ContextBinding binding(String workspace) {
        return new ContextBinding("tenant", workspace, 1, storage(workspace), ".", "config", 1);
    }
}
