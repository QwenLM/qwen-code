package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.InstructionOperatorController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionFile;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore.UserInstructions;
import com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore.WorkspaceInstructions;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import javax.sql.DataSource;

import java.net.InetAddress;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.reset;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedInstructionStoreTest {
    private static final String BASE = "/internal/managed-workspaces/v1";
    private ManagedSchemaJdbcTemplate jdbc;
    private ManagedInstructionStore store;
    private WorkspaceFileStore files;
    private MockMvc mvc;

    protected DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:instructions-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    @BeforeEach
    void setUp() throws Exception {
        var source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        files = mock(WorkspaceFileStore.class);
        store = new ManagedInstructionStore(jdbc, new JdbcManagedWorkspaceRegistry(jdbc), files);
        workspace("ws", "ROOT", null);
        workspace("child", "CHILD_GIT", "ws");
        grant("ws", "reader", "READER");
        grant("ws", "operator", "OPERATOR");
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("operator-secret");
        var server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        mvc = MockMvcBuilders.standaloneSetup(new InstructionOperatorController(store, properties, server))
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(new ObjectMapper())).build();
    }

    @Test
    void workspaceInstructionsFollowGrantsAndRevisions() {
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(null, null, null));
        refused(() -> store.workspace("tenant", "stranger", "ws"), 404, "workspace_not_found");
        refused(() -> store.setWorkspace("tenant", "reader", "ws", null, "rules"), 403, "workspace_forbidden");
        refused(() -> store.workspace("tenant", "operator", "child"), 404, "workspace_not_found");

        assertThat(store.setWorkspace("tenant", "operator", "ws", null, "rules"))
                .isEqualTo(new WorkspaceInstructions(1L, "API", "rules"));
        refused(() -> store.setWorkspace("tenant", "operator", "ws", null, "again"), 409,
                "instructions_revision_conflict");
        refused(() -> store.setWorkspace("tenant", "operator", "ws", 1L, "x".repeat(InstructionTexts.MAX_BYTES + 1)),
                413, "instructions_too_large");
        assertThat(store.setWorkspace("tenant", "operator", "ws", 1L, ""))
                .isEqualTo(new WorkspaceInstructions(2L, "API", ""));
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(2L, "API", ""));
    }

    @Test
    void userInstructionsBelongToTheirActorAndTheDefaultToTheTenant() {
        refused(() -> store.user("tenant", null), 401, "actor_required");
        assertThat(store.user("tenant", "alice")).isEqualTo(new UserInstructions(null, null));
        assertThat(store.setUser("tenant", "alice", null, "brief")).isEqualTo(new UserInstructions(1L, "brief"));
        assertThat(store.user("tenant", "bob")).isEqualTo(new UserInstructions(null, null));
        refused(() -> store.setUser("tenant", "alice", null, "brief"), 409, "instructions_revision_conflict");
        assertThat(store.setUser("tenant", "alice", 1L, "")).isEqualTo(new UserInstructions(2L, ""));

        assertThat(store.defaultUser("tenant")).isEqualTo(new UserInstructions(null, null));
        assertThat(store.setDefaultUser("tenant", null, "house rules")).isEqualTo(new UserInstructions(1L, "house rules"));
        // A lost reply's retry finds its own write and succeeds; any other
        // stale write still conflicts.
        assertThat(store.setDefaultUser("tenant", null, "house rules")).isEqualTo(new UserInstructions(1L, "house rules"));
        refused(() -> store.setDefaultUser("tenant", null, "other"), 409, "instructions_revision_conflict");
        assertThat(store.defaultUser("other-tenant")).isEqualTo(new UserInstructions(null, null));
    }

    @Test
    void operatorSyncAssemblesTheFilesAndAcceptsItsOwnRetry() {
        var files = List.of(new InstructionFile("QWEN.md", "\n q \n"), new InstructionFile("AGENTS.md", "  "));
        var synced = store.syncWorkspace("tenant", "ws", null, files);
        assertThat(synced).isEqualTo(new WorkspaceInstructions(1L, "IMPORTED",
                "--- Context from: QWEN.md ---\nq\n--- End of Context from: QWEN.md ---"));
        assertThat(store.syncWorkspace("tenant", "ws", null, files)).isEqualTo(synced);
        refused(() -> store.syncWorkspace("tenant", "ws", null, List.of()), 409, "instructions_revision_conflict");
        assertThat(store.syncWorkspace("tenant", "ws", 1L, List.of())).isEqualTo(new WorkspaceInstructions(2L, "IMPORTED", ""));
        refused(() -> store.syncWorkspace("tenant", "missing", null, List.of()), 404, "workspace_not_found");
        refused(() -> store.syncWorkspace("tenant", "ws", 2L,
                List.of(new InstructionFile("AGENTS.md", "a"), new InstructionFile("QWEN.md", "q"))), 400, "invalid_request");
        refused(() -> store.syncWorkspace("tenant", "ws", 2L, List.of(new InstructionFile("README.md", "r"))),
                400, "invalid_request");
    }

    @Test
    void sessionsImportTheWorkspaceFilesOnceAndKeepAnyStoredRecord() {
        when(files.instructionFiles("tenant", "ws")).thenThrow(new IllegalStateException("worker failed"));
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEmpty();
        assertThat(store.workspace("tenant", "reader", "ws").revision()).isNull();

        reset(files);
        when(files.instructionFiles("tenant", "ws")).thenReturn(List.of(new InstructionFile("QWEN.md", "q")));
        String imported = "--- Context from: QWEN.md ---\nq\n--- End of Context from: QWEN.md ---";
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEqualTo(imported);
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEqualTo(imported);
        verify(files, times(1)).instructionFiles("tenant", "ws");
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(1L, "IMPORTED", imported));

        store.setWorkspace("tenant", "operator", "ws", 1L, "api text");
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEqualTo("api text");
    }

    @Test
    void concurrentFirstAdmissionsRecordOneImport() throws Exception {
        int admissions = 4;
        var reading = new CountDownLatch(admissions);
        when(files.instructionFiles("tenant", "ws")).thenAnswer(call -> {
            reading.countDown();
            assertThat(reading.await(10, TimeUnit.SECONDS)).isTrue();
            return List.of(new InstructionFile("QWEN.md", "q"));
        });
        String imported = "--- Context from: QWEN.md ---\nq\n--- End of Context from: QWEN.md ---";
        List<Callable<String>> admit = Collections.nCopies(admissions,
                () -> store.workspaceTextForSession("tenant", "ws"));
        var pool = Executors.newFixedThreadPool(admissions);
        try {
            for (var text : pool.invokeAll(admit)) {
                assertThat(text.get()).isEqualTo(imported);
            }
        } finally {
            pool.shutdownNow();
        }
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(1L, "IMPORTED", imported));
    }

    @Test
    void anAdmissionThatLosesTheFirstWriteAdoptsTheWinner() {
        String synced = "--- Context from: AGENTS.md ---\nsynced\n--- End of Context from: AGENTS.md ---";
        when(files.instructionFiles("tenant", "ws")).thenAnswer(call -> {
            store.syncWorkspace("tenant", "ws", null, List.of(new InstructionFile("AGENTS.md", "synced")));
            return List.of(new InstructionFile("QWEN.md", "q"));
        });
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEqualTo(synced);
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(1L, "IMPORTED", synced));
    }

    @Test
    void refusedFileContentRecordsAnEmptyImportOnce() {
        when(files.instructionFiles("tenant", "ws")).thenReturn(List.of(new InstructionFile("QWEN.md", "a\0b")));
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEmpty();
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEmpty();
        verify(files, times(1)).instructionFiles("tenant", "ws");
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(1L, "IMPORTED", ""));
    }

    @Test
    void unreadableStorageImportsNothingButTheExplicitImportRefusesIt() {
        when(files.instructionFiles("tenant", "ws")).thenReturn(null);
        refused(() -> store.importWorkspace("tenant", "operator", "ws", null), 409, "workspace_files_unsupported");
        refused(() -> store.importWorkspace("tenant", "reader", "ws", null), 403, "workspace_forbidden");
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEmpty();
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(1L, "IMPORTED", ""));

        when(files.instructionFiles("tenant", "ws")).thenReturn(List.of(new InstructionFile("AGENTS.md", "a")));
        assertThat(store.importWorkspace("tenant", "operator", "ws", 1L).text())
                .isEqualTo("--- Context from: AGENTS.md ---\na\n--- End of Context from: AGENTS.md ---");
    }

    @Test
    void assemblyTruncatesOnACodePointBoundary() {
        String big = "中".repeat(InstructionTexts.MAX_BYTES / 3);
        String assembled = InstructionTexts.assemble(List.of(new InstructionFile("QWEN.md", big),
                new InstructionFile("AGENTS.md", "tail")));
        assertThat(assembled.getBytes(java.nio.charset.StandardCharsets.UTF_8).length)
                .isLessThanOrEqualTo(InstructionTexts.MAX_BYTES);
        assertThat(assembled).startsWith("--- Context from: QWEN.md ---\n中")
                .endsWith("\n[Truncated: the instructions exceed the Hosted context limit.]").doesNotContain("tail");
    }

    @Test
    void operatorRoutesRequireTheOperatorCredential() throws Exception {
        mvc.perform(get(BASE + "/default-user-instructions").header("X-Qwen-Tenant-Id", "tenant"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("operator_credential_required"));
        mvc.perform(operator(post(BASE + "/default-user-instructions"))
                .content("{\"expectedRevision\":null,\"text\":\"house rules\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(1));
        mvc.perform(operator(get(BASE + "/default-user-instructions")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.text").value("house rules"));
        mvc.perform(operator(post(BASE + "/workspaces/ws/instructions"))
                .content("{\"expectedRevision\":null,\"instructionFiles\":[{\"name\":\"QWEN.md\",\"text\":\"q\"}]}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.source").value("IMPORTED"));
        mvc.perform(operator(get(BASE + "/workspaces/ws/instructions")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(1));
        mvc.perform(operator(post(BASE + "/workspaces/ws/instructions"))
                .content("{\"expectedRevision\":1,\"instructionFiles\":[],\"extra\":true}"))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(operator(post(BASE + "/workspaces/ws/instructions"))
                .content("{\"expectedRevision\":1,\"instructionFiles\":[{\"text\":\"q\"}]}"))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.error.code").value("invalid_request"));
    }

    private MockHttpServletRequestBuilder operator(MockHttpServletRequestBuilder request) {
        return request.contentType("application/json").header("X-Qwen-Tenant-Id", "tenant")
                .header("Authorization", "Bearer operator-secret").with(each -> {
                    each.setLocalAddr("127.0.0.1");
                    each.setRemoteAddr("127.0.0.1");
                    return each;
                });
    }

    private void workspace(String id, String kind, String parent) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state, workspace_kind, parent_workspace_id)"
                + " VALUES ('tenant', ?, 1, 'storage', ?, 'config', 'policy', 'ACTIVE', ?, ?)", id, id, kind, parent);
    }

    private void grant(String workspace, String actor, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES ('tenant', ?, ?, ?)",
                workspace, actor, role);
    }

    private static void refused(Runnable action, int status, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(status);
            assertThat(error.getCode()).isEqualTo(code);
        });
    }
}
