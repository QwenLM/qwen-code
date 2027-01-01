package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionSet;
import com.alibaba.qwen.code.managedagent.contracts.instructions.ManagedSessionInstructions.Pinned;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleSet;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.SkippedRule;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class JdbcManagedSessionInstructionsTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private ManagedSchemaJdbcTemplate jdbc;
    private ManagedInstructionStore store;
    private ManagedRulesStore rules;
    private WorkspaceFileStore files;
    private JdbcManagedSessionInstructions sessions;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:session-instructions-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setUp() {
        var source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        files = mock(WorkspaceFileStore.class);
        store = new ManagedInstructionStore(jdbc, new JdbcManagedWorkspaceRegistry(jdbc), files);
        rules = new ManagedRulesStore(jdbc, new JdbcManagedWorkspaceRegistry(jdbc), files);
        ManagedSessionStore resources = mock(ManagedSessionStore.class);
        when(resources.publishSessionInstructions(anyString(), anyString(), anyString(), anyString(), anyString()))
                .thenAnswer(call -> publish(call.getArgument(0), call.getArgument(1), call.getArgument(2),
                        call.getArgument(3), call.getArgument(4)));
        sessions = new JdbcManagedSessionInstructions(jdbc, new DataSourceTransactionManager(source), store,
                rules, resources);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES ('tenant', 'ws', 1, 'storage', 'ws', 'config', 'policy', 'ACTIVE')");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', 'ws', 'alice', 'OPERATOR')");
    }

    @Test
    void pinsTheOwnersLayersOnceAndChildrenInheritThem() {
        store.setWorkspace("tenant", "alice", "ws", null, "rules");
        store.setUser("tenant", "alice", null, "brief");
        store.setDefaultUser("tenant", null, "house");
        session("root", "ws", "alice", null, ".");
        session("child", "ws", "alice", "root", "packages/payments");

        var pinned = sessions.pin("tenant", "root", "ws", true);
        assertThat(text("root", pinned.workspace())).isEqualTo("rules");
        assertThat(text("root", pinned.user())).isEqualTo("brief");
        store.setUser("tenant", "alice", 1L, "changed");
        assertThat(sessions.pin("tenant", "root", "ws", true)).isEqualTo(pinned);

        var child = sessions.pin("tenant", "child", "ws", true);
        assertThat(text("child", child.workspace())).isEqualTo("rules");
        assertThat(text("child", child.user())).isEqualTo("brief");

        // A parent that never pinned is only read: the child publishes its own.
        session("unpinned", "ws", "alice", null, ".");
        session("early-child", "ws", "alice", "unpinned", ".");
        var early = sessions.pin("tenant", "early-child", "ws", true);
        assertThat(text("early-child", early.user())).isEqualTo("changed");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE session_id = 'unpinned'", Integer.class))
                .isZero();
        verify(files, never()).instructionFiles(anyString(), anyString());
    }

    @Test
    void pinsHierarchicalChainForNestedCwdAndSessionWorktrees() throws Exception {
        store.syncWorkspace("tenant", "ws", null, List.of(
                new InstructionFile("QWEN.md", "root qwen"),
                new InstructionFile("AGENTS.md", "root agents"),
                new InstructionFile("repo/QWEN.md", "repo qwen"),
                new InstructionFile("repo/packages/payments/QWEN.md", "pay qwen"),
                new InstructionFile("repo/packages/payments/AGENTS.md", "pay agents"),
                new InstructionFile("repo/packages/web/QWEN.md", "web qwen")));
        session("at-root", "ws", "alice", null, ".");
        session("at-payments", "ws", "alice", null, "repo/packages/payments");
        session("child-at-web", "ws", "alice", "at-payments", "repo/packages/web");

        String worktreeId = "a".repeat(32);
        String worktreeRoot = ".qwen-managed-worktrees/" + worktreeId;
        String worktreeCwd = worktreeRoot + "/packages/payments";
        session("at-worktree", "ws", "alice", null, worktreeCwd);
        var plan = new SessionWorktreeStore.Plan("tenant", "ws", 1, "storage",
                "repo/packages/payments", "context", 1, "/tmp/ws", "1:2",
                "repo", "packages/payments", "/tmp/ws/repo/.git", "1:3",
                "HEAD", "b".repeat(40), worktreeId, worktreeRoot, worktreeCwd, "branch");
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, gmt_create, gmt_modified)"
                + " VALUES ('tenant', 'at-worktree', 'ws', 'storage', ?, ?, 'alice', 'READY', 1, ?, 'op-1', 1, 1)",
                ManagedSchemaKeys.identity("local:/tmp/ws"), worktreeId, JSON.writeValueAsString(plan));

        var rootPinned = sessions.pin("tenant", "at-root", "ws", true);
        assertThat(text("at-root", rootPinned.workspace()))
                .isEqualTo("--- Context from: QWEN.md ---\nroot qwen\n--- End of Context from: QWEN.md ---\n\n"
                        + "--- Context from: AGENTS.md ---\nroot agents\n--- End of Context from: AGENTS.md ---");

        String expectedPayments = "--- Context from: QWEN.md ---\nroot qwen\n--- End of Context from: QWEN.md ---\n\n"
                + "--- Context from: repo/QWEN.md ---\nrepo qwen\n--- End of Context from: repo/QWEN.md ---\n\n"
                + "--- Context from: repo/packages/payments/QWEN.md ---\npay qwen\n"
                + "--- End of Context from: repo/packages/payments/QWEN.md ---\n\n"
                + "--- Context from: AGENTS.md ---\nroot agents\n--- End of Context from: AGENTS.md ---\n\n"
                + "--- Context from: repo/packages/payments/AGENTS.md ---\npay agents\n"
                + "--- End of Context from: repo/packages/payments/AGENTS.md ---";
        var paymentsPinned = sessions.pin("tenant", "at-payments", "ws", true);
        assertThat(text("at-payments", paymentsPinned.workspace())).isEqualTo(expectedPayments);

        // Worktree Session maps .qwen-managed-worktrees/<id>/packages/payments back to repo/packages/payments.
        var worktreePinned = sessions.pin("tenant", "at-worktree", "ws", true);
        assertThat(text("at-worktree", worktreePinned.workspace())).isEqualTo(expectedPayments);

        // A child worktree copies a repository that can itself be a Session worktree.
        String childWorktree = ".qwen-child-workspaces/" + "c".repeat(32);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state, workspace_kind, parent_workspace_id, repository_relative)"
                + " VALUES ('tenant', ?, 1, 'storage', 'child', 'config', 'policy', 'ACTIVE', 'CHILD_GIT', 'ws', ?)",
                "c".repeat(32), worktreeRoot);
        for (var mapping : Map.of(".", ".", "repo/packages", "repo/packages", worktreeRoot, "repo", worktreeCwd,
                "repo/packages/payments", childWorktree, "repo", childWorktree + "/packages/web", "repo/packages/web",
                ".qwen-managed-worktrees/unknown/a", ".qwen-managed-worktrees/unknown/a").entrySet()) {
            assertThat(ProjectDirectories.projectRelative(jdbc, "tenant", mapping.getKey())).isEqualTo(mapping.getValue());
        }

        // Child Session inherits its parent's texts regardless of its own cwd_relative.
        var childPinned = sessions.pin("tenant", "child-at-web", "ws", true);
        assertThat(text("child-at-web", childPinned.workspace())).isEqualTo(expectedPayments);
    }

    @Test
    void aSessionKeepsTheRulesItStartedWithAndItsChildCopiesThem() {
        String directory = ".qwen-managed-worktrees/" + "a".repeat(32);
        rules.sync("tenant", "ws", null, List.of(new RuleFile(".qwen/rules/base.md", "old")));
        session("root", "ws", "alice", null, directory);
        session("child", "ws", "alice", "root", ".");
        session("unassigned", null, "alice", null, null);

        var pinned = sessions.pin("tenant", "root", "ws", true);
        assertThat(pinned.rules().kind()).isEqualTo(WorkspaceRules.KIND);
        assertThat(sessions.hasRules("tenant", "root")).isTrue();
        rules.sync("tenant", "ws", 1L, List.of(new RuleFile(".qwen/rules/base.md", "new")));
        assertThat(sessions.pin("tenant", "root", "ws", true)).isEqualTo(pinned);
        assertThat(text("root", pinned.rules()))
                .isEqualTo(WorkspaceRules.encode(List.of(new RuleFile(".qwen/rules/base.md", "old"))));
        assertThat(text("child", sessions.pin("tenant", "child", "ws", true).rules()))
                .isEqualTo(text("root", pinned.rules()));

        session("later", "ws", "alice", null, ".");
        assertThat(text("later", sessions.pin("tenant", "later", "ws", true).rules()))
                .isEqualTo(WorkspaceRules.encode(List.of(new RuleFile(".qwen/rules/base.md", "new"))));
        assertThat(sessions.pin("tenant", "unassigned", "ws", true).rules()).isNull();
    }

    @Test
    void theFirstSessionImportsRulesAlsoWhenTheInstructionsWereImportedBefore() {
        var base = new RuleFile(".qwen/rules/base.md", "base");
        store.syncWorkspace("tenant", "ws", null, List.of(new InstructionFile("QWEN.md", "q")));
        when(files.ruleFiles("tenant", "ws")).thenReturn(new RuleSet(List.of(base),
                List.of(new SkippedRule(".qwen/rules/huge.md", "file_too_large")), true));
        session("root", "ws", "alice", null, ".");

        var pinned = sessions.pin("tenant", "root", "ws", true);
        assertThat(text("root", pinned.rules())).isEqualTo(WorkspaceRules.encode(List.of(base)));
        assertThat(rules.rules("tenant", "ws").skipped()).hasSize(1);
        assertThat(store.workspace("tenant", "alice", "ws").revision()).isEqualTo(1L);
    }

    @Test
    void anOlderHarnessStartsASessionWithoutRulesForGood() {
        store.setUser("tenant", "alice", null, "brief");
        rules.sync("tenant", "ws", null, List.of(new RuleFile(".qwen/rules/base.md", "rule")));
        session("root", "ws", "alice", null, ".");
        session("child", "ws", "alice", "root", ".");

        var pinned = sessions.pin("tenant", "root", "ws", false);
        assertThat(text("root", pinned.user())).isEqualTo("brief");
        assertThat(pinned.rules()).isNull();
        assertThat(sessions.hasRules("tenant", "root")).isFalse();
        assertThat(sessions.pin("tenant", "root", "ws", true)).isEqualTo(pinned);
        assertThat(sessions.pin("tenant", "child", "ws", true).rules()).isNull();
    }

    @Test
    void sessionsWithoutOwnTextGetTheDefaultAndEmptyLayersPublishNothing() {
        store.setDefaultUser("tenant", null, "house");
        store.setUser("tenant", "bob", null, "");
        session("carol-session", "ws", "carol", null, ".");
        session("bob-session", null, "bob", null, null);
        when(files.instructionFiles("tenant", "ws")).thenReturn(null);

        var carol = sessions.pin("tenant", "carol-session", "ws", true);
        assertThat(carol.workspace()).isNull();
        assertThat(text("carol-session", carol.user())).isEqualTo("house");
        assertThat(store.workspace("tenant", "alice", "ws").revision()).isEqualTo(1L);

        var bob = sessions.pin("tenant", "bob-session", "ws", true);
        assertThat(bob.workspace()).isNull();
        assertThat(bob.user()).isNull();
    }

    @Test
    void concurrentPinsOfOneSessionPublishEachLayerOnce() throws Exception {
        store.setUser("tenant", "alice", null, "brief");
        session("root", "ws", "alice", null, ".");
        int pins = 3;
        var resolving = new CountDownLatch(pins);
        when(files.instructionFiles("tenant", "ws")).thenAnswer(call -> {
            resolving.countDown();
            assertThat(resolving.await(10, TimeUnit.SECONDS)).isTrue();
            return new InstructionSet(List.of(new InstructionFile("QWEN.md", "q")), false);
        });
        List<Callable<Pinned>> pin = Collections.nCopies(pins, () -> sessions.pin("tenant", "root", "ws", true));
        var pool = Executors.newFixedThreadPool(pins);
        Set<Pinned> answers = new HashSet<>();
        try {
            for (var answer : pool.invokeAll(pin)) {
                answers.add(answer.get());
            }
        } finally {
            pool.shutdownNow();
        }
        assertThat(answers).hasSize(1);
        var pinned = answers.iterator().next();
        assertThat(text("root", pinned.workspace())).contains("q");
        assertThat(text("root", pinned.user())).isEqualTo("brief");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE session_id = 'root'", Integer.class))
                .isEqualTo(2);
    }

    private void session(String id, String workspace, String owner, String parent, String cwdRelative) {
        if (workspace == null) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified,"
                    + " creator_actor_key, owner_actor_key, parent_session_id) VALUES ('tenant', ?, 'agent', 0, 0, ?, ?, ?)",
                    id, owner, owner, parent);
            return;
        }
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified, workspace_id,"
                + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref, context_revision,"
                + " workspace_config_ref, workspace_policy_ref, creator_actor_key, owner_actor_key, parent_session_id)"
                + " VALUES ('tenant', ?, 'agent', 0, 0, ?, 1, 'storage', ?, 'context', 1, 'config', 'policy', ?, ?, ?)",
                id, workspace, cwdRelative, owner, owner, parent);
    }

    private ToolResultResourceRef publish(String tenant, String workspace, String session, String kind, String text) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bytes);
        String id = kind.replace("managed-", "") + "-" + digest;
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                + " byte_length, sha256, storage_kind, inline_bytes, publish_command_id, state, gmt_create, last_verified_at)"
                + " VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'MYSQL_INLINE', ?, ?, 'PUBLISHED', 1, 1)",
                tenant, workspace, session, id, kind, bytes.length, digest, bytes, id);
        return new ToolResultResourceRef(id, kind, 1, bytes.length, digest);
    }

    private String text(String session, ToolResultResourceRef ref) {
        return new String(jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE session_id = ? AND resource_id = ?",
                byte[].class, session, ref.resourceId()), StandardCharsets.UTF_8);
    }
}
