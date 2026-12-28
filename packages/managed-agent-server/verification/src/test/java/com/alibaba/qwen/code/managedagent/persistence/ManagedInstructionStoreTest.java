package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.InstructionOperatorController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionSet;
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
        var source = new DriverManagerDataSource("jdbc:h2:mem:instructions-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setUp() throws Exception {
        var source = dataSource();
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
    void operatorSyncAssemblesNestedFilesAndAcceptsOrderInsensitiveRetry() {
        var input = List.of(
                new InstructionFile("packages/payments/QWEN.md", "  pay  "),
                new InstructionFile("QWEN.md", "\n q \n"),
                new InstructionFile("AGENTS.md", "  "));
        var expectedFiles = List.of(
                new InstructionFile("QWEN.md", "q"),
                new InstructionFile("packages/payments/QWEN.md", "pay"));
        var synced = store.syncWorkspace("tenant", "ws", null, input);
        assertThat(synced).isEqualTo(new WorkspaceInstructions(1L, "IMPORTED",
                "--- Context from: QWEN.md ---\nq\n--- End of Context from: QWEN.md ---",
                expectedFiles, false));
        // Order-insensitive retry succeeds with the stored record.
        assertThat(store.syncWorkspace("tenant", "ws", null, List.of(
                new InstructionFile("QWEN.md", "q"),
                new InstructionFile("packages/payments/QWEN.md", "pay")))).isEqualTo(synced);
        assertThat(store.workspaceTextForSession("tenant", "ws", "packages/payments"))
                .isEqualTo("--- Context from: QWEN.md ---\nq\n--- End of Context from: QWEN.md ---\n\n"
                        + "--- Context from: packages/payments/QWEN.md ---\npay\n"
                        + "--- End of Context from: packages/payments/QWEN.md ---");
        assertThat(store.workspaceTextForSession("tenant", "ws", "."))
                .isEqualTo("--- Context from: QWEN.md ---\nq\n--- End of Context from: QWEN.md ---");
        refused(() -> store.syncWorkspace("tenant", "ws", null, List.of()), 409, "instructions_revision_conflict");
        assertThat(store.syncWorkspace("tenant", "ws", 1L, List.of()))
                .isEqualTo(new WorkspaceInstructions(2L, "IMPORTED", ""));
        refused(() -> store.syncWorkspace("tenant", "missing", null, List.of()), 404, "workspace_not_found");
        refused(() -> store.syncWorkspace("tenant", "ws", 2L,
                List.of(new InstructionFile("QWEN.md", "a"), new InstructionFile("QWEN.md", "b"))),
                400, "invalid_request");
        refused(() -> store.syncWorkspace("tenant", "ws", 2L, List.of(new InstructionFile("README.md", "r"))),
                400, "invalid_request");
        refused(() -> store.syncWorkspace("tenant", "ws", 2L,
                List.of(new InstructionFile("node_modules/pkg/QWEN.md", "r"))), 400, "invalid_request");
    }

    @Test
    void sessionsImportNestedWorkspaceFilesOnceAndApiTextClearsStoredFiles() {
        when(files.instructionFiles("tenant", "ws")).thenThrow(new IllegalStateException("worker failed"));
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEmpty();
        assertThat(store.workspace("tenant", "reader", "ws").revision()).isNull();

        reset(files);
        when(files.instructionFiles("tenant", "ws")).thenReturn(new InstructionSet(List.of(
                new InstructionFile("QWEN.md", "q"),
                new InstructionFile("packages/payments/QWEN.md", "pay")), true));
        String rootImported = "--- Context from: QWEN.md ---\nq\n--- End of Context from: QWEN.md ---";
        String nestedImported = rootImported + "\n\n"
                + "--- Context from: packages/payments/QWEN.md ---\npay\n"
                + "--- End of Context from: packages/payments/QWEN.md ---";
        assertThat(store.workspaceTextForSession("tenant", "ws", "packages/payments")).isEqualTo(nestedImported);
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEqualTo(rootImported);
        verify(files, times(1)).instructionFiles("tenant", "ws");
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(
                1L, "IMPORTED", rootImported,
                List.of(new InstructionFile("QWEN.md", "q"), new InstructionFile("packages/payments/QWEN.md", "pay")),
                true));

        // API text overrides every directory and clears stored files.
        assertThat(store.setWorkspace("tenant", "operator", "ws", 1L, "api text"))
                .isEqualTo(new WorkspaceInstructions(2L, "API", "api text"));
        assertThat(store.workspaceTextForSession("tenant", "ws", "packages/payments")).isEqualTo("api text");
        assertThat(store.workspace("tenant", "reader", "ws"))
                .isEqualTo(new WorkspaceInstructions(2L, "API", "api text"));
    }

    @Test
    void ignoresStaleInstructionsFilesLeftBehindByOlderVersionWrites() {
        store.syncWorkspace("tenant", "ws", null, List.of(
                new InstructionFile("QWEN.md", "root v1"),
                new InstructionFile("packages/payments/QWEN.md", "pay v1")));
        assertThat(store.workspaceTextForSession("tenant", "ws", "packages/payments"))
                .contains("root v1").contains("pay v1");

        // Simulate a V10 replica writing rev 2 IMPORTED without updating instructions_files.
        jdbc.update("UPDATE ma_workspace SET instructions_revision = 2, instructions_source = 'IMPORTED',"
                + " instructions_text = ? WHERE tenant_id = 'tenant' AND workspace_id = 'ws'", "root v2");
        assertThat(store.workspace("tenant", "reader", "ws"))
                .isEqualTo(new WorkspaceInstructions(2L, "IMPORTED", "root v2"));
        assertThat(store.workspaceTextForSession("tenant", "ws", "packages/payments")).isEqualTo("root v2");

        // Simulate V10 API overwrite (rev 3) followed by V10 IMPORTED clear (rev 4), still leaving rev 1 JSON behind.
        jdbc.update("UPDATE ma_workspace SET instructions_revision = 3, instructions_source = 'API',"
                + " instructions_text = 'api v3' WHERE tenant_id = 'tenant' AND workspace_id = 'ws'");
        assertThat(store.workspace("tenant", "reader", "ws"))
                .isEqualTo(new WorkspaceInstructions(3L, "API", "api v3"));
        jdbc.update("UPDATE ma_workspace SET instructions_revision = 4, instructions_source = 'IMPORTED',"
                + " instructions_text = '' WHERE tenant_id = 'tenant' AND workspace_id = 'ws'");
        assertThat(store.workspace("tenant", "reader", "ws"))
                .isEqualTo(new WorkspaceInstructions(4L, "IMPORTED", ""));
        assertThat(store.workspaceTextForSession("tenant", "ws", "packages/payments")).isEmpty();

        // A subsequent V11 write binds the new catalog to rev 5 cleanly.
        var synced = store.syncWorkspace("tenant", "ws", 4L, List.of(
                new InstructionFile("packages/payments/QWEN.md", "pay v5")));
        assertThat(synced).isEqualTo(new WorkspaceInstructions(5L, "IMPORTED", "",
                List.of(new InstructionFile("packages/payments/QWEN.md", "pay v5")), false));
        assertThat(store.workspaceTextForSession("tenant", "ws", "packages/payments"))
                .isEqualTo("--- Context from: packages/payments/QWEN.md ---\npay v5\n"
                        + "--- End of Context from: packages/payments/QWEN.md ---");
    }

    @Test
    void concurrentFirstAdmissionsRecordOneImport() throws Exception {
        int admissions = 4;
        var reading = new CountDownLatch(admissions);
        when(files.instructionFiles("tenant", "ws")).thenAnswer(call -> {
            reading.countDown();
            assertThat(reading.await(10, TimeUnit.SECONDS)).isTrue();
            return new InstructionSet(List.of(new InstructionFile("QWEN.md", "q")), false);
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
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(
                1L, "IMPORTED", imported, List.of(new InstructionFile("QWEN.md", "q")), false));
    }

    @Test
    void anAdmissionThatLosesTheFirstWriteAdoptsTheWinner() {
        String synced = "--- Context from: AGENTS.md ---\nsynced\n--- End of Context from: AGENTS.md ---";
        when(files.instructionFiles("tenant", "ws")).thenAnswer(call -> {
            store.syncWorkspace("tenant", "ws", null, List.of(new InstructionFile("AGENTS.md", "synced")));
            return new InstructionSet(List.of(new InstructionFile("QWEN.md", "q")), false);
        });
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEqualTo(synced);
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(
                1L, "IMPORTED", synced, List.of(new InstructionFile("AGENTS.md", "synced")), false));
    }

    @Test
    void refusedFileIsSkippedWhileValidFilesAreStored() {
        when(files.instructionFiles("tenant", "ws")).thenReturn(new InstructionSet(List.of(
                new InstructionFile("QWEN.md", "a\0b"),
                new InstructionFile("packages/good/QWEN.md", "good")), false));
        assertThat(store.workspaceTextForSession("tenant", "ws", "packages/good"))
                .isEqualTo("--- Context from: packages/good/QWEN.md ---\ngood\n"
                        + "--- End of Context from: packages/good/QWEN.md ---");
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEmpty();
        verify(files, times(1)).instructionFiles("tenant", "ws");
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(
                1L, "IMPORTED", "", List.of(new InstructionFile("packages/good/QWEN.md", "good")), false));
    }

    @Test
    void unreadableStorageImportsNothingButTheExplicitImportRefusesIt() {
        when(files.instructionFiles("tenant", "ws")).thenReturn(null);
        refused(() -> store.importWorkspace("tenant", "operator", "ws", null), 409, "workspace_files_unsupported");
        refused(() -> store.importWorkspace("tenant", "reader", "ws", null), 403, "workspace_forbidden");
        assertThat(store.workspaceTextForSession("tenant", "ws")).isEmpty();
        assertThat(store.workspace("tenant", "reader", "ws")).isEqualTo(new WorkspaceInstructions(1L, "IMPORTED", ""));

        when(files.instructionFiles("tenant", "ws")).thenReturn(
                new InstructionSet(List.of(new InstructionFile("AGENTS.md", "a")), false));
        assertThat(store.importWorkspace("tenant", "operator", "ws", 1L).text())
                .isEqualTo("--- Context from: AGENTS.md ---\na\n--- End of Context from: AGENTS.md ---");
    }

    @Test
    void operatorRoutesRequireTheOperatorCredentialAndExposeFiles() throws Exception {
        mvc.perform(get(BASE + "/default-user-instructions").header("X-Qwen-Tenant-Id", "tenant"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("operator_credential_required"));
        mvc.perform(operator(post(BASE + "/default-user-instructions"))
                .content("{\"expectedRevision\":null,\"text\":\"house rules\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(1));
        mvc.perform(operator(get(BASE + "/default-user-instructions")))
                .andExpect(status().isOk()).andExpect(jsonPath("$.text").value("house rules"));
        mvc.perform(operator(post(BASE + "/workspaces/ws/instructions"))
                .content("{\"expectedRevision\":null,\"instructionFiles\":["
                        + "{\"name\":\"packages/a/QWEN.md\",\"text\":\"mod\"},"
                        + "{\"name\":\"QWEN.md\",\"text\":\"q\"}]}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.source").value("IMPORTED"))
                .andExpect(jsonPath("$.files[0].name").value("QWEN.md"))
                .andExpect(jsonPath("$.files[1].name").value("packages/a/QWEN.md"))
                .andExpect(jsonPath("$.filesTruncated").value(false));
        mvc.perform(operator(get(BASE + "/workspaces/ws/instructions")))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.revision").value(1))
                .andExpect(jsonPath("$.files[1].name").value("packages/a/QWEN.md"));
        mvc.perform(operator(post(BASE + "/workspaces/ws/instructions"))
                .content("{\"expectedRevision\":1,\"instructionFiles\":[],\"extra\":true}"))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(operator(post(BASE + "/workspaces/ws/instructions"))
                .content("{\"expectedRevision\":1,\"instructionFiles\":[{\"text\":\"q\"}]}"))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.error.code").value("invalid_request"));
        // Default user instructions keeps the 160 KiB body cap while workspace sync allows up to 640 KiB.
        mvc.perform(operator(post(BASE + "/default-user-instructions"))
                .content(" ".repeat(160 * 1024 + 1)))
                .andExpect(status().isPayloadTooLarge())
                .andExpect(jsonPath("$.error.code").value("instructions_too_large"));
        String largeSync = "{\"expectedRevision\":1,\"instructionFiles\":["
                + "{\"name\":\"a/QWEN.md\",\"text\":\"" + "a".repeat(60 * 1024) + "\"},"
                + "{\"name\":\"b/QWEN.md\",\"text\":\"" + "b".repeat(60 * 1024) + "\"},"
                + "{\"name\":\"c/QWEN.md\",\"text\":\"" + "c".repeat(60 * 1024) + "\"}]}";
        mvc.perform(operator(post(BASE + "/workspaces/ws/instructions")).content(largeSync))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.revision").value(2))
                .andExpect(jsonPath("$.files.length()").value(3));
        mvc.perform(operator(post(BASE + "/workspaces/ws/instructions"))
                .content(" ".repeat(640 * 1024 + 1)))
                .andExpect(status().isPayloadTooLarge())
                .andExpect(jsonPath("$.error.code").value("instructions_too_large"));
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
