package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.api.WorkspaceRulesController;
import com.alibaba.qwen.code.managedagent.api.WorkspaceRulesOperatorController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.ReadRule;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleSet;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.SkippedRule;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRulesStore.Rules;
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
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Collectors;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.reset;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** See docs/design/2026-12-31-managed-workspace-rules.md. */
class ManagedRulesStoreTest {
    private static final RuleFile BASE = new RuleFile(".qwen/rules/base.md", " BASE \n");
    private static final RuleFile SQL = new RuleFile(".qwen/rules/data/sql.md", "---\npaths: ['**/*.sql']\n---\nSQL");
    private ManagedSchemaJdbcTemplate jdbc;
    private WorkspaceFileStore files;
    private ManagedRulesStore store;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:rules-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setUp() {
        jdbc = new ManagedSchemaJdbcTemplate(dataSource());
        files = mock(WorkspaceFileStore.class);
        store = new ManagedRulesStore(jdbc, new JdbcManagedWorkspaceRegistry(jdbc), files);
        workspace("ws", "ROOT", null);
        workspace("child", "CHILD_GIT", "ws");
        for (String role : List.of("READER", "OPERATOR")) {
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES ('tenant', 'ws', ?, ?)", role.toLowerCase(Locale.ROOT), role);
        }
    }

    @Test
    void aSyncReplacesTheWholeSetUnderItsRevision() {
        assertThat(store.rules("tenant", "ws")).isEqualTo(new Rules(null, List.of(), List.of(), false));
        assertThat(store.encodedForSession("tenant", "ws")).isEmpty();

        // Files keep their text byte for byte and are sorted by UTF-16 code units, as the CLI sorts them.
        var upper = new RuleFile(".qwen/rules/Z.md", "Z");
        var stored = store.sync("tenant", "ws", null, List.of(SQL, BASE, upper));
        assertThat(stored).isEqualTo(synced(1L, upper, BASE, SQL));
        assertThat(store.rules("tenant", "ws")).isEqualTo(stored);
        assertThat(store.encodedForSession("tenant", "ws")).isEqualTo(WorkspaceRules.encode(stored.files()));

        // A lost reply's retry finds its own write; any other stale write conflicts.
        assertThat(store.sync("tenant", "ws", null, List.of(BASE, upper, SQL))).isEqualTo(stored);
        refused(() -> store.sync("tenant", "ws", null, List.of(BASE)), 409, "rules_revision_conflict");
        refused(() -> store.sync("tenant", "ws", 2L, List.of(BASE)), 409, "rules_revision_conflict");
        refused(() -> store.sync("tenant", "ws", 0L, List.of(BASE)), 400, "invalid_request");
        assertThat(store.rules("tenant", "ws")).isEqualTo(stored);

        assertThat(store.sync("tenant", "ws", 1L, List.of())).isEqualTo(synced(2L));
        assertThat(store.encodedForSession("tenant", "ws")).isEmpty();
        refused(() -> store.sync("tenant", "ws", null, List.of()), 409, "rules_revision_conflict");
    }

    @Test
    void onlyARootWorkspaceOfTheTenantHasRules() {
        for (String workspace : List.of("child", "missing")) {
            refused(() -> store.rules("tenant", workspace), 404, "workspace_not_found");
            refused(() -> store.sync("tenant", workspace, null, List.of(BASE)), 404, "workspace_not_found");
        }
        refused(() -> store.rules("other-tenant", "ws"), 404, "workspace_not_found");
    }

    @Test
    void rulesAndInstructionsAreSeparateRecords() {
        var instructions = new ManagedInstructionStore(jdbc, new JdbcManagedWorkspaceRegistry(jdbc), files);
        store.sync("tenant", "ws", null, List.of(BASE));
        instructions.setWorkspace("tenant", "operator", "ws", null, "text");
        assertThat(store.rules("tenant", "ws")).isEqualTo(synced(1L, BASE));
        store.sync("tenant", "ws", 1L, List.of(SQL));
        assertThat(instructions.workspace("tenant", "operator", "ws").text()).isEqualTo("text");
        assertThat(instructions.workspace("tenant", "operator", "ws").revision()).isEqualTo(1L);
    }

    @Test
    void refusesInvalidFilesAndEveryLimitWithoutChangingTheRecord() {
        List<List<RuleFile>> invalid = new ArrayList<>();
        invalid.add(null);
        for (String name : List.of("base.md", "QWEN.md", "rules/a.md", "/.qwen/rules/a.md", "./.qwen/rules/a.md",
                ".qwen/rules/../a.md", ".qwen/rules//a.md", ".qwen/rules/a.txt", ".qwen/rules", ".qwen\\rules\\a.md",
                ".qwen/rules/a\n.md", "sub/.qwen/rules/a.md")) {
            invalid.add(List.of(new RuleFile(name, "x")));
        }
        invalid.add(List.of(new RuleFile(null, "x")));
        invalid.add(List.of(new RuleFile(BASE.name(), null)));
        invalid.add(List.of(new RuleFile(BASE.name(), "a\0b")));
        invalid.add(List.of(new RuleFile(BASE.name(), "\ud800")));
        invalid.add(List.of(BASE, BASE));
        for (var files : invalid) {
            refused(() -> store.sync("tenant", "ws", null, files), 400, "invalid_request");
        }

        // A name of 255 bytes and a file of 64 KiB, both in three-byte characters, are the largest allowed.
        String name = ".qwen/rules/" + "规".repeat(80);
        String text = "规".repeat(WorkspaceRules.MAX_FILE_BYTES / 3) + "x";
        accepted(List.of(new RuleFile(name + ".md", text)));
        tooLarge(List.of(new RuleFile(name + "x.md", "x")));
        tooLarge(List.of(new RuleFile(BASE.name(), text + "x")));

        accepted(files(WorkspaceRules.MAX_FILES, "x"));
        tooLarge(files(WorkspaceRules.MAX_FILES + 1, "x"));

        accepted(files(8, "x".repeat(WorkspaceRules.MAX_FILE_BYTES)));
        var overTotal = new ArrayList<>(files(8, "x".repeat(WorkspaceRules.MAX_FILE_BYTES)));
        overTotal.add(new RuleFile(".qwen/rules/z.md", "x"));
        tooLarge(overTotal);

        // Characters that JSON escapes grow in the record, which has its own limit.
        tooLarge(files(4, "\u0001".repeat(WorkspaceRules.MAX_FILE_BYTES)));
        assertThat(store.rules("tenant", "ws").revision()).isNull();
    }

    @Test
    void theFirstSessionImportsTheRulesOnce() {
        // A failed read and storage that cannot be read store nothing, so a later Session tries again and the first
        // host sync needs no revision.
        when(files.ruleFiles("tenant", "ws")).thenThrow(new IllegalStateException("worker failed")).thenReturn(null);
        assertThat(store.encodedForSession("tenant", "ws")).isEmpty();
        assertThat(store.encodedForSession("tenant", "ws")).isEmpty();
        assertThat(store.rules("tenant", "ws").revision()).isNull();

        reset(files);
        var skipped = List.of(new SkippedRule(".qwen/rules/huge.md", "file_too_large"));
        when(files.ruleFiles("tenant", "ws")).thenReturn(new RuleSet(List.of(BASE, SQL), skipped, true));
        // A Session gets the files only.
        assertThat(store.encodedForSession("tenant", "ws")).isEqualTo(WorkspaceRules.encode(List.of(BASE, SQL)));
        assertThat(store.encodedForSession("tenant", "ws")).isEqualTo(WorkspaceRules.encode(List.of(BASE, SQL)));
        verify(files, times(1)).ruleFiles("tenant", "ws");
        assertThat(store.rules("tenant", "reader", "ws")).isEqualTo(new Rules(1L, List.of(BASE, SQL), skipped, true));
        assertThat(store.sync("tenant", "ws", 1L, List.of(BASE))).isEqualTo(synced(2L, BASE));
    }

    @Test
    void anImportWithoutFilesIsStoredToo() {
        when(files.ruleFiles("tenant", "ws")).thenReturn(new RuleSet(List.of(), List.of(), false));
        assertThat(store.encodedForSession("tenant", "ws")).isEmpty();
        assertThat(store.encodedForSession("tenant", "ws")).isEmpty();
        verify(files, times(1)).ruleFiles("tenant", "ws");
        assertThat(store.rules("tenant", "ws")).isEqualTo(synced(1L));
    }

    @Test
    void concurrentFirstSessionsStoreOneImport() throws Exception {
        int sessions = 4;
        var reading = new CountDownLatch(sessions);
        var read = new AtomicInteger();
        when(files.ruleFiles("tenant", "ws")).thenAnswer(call -> {
            reading.countDown();
            assertThat(reading.await(10, TimeUnit.SECONDS)).isTrue();
            // The Workspace can change between two reads.
            return new RuleSet(List.of(new RuleFile(BASE.name(), "read " + read.incrementAndGet())), List.of(), false);
        });
        var pool = Executors.newFixedThreadPool(sessions);
        Set<String> answers = new HashSet<>();
        try {
            List<Callable<String>> create = Collections.nCopies(sessions,
                    () -> store.encodedForSession("tenant", "ws"));
            for (var answer : pool.invokeAll(create)) {
                answers.add(answer.get());
            }
        } finally {
            pool.shutdownNow();
        }
        var stored = store.rules("tenant", "ws");
        assertThat(stored.revision()).isEqualTo(1L);
        assertThat(answers).containsExactly(WorkspaceRules.encode(stored.files()));
    }

    @Test
    void anOperatorImportsAgainUnderTheRevision() {
        store.sync("tenant", "ws", null, List.of(SQL));
        when(files.ruleFiles("tenant", "ws")).thenReturn(new RuleSet(List.of(BASE), List.of(), false));
        refused(() -> store.importRules("tenant", "reader", "ws", 1L), 403, "workspace_forbidden");
        for (String workspace : List.of("child", "missing")) {
            refused(() -> store.importRules("tenant", "operator", workspace, null), 404, "workspace_not_found");
            refused(() -> store.rules("tenant", "operator", workspace), 404, "workspace_not_found");
        }
        refused(() -> store.rules("tenant", "stranger", "ws"), 404, "workspace_not_found");
        refused(() -> store.rules("tenant", null, "ws"), 401, "actor_required");
        verifyNoInteractions(files);

        refused(() -> store.importRules("tenant", "operator", "ws", null), 409, "rules_revision_conflict");
        assertThat(store.importRules("tenant", "operator", "ws", 1L)).isEqualTo(synced(2L, BASE));
        assertThat(store.rules("tenant", "reader", "ws")).isEqualTo(synced(2L, BASE));

        // A worker that is too old for rules must not remove them.
        when(files.ruleFiles("tenant", "ws")).thenReturn(null);
        refused(() -> store.importRules("tenant", "operator", "ws", 2L), 409, "workspace_files_unsupported");
        assertThat(store.rules("tenant", "ws")).isEqualTo(synced(2L, BASE));
    }

    @Test
    void anImportKeepsTheFilesWithinTheLimitsAndNamesTheOthers() {
        String longest = ".qwen/rules/" + "规".repeat(80) + ".md";
        String text = "规".repeat(WorkspaceRules.MAX_FILE_BYTES / 3) + "x";
        // A page can name a file again that an earlier page already had: the first one counts.
        assertThat(select(new ReadRule(SQL.name(), SQL.text(), null), new ReadRule(BASE.name(), BASE.text(), null),
                new ReadRule(BASE.name(), "again", null), new ReadRule(SQL.name(), null, "unreadable"),
                new ReadRule("QWEN.md", "other", null), new ReadRule(".qwen/rules/../a.md", "other", null),
                new ReadRule(longest, text, null),
                new ReadRule(".qwen/rules/" + "规".repeat(80) + "x.md", "x", null),
                new ReadRule(".qwen/rules/b.md", text + "x", null), new ReadRule(".qwen/rules/c.md", "a\0b", null),
                new ReadRule(".qwen/rules/d.md", "\ud800", null), new ReadRule(".qwen/rules/e.md", null, null),
                new ReadRule(".qwen/rules/f.md", null, "unreadable")))
                .isEqualTo(new RuleSet(List.of(BASE, SQL, new RuleFile(longest, text)), List.of(
                        new SkippedRule(".qwen/rules/b.md", "file_too_large"),
                        new SkippedRule(".qwen/rules/c.md", "invalid_text"),
                        new SkippedRule(".qwen/rules/d.md", "invalid_text"),
                        new SkippedRule(".qwen/rules/e.md", "invalid_text"),
                        new SkippedRule(".qwen/rules/f.md", "unreadable"),
                        new SkippedRule(".qwen/rules/" + "规".repeat(80) + "x.md", "name_too_long")), false));

        // After the first file over a limit of the whole set, the smaller ones are left out too.
        String full = "x".repeat(WorkspaceRules.MAX_FILE_BYTES);
        assertSelected(files(WorkspaceRules.MAX_FILES + 2, "x"), WorkspaceRules.MAX_FILES);
        var overTotal = new ArrayList<>(files(7, full));
        overTotal.addAll(List.of(new RuleFile(".qwen/rules/a.md", full.substring(1)),
                new RuleFile(".qwen/rules/b.md", "xx"), new RuleFile(".qwen/rules/c.md", "x")));
        assertSelected(overTotal, 8);
        assertSelected(files(4, "\u0001".repeat(WorkspaceRules.MAX_FILE_BYTES)), 2);
    }

    private static void assertSelected(List<RuleFile> read, int kept) {
        List<RuleFile> sorted = read.stream().sorted(Comparator.comparing(RuleFile::name)).toList();
        RuleSet selected = select(sorted.stream().map(file -> new ReadRule(file.name(), file.text(), null))
                .toArray(ReadRule[]::new));
        assertThat(selected.files()).isEqualTo(sorted.subList(0, kept));
        assertThat(selected.skipped()).isEqualTo(sorted.subList(kept, sorted.size()).stream()
                .map(file -> new SkippedRule(file.name(), "limit_reached")).toList());
        // What an import keeps is what a host may send.
        assertThat(WorkspaceRules.normalize(selected.files())).isEqualTo(selected.files());
    }

    private static RuleSet select(ReadRule... read) {
        return WorkspaceRules.select(List.of(read), false);
    }

    private static Rules synced(long revision, RuleFile... files) {
        return new Rules(revision, List.of(files), List.of(), false);
    }

    @Test
    void thePublicRoutesNeedAnActorAndAnExplicitImport() throws Exception {
        MockMvc mvc = MockMvcBuilders.standaloneSetup(new WorkspaceRulesController(store))
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(new ObjectMapper())).build();
        String path = "/v1/agents/workspaces/ws/rules";
        when(files.ruleFiles("tenant", "ws")).thenReturn(new RuleSet(List.of(BASE),
                List.of(new SkippedRule(".qwen/rules/huge.md", "file_too_large")), true));

        mvc.perform(get(path).header("X-Qwen-Tenant-Id", "tenant")).andExpect(status().isUnauthorized());
        for (String body : List.of("{}", "null", "{\"importFromWorkspace\":false}", "{\"expectedRevision\":1}",
                "{\"importFromWorkspace\":true,\"ruleFiles\":[]}")) {
            mvc.perform(actor(post(path), "operator").content(body)).andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        mvc.perform(actor(post(path), "reader").content("{\"importFromWorkspace\":true}"))
                .andExpect(status().isForbidden());
        mvc.perform(actor(get(path), "reader")).andExpect(status().isOk())
                .andExpect(jsonPath("$.revision").isEmpty()).andExpect(jsonPath("$.files").isEmpty());
        mvc.perform(actor(post(path), "operator").content("{\"importFromWorkspace\":true}"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(content().json("{\"revision\":1,\"truncated\":true,"
                        + "\"files\":[{\"name\":\".qwen/rules/base.md\",\"text\":\" BASE \\n\"}],"
                        + "\"skipped\":[{\"name\":\".qwen/rules/huge.md\",\"reason\":\"file_too_large\"}]}", true));
    }

    private static MockHttpServletRequestBuilder actor(MockHttpServletRequestBuilder request, String actor) {
        return request.contentType("application/json").header("X-Qwen-Tenant-Id", "tenant")
                .principal(new AuthenticatedTenantActor() {
                    @Override
                    public String tenantId() {
                        return "tenant";
                    }

                    @Override
                    public String actorId() {
                        return actor;
                    }

                    @Override
                    public String getName() {
                        return actor;
                    }
                });
    }

    @Test
    void theRoutesNeedTheOperatorCredentialAndAStrictBody() throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("operator-secret");
        var server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        MockMvc mvc = MockMvcBuilders
                .standaloneSetup(new WorkspaceRulesOperatorController(store, properties, server))
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(new ObjectMapper())).build();
        String path = "/internal/managed-workspaces/v1/workspaces/ws/rules";

        mvc.perform(get(path).header("X-Qwen-Tenant-Id", "tenant")).andExpect(status().isForbidden());
        mvc.perform(post(path).contentType("application/json").header("X-Qwen-Tenant-Id", "tenant")
                .content("{\"ruleFiles\":[]}")).andExpect(status().isForbidden());
        mvc.perform(operator(get(path))).andExpect(status().isOk())
                .andExpect(jsonPath("$.revision").isEmpty()).andExpect(jsonPath("$.files").isEmpty());
        mvc.perform(operator(post(path)).content("{\"ruleFiles\":[{\"name\":\".qwen/rules/base.md\",\"text\":\"b\"}]}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.revision").value(1))
                .andExpect(jsonPath("$.files[0].name").value(".qwen/rules/base.md"))
                .andExpect(jsonPath("$.files[0].text").value("b"));
        for (String body : List.of("{\"expectedRevision\":1}", "{\"expectedRevision\":1,\"ruleFiles\":[],\"extra\":1}",
                "{\"expectedRevision\":1.5,\"ruleFiles\":[]}", "null", "{")) {
            mvc.perform(operator(post(path)).content(body)).andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        // A client may escape characters that the record keeps as they are, so a body can be larger than the record.
        String escaped = "\\u0061".repeat(WorkspaceRules.MAX_FILE_BYTES);
        mvc.perform(operator(post(path)).content("{\"expectedRevision\":1,\"ruleFiles\":["
                + IntStream.range(0, 3).mapToObj(index -> "{\"name\":\".qwen/rules/" + index + ".md\",\"text\":\""
                        + escaped + "\"}").collect(Collectors.joining(",")) + "]}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.files.length()").value(3));
        mvc.perform(operator(post(path)).content(" ".repeat(1280 * 1024 + 1))).andExpect(status().isPayloadTooLarge())
                .andExpect(jsonPath("$.error.code").value("rules_too_large"));
        assertThat(store.rules("tenant", "ws").revision()).isEqualTo(2L);
    }

    private void accepted(List<RuleFile> files) {
        store.sync("tenant", "ws", null, files);
        assertThat(store.rules("tenant", "ws").files()).hasSameSizeAs(files);
        jdbc.update("UPDATE ma_workspace SET rules_revision = NULL, rules_files = NULL WHERE workspace_id = 'ws'");
    }

    private void tooLarge(List<RuleFile> files) {
        refused(() -> store.sync("tenant", "ws", null, files), 413, "rules_too_large");
    }

    private static List<RuleFile> files(int count, String text) {
        return IntStream.range(0, count).mapToObj(index -> new RuleFile(".qwen/rules/" + index + ".md", text)).toList();
    }

    private void workspace(String id, String kind, String parent) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state, workspace_kind, parent_workspace_id)"
                + " VALUES ('tenant', ?, 1, 'storage', ?, 'config', 'policy', 'ACTIVE', ?, ?)", id, id, kind, parent);
    }

    private static MockHttpServletRequestBuilder operator(MockHttpServletRequestBuilder request) {
        return request.contentType("application/json").header("X-Qwen-Tenant-Id", "tenant")
                .header("Authorization", "Bearer operator-secret").with(each -> {
                    each.setLocalAddr("127.0.0.1");
                    each.setRemoteAddr("127.0.0.1");
                    return each;
                });
    }

    private static void refused(Runnable action, int status, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(status);
            assertThat(error.getCode()).isEqualTo(code);
        });
    }
}
