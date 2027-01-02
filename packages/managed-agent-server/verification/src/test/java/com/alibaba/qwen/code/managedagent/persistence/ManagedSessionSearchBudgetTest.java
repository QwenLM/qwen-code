package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchResult;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.PreparedStatementCreator;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.ResultSetExtractor;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.core.SqlProvider;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * The advertised search budget has to bound the database leg too: a client
 * abort does not cancel JDBC execution, and the Java scan deadline alone
 * cannot stop a non-sargable LOCATE scan holding a pool connection.
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-search-budget;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.dispatch.scan-delay=60000ms",
        "qwen.managed-agent.events.poll-interval=60000ms",
        "qwen.managed-agent.events.materialize-interval=60000ms",
        "qwen.managed-agent.artifacts.projection-interval=86400000"
})
class ManagedSessionSearchBudgetTest {
    private static final String QUERY = "budget-needle";

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    @Qualifier("managedAgentObjectMapper")
    private ObjectMapper objectMapper;

    @Test
    void boundsBothSearchStatementsByTheRemainingBudget() throws Exception {
        String tenant = UUID.randomUUID().toString();
        seedMessage(tenant);
        List<Integer> searchTimeouts = new ArrayList<>();
        JdbcTemplate observing = observingOn("LOCATE(LOWER(?), LOWER(", searchTimeouts);

        // The private-workspace scan starts with 4s of the 5s budget left, the title
        // statement with 3s, the title-history statement with 2s, and the content
        // statement with 1s, so each is bounded by what remains, not by a flat 5s.
        SessionSearchResult result = search(observing,
                scriptedClock(0L, 1_000L, 2_000L, 3_000L, 4_000L))
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);

        assertThat(result.hits()).hasSize(1);
        assertThat(searchTimeouts).containsExactly(3, 2, 1);
    }

    @Test
    void scansPrivateWorkspaceRegistrationsOncePerSearchWithinTheBudget() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String titleMatch = seedSession(tenant, "Title carries " + QUERY, "Unrelated body.");
        String contentMatch = seedSession(tenant, "Content only", "Body carries " + QUERY + ".");
        List<Integer> scanTimeouts = new ArrayList<>();
        // A fresh connection keeps H2's per-connection statement cache empty, so the
        // observed timeout is this call's, not a value left by an earlier one.
        JdbcTemplate observing = new ManagedSchemaJdbcTemplate(Objects.requireNonNull(freshSource())) {
            @Override
            public void query(String sql, PreparedStatementSetter setter, RowCallbackHandler rch) {
                if (sql != null && sql.contains("FROM ma_storage")) {
                    super.query(sql, statement -> {
                        setter.setValues(statement);
                        scanTimeouts.add(statement.getQueryTimeout());
                    }, rch);
                    return;
                }
                super.query(sql, setter, rch);
            }
        };

        SessionSearchResult result = search(observing, fixedClock())
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);

        assertThat(result.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactlyInAnyOrder(titleMatch, contentMatch);
        // One tenant-wide ma_storage scan per request (not one per statement) and it
        // carries the search deadline's statement timeout like the other statements.
        assertThat(scanTimeouts).containsExactly(5);
    }

    @Test
    void reportsTruncatedWhenTheScanDeadlineIsExhausted() throws Exception {
        String tenant = UUID.randomUUID().toString();
        seedMessage(tenant);

        SessionSearchResult withinBudget = search(jdbc, fixedClock()).searchSessions(
                tenant, "alice", QUERY, "all", null, 20);
        assertThat(withinBudget.hits()).hasSize(1);
        assertThat(withinBudget.truncated()).isFalse();

        SessionSearchResult exhausted = search(jdbc, scriptedClock(0L, 5_000L))
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);

        assertThat(exhausted.hits()).isEmpty();
        assertThat(exhausted.truncated()).isTrue();
    }

    @Test
    void mapsATimeoutOnEachSearchStatementToTruncated() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String titleMatch = seedSession(tenant, "Title carries " + QUERY, "Unrelated body.");
        String contentMatch = seedSession(tenant, "Content only", "Body carries " + QUERY + ".");

        // Control arm: with no timeout both hits come back, nothing is flagged,
        // and the hydration lookup carries the budget like the search statements.
        // A fresh connection keeps H2's per-connection statement cache empty, so
        // the observed timeout is this call's, not a value left by an earlier one.
        List<Integer> hydrationTimeouts = new ArrayList<>();
        SessionSearchResult baseline = search(
                observingOn("AND ma_session.session_id IN (", hydrationTimeouts, freshSource()),
                fixedClock())
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);
        assertThat(baseline.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactlyInAnyOrder(titleMatch, contentMatch);
        assertThat(baseline.truncated()).isFalse();
        assertThat(hydrationTimeouts).containsExactly(5);

        // A private-registration timeout fails closed: no unfiltered search and an empty page.
        SessionSearchResult registrationTimedOut = search(
                failingOn("FROM ma_storage"), fixedClock())
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);
        assertThat(registrationTimedOut.hits()).isEmpty();
        assertThat(registrationTimedOut.truncated()).isTrue();

        // A title timeout leaves nothing to return, but the result stays honest.
        SessionSearchResult titleTimedOut = search(
                failingOn("LOWER(COALESCE(ma_session.title"), fixedClock())
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);
        assertThat(titleTimedOut.hits()).isEmpty();
        assertThat(titleTimedOut.truncated()).isTrue();

        // A title-history timeout keeps the title hits and flags the page.
        SessionSearchResult historyTimedOut = search(
                failingOn("FROM ma_session_title_history h"), fixedClock())
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);
        assertThat(historyTimedOut.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactly(titleMatch);
        assertThat(historyTimedOut.truncated()).isTrue();

        // A content timeout keeps the title hits and flags the page.
        SessionSearchResult contentTimedOut = search(
                failingOn("FROM ma_message m"), fixedClock())
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);
        assertThat(contentTimedOut.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactly(titleMatch);
        assertThat(contentTimedOut.truncated()).isTrue();

        // A hydration timeout cannot deliver the content hits either.
        SessionSearchResult hydrationTimedOut = search(
                failingOn("AND ma_session.session_id IN ("), fixedClock())
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);
        assertThat(hydrationTimedOut.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactly(titleMatch);
        assertThat(hydrationTimedOut.truncated()).isTrue();
    }

    @Test
    void stopsTitleHistoryLookupsOnceTheDeadlineIsExhausted() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String sessionId = seedSession(tenant, "Current title", "Unrelated body.");
        jdbc.update("INSERT INTO ma_session_title_history"
                        + " (tenant_id, session_id, ordinal, title, title_source, recorded_at)"
                        + " VALUES (?, ?, 1, ?, 'manual', 10)",
                tenant, sessionId, "Old title carries " + QUERY);
        AtomicInteger formerTitleQueries = new AtomicInteger();
        JdbcTemplate observing = new ManagedSchemaJdbcTemplate(
                Objects.requireNonNull(jdbc.getDataSource())) {
            @Override
            public <T> T query(PreparedStatementCreator creator, PreparedStatementSetter setter,
                    ResultSetExtractor<T> extractor) {
                String sql = creator instanceof SqlProvider provider ? provider.getSql() : "";
                if (sql != null && sql.contains("SELECT title FROM ma_session_title_history WHERE")) {
                    formerTitleQueries.incrementAndGet();
                }
                return super.query(creator, setter, extractor);
            }
        };

        SessionSearchResult result = search(observing,
                scriptedClock(0L, 1_000L, 2_000L, 3_000L, 5_000L))
                .searchSessions(tenant, "alice", QUERY, "all", null, 20);

        assertThat(formerTitleQueries).hasValue(0);
        assertThat(result.truncated()).isTrue();
    }

    @Test
    void rechecksReadAccessAndArchiveStateWhenHydratingContentHits() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String workspaceId = "ws-revoke-" + UUID.randomUUID();
        seedWorkspace(tenant, workspaceId);
        grantWorkspace(tenant, workspaceId, "alice", "READER");
        String sessionId = seedWorkspaceSession(
                tenant, workspaceId, "Original title", "Body carries " + QUERY + ".", 2_000L);

        // Positive control: with the grant intact, the hit hydrates with its current title.
        SessionSearchResult allowed = search(jdbc, fixedClock())
                .searchSessions(tenant, "alice", QUERY, "unarchived", workspaceId, 20);
        assertThat(allowed.hits()).hasSize(1);
        assertThat(allowed.hits().get(0).session().sessionId()).isEqualTo(sessionId);
        assertThat(allowed.hits().get(0).session().title()).isEqualTo("Original title");

        // Revoke Alice's READER grant and rewrite the title between candidate scan and hydration.
        AtomicBoolean intercepted = new AtomicBoolean();
        JdbcTemplate revokingBeforeHydration = runningBefore("AND ma_session.session_id IN (", () -> {
            intercepted.set(true);
            jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?"
                            + " AND actor_id = ?",
                    tenant, workspaceId, "alice".getBytes(StandardCharsets.UTF_8));
            jdbc.update("UPDATE ma_session SET title = 'Secret updated title'"
                            + " WHERE tenant_id = ? AND session_id = ?",
                    tenant, sessionId);
        });
        SessionSearchResult afterRevoke = search(revokingBeforeHydration, fixedClock())
                .searchSessions(tenant, "alice", QUERY, "unarchived", workspaceId, 20);
        assertThat(intercepted.get()).isTrue();
        assertThat(afterRevoke.hits()).isEmpty();

        // Also recheck archive state if the session is archived between candidate scan and hydration.
        grantWorkspace(tenant, workspaceId, "alice", "READER");
        AtomicBoolean archivedBeforeHydration = new AtomicBoolean();
        JdbcTemplate archivingBeforeHydration = runningBefore("AND ma_session.session_id IN (", () -> {
            archivedBeforeHydration.set(true);
            jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?",
                    tenant, sessionId);
        });
        SessionSearchResult afterArchive = search(archivingBeforeHydration, fixedClock())
                .searchSessions(tenant, "alice", QUERY, "unarchived", workspaceId, 20);
        assertThat(archivedBeforeHydration.get()).isTrue();
        assertThat(afterArchive.hits()).isEmpty();
        assertThat(search(jdbc, fixedClock())
                .searchSessions(tenant, "alice", QUERY, "archived", workspaceId, 20).hits())
                .extracting(hit -> hit.session().sessionId())
                .containsExactly(sessionId);
    }

    @Test
    void skipsExternalBodyReadsWhenInlineCandidatesFillTheLimit() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String firstInline = seedSession(tenant, "Inline newest", "First " + QUERY + ".", 20_000L);
        seedSession(tenant, "Inline second", "Second " + QUERY + ".", 19_000L);

        // 32 unrelated external bodies of ~256 KiB each (over 8 MiB total) behind the inline hits.
        String padding = "x".repeat(256 * 1024);
        String externalNeedle = "only-in-external-body-marker";
        String externalSession = null;
        for (int i = 0; i < 32; i++) {
            String text = i == 0 ? padding + " " + externalNeedle : padding;
            String id = seedExternalSession(
                    tenant, "External " + i, "res-ext-" + i, text, 10_000L - i);
            if (i == 0) {
                externalSession = id;
            }
        }

        ExternalBodyProbe probe = new ExternalBodyProbe();
        SessionSearchResult inlineFull = search(probe.jdbc(), fixedClock())
                .searchSessions(tenant, "alice", QUERY, "all", null, 1);
        assertThat(inlineFull.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactly(firstInline);
        assertThat(inlineFull.truncated()).isTrue();
        assertThat(probe.resourceQueries.get()).isZero();
        assertThat(probe.blobReadCalls.get()).isZero();
        assertThat(probe.blobBytesRead.get()).isZero();

        // Positive control: searching for a term only present in an external body does read it.
        ExternalBodyProbe controlProbe = new ExternalBodyProbe();
        SessionSearchResult externalHit = search(controlProbe.jdbc(), fixedClock())
                .searchSessions(tenant, "alice", externalNeedle, "all", null, 1);
        assertThat(externalHit.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactly(externalSession);
        assertThat(controlProbe.blobReadCalls.get()).isGreaterThan(0);
        assertThat(controlProbe.blobBytesRead.get()).isGreaterThanOrEqualTo(256 * 1024L);

        // Even when an external candidate sorts ahead of inline hits (e.g. query "[" matches
        // the placeholder parts_json "[]" of a newer external row), inline hits still short-circuit
        // before any ma_resource query runs.
        String bracketTenant = UUID.randomUUID().toString();
        seedExternalSession(bracketTenant, "Newer external", "res-br-1", padding, 30_000L);
        String bracketInline1 = seedSession(bracketTenant, "Bracket inline 1", "array [first]", 20_000L);
        seedSession(bracketTenant, "Bracket inline 2", "array [second]", 10_000L);
        ExternalBodyProbe bracketProbe = new ExternalBodyProbe();
        SessionSearchResult bracketResult = search(bracketProbe.jdbc(), fixedClock())
                .searchSessions(bracketTenant, "alice", "[", "all", null, 1);
        assertThat(bracketResult.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactly(bracketInline1);
        assertThat(bracketResult.truncated()).isTrue();
        assertThat(bracketProbe.resourceQueries.get()).isZero();
        assertThat(bracketProbe.blobReadCalls.get()).isZero();
    }

    @Test
    void fetchesExternalBodiesInByteBoundedBatchesAndHonorsTotalByteBudget() throws Exception {
        String tenant = UUID.randomUUID().toString();
        String padding = "y".repeat(128 * 1024);
        String firstExternal = seedExternalSession(
                tenant, "External hit 1", "res-b-1", padding + " " + QUERY, 6_000L);
        seedExternalSession(tenant, "External hit 2", "res-b-2", padding + " " + QUERY, 5_000L);
        for (int i = 3; i <= 6; i++) {
            seedExternalSession(tenant, "External miss " + i, "res-b-" + i, padding, 6_000L - i * 500L);
        }

        // Batch cap 200 KiB fits one ~128 KiB body per fetch; limit=1 stops after the first two hits.
        ExternalBodyProbe batchProbe = new ExternalBodyProbe();
        SessionSearchResult batched = search(batchProbe.jdbc(), fixedClock(),
                200L * 1024, 10L * 1024 * 1024)
                .searchSessions(tenant, "alice", QUERY, "all", null, 1);
        assertThat(batched.hits()).extracting(hit -> hit.session().sessionId())
                .containsExactly(firstExternal);
        assertThat(batched.truncated()).isTrue();
        assertThat(batchProbe.blobReadCalls.get()).isEqualTo(2);
        assertThat(batchProbe.batchBytes).hasSize(2);
        assertThat(batchProbe.batchBytes).allSatisfy(bytes -> assertThat(bytes).isLessThanOrEqualTo(200L * 1024));

        // Total byte budget 200 KiB caps a miss scan to one ~128 KiB body and flags truncation.
        ExternalBodyProbe totalProbe = new ExternalBodyProbe();
        SessionSearchResult budgetCapped = search(totalProbe.jdbc(), fixedClock(),
                200L * 1024, 200L * 1024)
                .searchSessions(tenant, "alice", "absent-needle-xyz", "all", null, 5);
        assertThat(budgetCapped.hits()).isEmpty();
        assertThat(budgetCapped.truncated()).isTrue();
        assertThat(totalProbe.blobReadCalls.get()).isEqualTo(1);
    }

    /** Records the query timeout the production setter puts on the real statement. */
    private JdbcTemplate observingOn(String sqlFragment, List<Integer> timeouts) {
        return observingOn(sqlFragment, timeouts, jdbc.getDataSource());
    }

    private JdbcTemplate observingOn(String sqlFragment, List<Integer> timeouts,
            DataSource dataSource) {
        return new ManagedSchemaJdbcTemplate(Objects.requireNonNull(dataSource)) {
            @Override
            public <T> T query(PreparedStatementCreator creator, PreparedStatementSetter setter,
                    ResultSetExtractor<T> extractor) {
                String sql = creator instanceof SqlProvider provider ? provider.getSql() : "";
                if (sql == null || !sql.contains(sqlFragment)) {
                    return super.query(creator, setter, extractor);
                }
                return super.query(creator, statement -> {
                    setter.setValues(statement);
                    timeouts.add(statement.getQueryTimeout());
                }, extractor);
            }
        };
    }

    /** A connection of its own, so no prepared statement carries an earlier timeout. */
    private DataSource freshSource() {
        return new DriverManagerDataSource(
                "jdbc:h2:mem:managed-search-budget;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
                "sa", "");
    }

    /** Throws the Spring timeout translation for any statement carrying the fragment. */
    private JdbcTemplate failingOn(String sqlFragment) {
        return new ManagedSchemaJdbcTemplate(Objects.requireNonNull(jdbc.getDataSource())) {
            @Override
            public <T> T query(PreparedStatementCreator creator, PreparedStatementSetter setter,
                    ResultSetExtractor<T> extractor) {
                String sql = creator instanceof SqlProvider provider ? provider.getSql() : "";
                if (sql != null && sql.contains(sqlFragment)) {
                    throw new QueryTimeoutException("statement timeout");
                }
                return super.query(creator, setter, extractor);
            }
        };
    }

    /** Runs a callback immediately before any query carrying the SQL fragment executes. */
    private JdbcTemplate runningBefore(String sqlFragment, Runnable action) {
        return new ManagedSchemaJdbcTemplate(Objects.requireNonNull(jdbc.getDataSource())) {
            @Override
            public <T> T query(PreparedStatementCreator creator, PreparedStatementSetter setter,
                    ResultSetExtractor<T> extractor) {
                String sql = creator instanceof SqlProvider provider ? provider.getSql() : "";
                if (sql != null && sql.contains(sqlFragment)) {
                    action.run();
                }
                return super.query(creator, setter, extractor);
            }
        };
    }

    /** Counts ma_resource queries and actual ResultSet.getBytes BLOB reads per batch. */
    private final class ExternalBodyProbe {
        final AtomicInteger resourceQueries = new AtomicInteger();
        final AtomicInteger blobReadCalls = new AtomicInteger();
        final AtomicLong blobBytesRead = new AtomicLong();
        final List<Long> batchBytes = new ArrayList<>();

        JdbcTemplate jdbc() {
            return new ManagedSchemaJdbcTemplate(Objects.requireNonNull(jdbc.getDataSource())) {
                @Override
                public <T> T query(PreparedStatementCreator creator, PreparedStatementSetter setter,
                        ResultSetExtractor<T> extractor) {
                    String sql = creator instanceof SqlProvider provider ? provider.getSql() : "";
                    if (sql == null || !sql.contains("FROM ma_resource")) {
                        return super.query(creator, setter, extractor);
                    }
                    resourceQueries.incrementAndGet();
                    if (!sql.contains("inline_bytes")) {
                        return super.query(creator, setter, extractor);
                    }
                    AtomicLong thisBatchBytes = new AtomicLong();
                    ResultSetExtractor<T> wrapped = rs -> {
                        ResultSet proxy = (ResultSet) Proxy.newProxyInstance(
                                ResultSet.class.getClassLoader(),
                                new Class<?>[] {ResultSet.class},
                                (target, method, args) -> {
                                    Object value = method.invoke(rs, args);
                                    if ("getBytes".equals(method.getName()) && value instanceof byte[] bytes) {
                                        blobReadCalls.incrementAndGet();
                                        blobBytesRead.addAndGet(bytes.length);
                                        thisBatchBytes.addAndGet(bytes.length);
                                    }
                                    return value;
                                });
                        return extractor.extractData(proxy);
                    };
                    T result = super.query(creator, setter, wrapped);
                    batchBytes.add(thisBatchBytes.get());
                    return result;
                }
            };
        }
    }

    private AgentSessionContentSearch search(JdbcTemplate template, Clock clock) {
        return new AgentSessionContentSearch(
                new AgentStoreRows(new SdkHarnessRules(), template, objectMapper),
                new LocalWorktreeFiles(), template, objectMapper, clock);
    }

    private AgentSessionContentSearch search(JdbcTemplate template, Clock clock,
            long maxExternalBodyBatchBytes, long maxExternalBodyTotalBytes) {
        return new AgentSessionContentSearch(
                new AgentStoreRows(new SdkHarnessRules(), template, objectMapper),
                new LocalWorktreeFiles(), template, objectMapper, clock,
                maxExternalBodyBatchBytes, maxExternalBodyTotalBytes);
    }

    private static Clock fixedClock() {
        return Clock.fixed(Instant.ofEpochMilli(0), ZoneOffset.UTC);
    }

    /** Repeats the last reading once the script runs out. */
    private static Clock scriptedClock(long... readings) {
        return new Clock() {
            private int index;

            @Override
            public ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return Instant.ofEpochMilli(millis());
            }

            @Override
            public long millis() {
                return readings[Math.min(index++, readings.length - 1)];
            }
        };
    }

    private void seedMessage(String tenant) throws Exception {
        seedSession(tenant, "Budget log", "Body carries " + QUERY + ".");
    }

    private String seedSession(String tenant, String title, String bodyText) throws Exception {
        return seedSession(tenant, title, bodyText, 1L);
    }

    private String seedSession(String tenant, String title, String bodyText, long modifiedAt)
            throws Exception {
        String sessionId = "session-" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title,"
                        + " gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', ?, 1, ?)",
                tenant, sessionId, title, modifiedAt);
        String parts = objectMapper.writeValueAsString(List.of(
                new ItemPartRecord("p1", "input_text", bodyText, 1L, 1L, 1L, 1L, 1L)));
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json)"
                        + " VALUES (?, ?, 'item-1', 'turn-1', 'message', 'user', 'completed',"
                        + " '{}', 1, 1, 1, 1, 1, ?)",
                tenant, sessionId, parts);
        return sessionId;
    }

    private void seedWorkspace(String tenant, String workspaceId) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, ?, ?, 'config', 'policy', 'ACTIVE')",
                tenant, workspaceId, "storage-" + workspaceId, workspaceId);
    }

    private void grantWorkspace(String tenant, String workspaceId, String actorId, String role) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, ?)",
                tenant, workspaceId, actorId.getBytes(StandardCharsets.UTF_8), role);
    }

    private String seedWorkspaceSession(String tenant, String workspaceId, String title,
            String bodyText, long modifiedAt) throws Exception {
        String sessionId = "session-" + UUID.randomUUID();
        String descriptorRef = JdbcManagedWorkspaceRegistry.descriptorRef("config", "policy");
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative,"
                        + " context_config_ref, context_revision, workspace_config_ref,"
                        + " workspace_policy_ref, agent_id, title, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 1, ?, '.', ?, 1, 'config', 'policy',"
                        + " 'qwen-code', ?, 'ACTIVE', 1, ?)",
                tenant, sessionId, workspaceId, "storage-" + workspaceId, descriptorRef,
                title, modifiedAt);
        String parts = objectMapper.writeValueAsString(List.of(
                new ItemPartRecord("p1", "input_text", bodyText, 1L, 1L, 1L, 1L, 1L)));
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json)"
                        + " VALUES (?, ?, 'item-1', 'turn-1', 'message', 'user', 'completed',"
                        + " '{}', 1, 1, 1, 1, 1, ?)",
                tenant, sessionId, parts);
        return sessionId;
    }

    private String seedExternalSession(String tenant, String title, String resourceId,
            String bodyText, long modifiedAt) throws Exception {
        String sessionId = "session-" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title,"
                        + " gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', ?, 1, ?)",
                tenant, sessionId, title, modifiedAt);
        byte[] bodyBytes = objectMapper.writeValueAsBytes(List.of(
                new ItemPartRecord("p1", "output_text", bodyText, 1L, 1L, 1L, 1L, 1L)));
        jdbc.update("INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind,"
                        + " schema_version, byte_length, sha256, storage_kind, inline_bytes,"
                        + " state, gmt_create)"
                        + " VALUES (?, ?, ?, 'managed-message-parts', 1, ?, ?, 'MYSQL_INLINE', ?,"
                        + " 'REFERENCED', 1)",
                tenant, sessionId, resourceId, bodyBytes.length,
                DigestUtils.sha256Hex(bodyBytes), bodyBytes);
        String resourceRef = ManagedIdentityRefs.resourceRef(tenant, sessionId, resourceId);
        jdbc.update("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id,"
                        + " item_type, item_role, item_status, attributes_json,"
                        + " first_sequence, last_sequence, gmt_create, gmt_modified,"
                        + " revision, parts_json, body_resource_ref)"
                        + " VALUES (?, ?, 'item-1', 'turn-1', 'message', 'assistant', 'completed',"
                        + " '{}', 1, 1, 1, 1, 1, '[]', ?)",
                tenant, sessionId, resourceRef);
        return sessionId;
    }
}
