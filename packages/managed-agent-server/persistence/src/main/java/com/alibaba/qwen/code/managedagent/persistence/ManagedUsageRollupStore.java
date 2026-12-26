package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.repository.ManagedUsageRollupRepository;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;

/**
 * JDBC store for {@code ma_usage_rollup_hourly} with H2 and MySQL compatible
 * incremental upserts and bounded workspace-scoped range queries.
 */
@Repository
public class ManagedUsageRollupStore implements ManagedUsageRollupRepository {
    private static final int WORKSPACE_IN_CHUNK_SIZE = 200;
    private static final int MODEL_KEY_LENGTH = 64;
    private static final int MAX_DISPLAY_NAME_LENGTH = 256;

    private static final String INSERT_COLUMNS =
            "tenant_id, bucket_hour_ms, workspace_id, owner_actor_key, source_kind, model_key,"
                    + " model_display_name,"
                    + " requests_total, requests_success, requests_error,"
                    + " prompt_tokens, output_tokens, cached_tokens,"
                    + " cache_known_prompt_tokens, cache_known_requests,"
                    + " total_ttft_ms, ttft_count, total_generation_ms, generation_count,"
                    + " throughput_output_tokens, throughput_ttft_ms, throughput_generation_ms,"
                    + " backoff_retries, failures_429, failures_5xx, failures_timeout, failures_other,"
                    + " runtime_provision_ms_sum, runtime_provision_count,"
                    + " claim_wait_ms_sum, claim_wait_count, gmt_create, gmt_modified";

    private static final String INSERT_PLACEHOLDERS =
            "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?";

    private static final String UPDATE_SET_CLAUSE =
            "model_display_name = CASE WHEN CHAR_LENGTH(?) > 0 THEN ? ELSE model_display_name END,"
                    + " requests_total = requests_total + ?,"
                    + " requests_success = requests_success + ?,"
                    + " requests_error = requests_error + ?,"
                    + " prompt_tokens = prompt_tokens + ?,"
                    + " output_tokens = output_tokens + ?,"
                    + " cached_tokens = cached_tokens + ?,"
                    + " cache_known_prompt_tokens = cache_known_prompt_tokens + ?,"
                    + " cache_known_requests = cache_known_requests + ?,"
                    + " total_ttft_ms = total_ttft_ms + ?,"
                    + " ttft_count = ttft_count + ?,"
                    + " total_generation_ms = total_generation_ms + ?,"
                    + " generation_count = generation_count + ?,"
                    + " throughput_output_tokens = throughput_output_tokens + ?,"
                    + " throughput_ttft_ms = throughput_ttft_ms + ?,"
                    + " throughput_generation_ms = throughput_generation_ms + ?,"
                    + " backoff_retries = backoff_retries + ?,"
                    + " failures_429 = failures_429 + ?,"
                    + " failures_5xx = failures_5xx + ?,"
                    + " failures_timeout = failures_timeout + ?,"
                    + " failures_other = failures_other + ?,"
                    + " runtime_provision_ms_sum = runtime_provision_ms_sum + ?,"
                    + " runtime_provision_count = runtime_provision_count + ?,"
                    + " claim_wait_ms_sum = claim_wait_ms_sum + ?,"
                    + " claim_wait_count = claim_wait_count + ?,"
                    + " gmt_modified = CASE WHEN gmt_modified < ? THEN ? ELSE gmt_modified END";

    private static final String INSERT_SQL =
            "INSERT INTO ma_usage_rollup_hourly (" + INSERT_COLUMNS + ") VALUES (" + INSERT_PLACEHOLDERS + ")";

    private static final String MYSQL_UPSERT_SQL =
            INSERT_SQL + " ON DUPLICATE KEY UPDATE " + UPDATE_SET_CLAUSE;

    private static final String H2_UPDATE_SQL =
            "UPDATE ma_usage_rollup_hourly SET " + UPDATE_SET_CLAUSE
                    + " WHERE tenant_id = ? AND bucket_hour_ms = ? AND workspace_id = ?"
                    + " AND owner_actor_key = ? AND source_kind = ? AND model_key = ?";

    private static final String SELECT_COLUMNS =
            "bucket_hour_ms, workspace_id, source_kind, model_key, model_display_name,"
                    + " requests_total, requests_success, requests_error,"
                    + " prompt_tokens, output_tokens, cached_tokens,"
                    + " cache_known_prompt_tokens, cache_known_requests,"
                    + " total_ttft_ms, ttft_count, total_generation_ms, generation_count,"
                    + " throughput_output_tokens, throughput_ttft_ms, throughput_generation_ms,"
                    + " backoff_retries, failures_429, failures_5xx, failures_timeout, failures_other,"
                    + " runtime_provision_ms_sum, runtime_provision_count,"
                    + " claim_wait_ms_sum, claim_wait_count";

    private final JdbcTemplate jdbc;
    private volatile Boolean h2Database;

    public ManagedUsageRollupStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = Objects.requireNonNull(jdbc, "jdbc");
    }

    @Override
    public void upsertIncrement(RollupDelta delta) {
        validateDelta(delta);
        if (isH2()) {
            upsertH2(delta);
        } else {
            upsertMySql(delta);
        }
    }

    @Override
    public List<RollupRow> queryRange(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long fromBucketHourMs,
            long toBucketHourMsExclusive,
            String sourceKindFilter,
            String modelKeyFilter) {
        requireNonBlank(tenantId, "tenantId");
        requireNonBlank(actorId, "actorId");
        if (fromBucketHourMs < 0 || toBucketHourMsExclusive <= fromBucketHourMs) {
            return List.of();
        }
        List<String> workspaces = normalizeWorkspaces(workspaceIds);
        if (workspaces.isEmpty()) {
            return List.of();
        }
        List<RollupRow> rows = new ArrayList<>();
        for (int start = 0; start < workspaces.size(); start += WORKSPACE_IN_CHUNK_SIZE) {
            List<String> chunk = workspaces.subList(
                    start, Math.min(workspaces.size(), start + WORKSPACE_IN_CHUNK_SIZE));
            rows.addAll(queryRangeChunk(
                    tenantId, actorId, chunk, fromBucketHourMs, toBucketHourMsExclusive,
                    sourceKindFilter, modelKeyFilter));
        }
        if (workspaces.size() > WORKSPACE_IN_CHUNK_SIZE) {
            rows.sort(Comparator.comparingLong(RollupRow::bucketHourMs)
                    .thenComparing(RollupRow::workspaceId)
                    .thenComparing(RollupRow::sourceKind)
                    .thenComparing(RollupRow::modelKey));
        }
        return rows;
    }

    @Override
    public List<PhaseTimingSample> queryTurnPhaseSamples(
            String tenantId,
            String actorId,
            Collection<String> workspaceIds,
            long fromMs,
            long toMs,
            String sourceKindFilter) {
        requireNonBlank(tenantId, "tenantId");
        requireNonBlank(actorId, "actorId");
        if (fromMs < 0 || toMs <= fromMs) {
            return List.of();
        }
        if (sourceKindFilter != null && !sourceKindFilter.isBlank()
                && !"main".equals(sourceKindFilter) && !"sub_session".equals(sourceKindFilter)) {
            return List.of();
        }
        List<String> workspaces = normalizeWorkspaces(workspaceIds);
        if (workspaces.isEmpty()) {
            return List.of();
        }
        List<PhaseTimingSample> samples = new ArrayList<>();
        for (int start = 0; start < workspaces.size(); start += WORKSPACE_IN_CHUNK_SIZE) {
            List<String> chunk = workspaces.subList(
                    start, Math.min(workspaces.size(), start + WORKSPACE_IN_CHUNK_SIZE));
            String marks = String.join(", ", Collections.nCopies(chunk.size(), "?"));
            StringBuilder sql = new StringBuilder(256)
                    .append("SELECT t.gmt_create, t.phase_timings_json FROM ma_turn t")
                    .append(" JOIN ma_session s ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id")
                    .append(" WHERE t.tenant_id = ? AND t.phase_timings_json IS NOT NULL")
                    .append(" AND t.gmt_create >= ? AND t.gmt_create < ?")
                    .append(" AND s.workspace_id IN (").append(marks).append(")")
                    .append(" AND (s.owner_only = 0 OR s.owner_actor_key = ?)");
            List<Object> args = new ArrayList<>(chunk.size() + 4);
            args.add(tenantId);
            args.add(fromMs);
            args.add(toMs);
            args.addAll(chunk);
            args.add(actorId);
            if ("main".equals(sourceKindFilter)) {
                sql.append(" AND s.parent_session_id IS NULL");
            } else if ("sub_session".equals(sourceKindFilter)) {
                sql.append(" AND s.parent_session_id IS NOT NULL");
            }
            sql.append(" ORDER BY t.gmt_create ASC");
            jdbc.query(sql.toString(), rs -> {
                String raw = rs.getString("phase_timings_json");
                TurnPhaseTimings parsed = raw == null ? null : TurnPhaseTimings.parseOrNull(raw);
                if (parsed == null) {
                    return;
                }
                Long provision = parsed.environmentProvisionMs();
                Long claimWait = parsed.claimWaitMs();
                if (provision != null || claimWait != null) {
                    samples.add(new PhaseTimingSample(
                            rs.getLong("gmt_create"), provision, claimWait));
                }
            }, args.toArray());
        }
        samples.sort(Comparator.comparingLong(PhaseTimingSample::occurredAtMs));
        return samples;
    }

    @Override
    public AsyncWorkloadSnapshot countAsyncWorkloads(
            String tenantId, String actorId, Collection<String> workspaceIds) {
        requireNonBlank(tenantId, "tenantId");
        requireNonBlank(actorId, "actorId");
        List<String> workspaces = normalizeWorkspaces(workspaceIds);
        if (workspaces.isEmpty()) {
            return AsyncWorkloadSnapshot.EMPTY;
        }
        long sideQueries = 0L;
        long worktrees = 0L;
        long outputCaptures = 0L;
        for (int start = 0; start < workspaces.size(); start += WORKSPACE_IN_CHUNK_SIZE) {
            List<String> chunk = workspaces.subList(
                    start, Math.min(workspaces.size(), start + WORKSPACE_IN_CHUNK_SIZE));
            sideQueries += countSideQueriesChunk(tenantId, actorId, chunk);
            worktrees += countWorktreesChunk(tenantId, actorId, chunk);
            outputCaptures += countOutputCapturesChunk(tenantId, actorId, chunk);
        }
        return new AsyncWorkloadSnapshot(sideQueries, worktrees, outputCaptures);
    }

    private void upsertMySql(RollupDelta delta) {
        Object[] insertArgs = insertArguments(delta);
        Object[] updateArgs = updateSetArguments(delta);
        Object[] allArgs = new Object[insertArgs.length + updateArgs.length];
        System.arraycopy(insertArgs, 0, allArgs, 0, insertArgs.length);
        System.arraycopy(updateArgs, 0, allArgs, insertArgs.length, updateArgs.length);
        jdbc.update(MYSQL_UPSERT_SQL, allArgs);
    }

    private void upsertH2(RollupDelta delta) {
        if (updateExistingH2(delta) > 0) {
            return;
        }
        try {
            jdbc.update(INSERT_SQL, insertArguments(delta));
        } catch (DuplicateKeyException duplicate) {
            if (updateExistingH2(delta) == 0) {
                throw duplicate;
            }
        }
    }

    private int updateExistingH2(RollupDelta delta) {
        Object[] updateArgs = updateSetArguments(delta);
        Object[] allArgs = new Object[updateArgs.length + 6];
        System.arraycopy(updateArgs, 0, allArgs, 0, updateArgs.length);
        int index = updateArgs.length;
        allArgs[index++] = delta.tenantId();
        allArgs[index++] = delta.bucketHourMs();
        allArgs[index++] = delta.workspaceId();
        allArgs[index++] = delta.ownerActorKey();
        allArgs[index++] = delta.sourceKind();
        allArgs[index] = delta.modelKey();
        return jdbc.update(H2_UPDATE_SQL, allArgs);
    }

    private List<RollupRow> queryRangeChunk(
            String tenantId,
            String actorId,
            List<String> workspaceChunk,
            long fromBucketHourMs,
            long toBucketHourMsExclusive,
            String sourceKindFilter,
            String modelKeyFilter) {
        String placeholders = String.join(", ", Collections.nCopies(workspaceChunk.size(), "?"));
        StringBuilder sql = new StringBuilder(360)
                .append("SELECT ").append(SELECT_COLUMNS)
                .append(" FROM ma_usage_rollup_hourly")
                .append(" WHERE tenant_id = ?")
                .append(" AND bucket_hour_ms >= ? AND bucket_hour_ms < ?")
                .append(" AND workspace_id IN (").append(placeholders).append(")")
                .append(" AND (owner_actor_key = '' OR owner_actor_key = ?)");
        List<Object> args = new ArrayList<>(workspaceChunk.size() + 6);
        args.add(tenantId);
        args.add(fromBucketHourMs);
        args.add(toBucketHourMsExclusive);
        args.addAll(workspaceChunk);
        args.add(actorId);
        if (sourceKindFilter != null && !sourceKindFilter.isBlank()) {
            sql.append(" AND source_kind = ?");
            args.add(sourceKindFilter);
        }
        if (modelKeyFilter != null && !modelKeyFilter.isBlank()) {
            sql.append(" AND model_key = ?");
            args.add(modelKeyFilter);
        }
        sql.append(" ORDER BY bucket_hour_ms ASC, workspace_id ASC, source_kind ASC, model_key ASC");
        return jdbc.query(sql.toString(), ManagedUsageRollupStore::mapRow, args.toArray());
    }

    private long countSideQueriesChunk(
            String tenantId, String actorId, List<String> workspaceChunk) {
        String placeholders = String.join(", ", Collections.nCopies(workspaceChunk.size(), "?"));
        List<Object> args = new ArrayList<>(workspaceChunk.size() + 2);
        args.add(tenantId);
        args.addAll(workspaceChunk);
        args.add(actorId);
        Long count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_side_query q"
                        + " JOIN ma_session s ON s.tenant_id = q.tenant_id AND s.session_id = q.session_id"
                        + " WHERE q.tenant_id = ? AND q.state IN ('preparing', 'running')"
                        + " AND s.workspace_id IN (" + placeholders + ")"
                        + " AND (s.owner_only = 0 OR s.owner_actor_key = ?)",
                Long.class,
                args.toArray());
        return count == null ? 0L : count;
    }

    private long countWorktreesChunk(
            String tenantId, String actorId, List<String> workspaceChunk) {
        String placeholders = String.join(", ", Collections.nCopies(workspaceChunk.size(), "?"));
        List<Object> args = new ArrayList<>(workspaceChunk.size() + 2);
        args.add(tenantId);
        args.addAll(workspaceChunk);
        args.add(actorId);
        Long count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_worktree w"
                        + " JOIN ma_session s ON s.tenant_id = w.tenant_id AND s.session_id = w.session_id"
                        + " WHERE w.tenant_id = ? AND w.state IN ('PREPARING', 'REMOVING')"
                        + " AND w.workspace_id IN (" + placeholders + ")"
                        + " AND (s.owner_only = 0 OR s.owner_actor_key = ?)",
                Long.class,
                args.toArray());
        return count == null ? 0L : count;
    }

    private long countOutputCapturesChunk(
            String tenantId, String actorId, List<String> workspaceChunk) {
        String placeholders = String.join(", ", Collections.nCopies(workspaceChunk.size(), "?"));
        List<Object> args = new ArrayList<>(workspaceChunk.size() + 2);
        args.add(tenantId);
        args.addAll(workspaceChunk);
        args.add(actorId);
        Long count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_output_capture c"
                        + " JOIN ma_session s ON s.tenant_id = c.tenant_id AND s.session_id = c.session_id"
                        + " WHERE c.tenant_id = ? AND c.state = 'OPEN'"
                        + " AND c.workspace_id IN (" + placeholders + ")"
                        + " AND (s.owner_only = 0 OR s.owner_actor_key = ?)",
                Long.class,
                args.toArray());
        return count == null ? 0L : count;
    }

    private boolean isH2() {
        Boolean cached = h2Database;
        if (cached != null) {
            return cached;
        }
        Boolean detected = jdbc.execute((ConnectionCallback<Boolean>) connection ->
                "H2".equals(connection.getMetaData().getDatabaseProductName()));
        boolean value = Boolean.TRUE.equals(detected);
        h2Database = value;
        return value;
    }

    private static Object[] insertArguments(RollupDelta delta) {
        return new Object[] {
            delta.tenantId(),
            delta.bucketHourMs(),
            delta.workspaceId(),
            delta.ownerActorKey(),
            delta.sourceKind(),
            delta.modelKey(),
            delta.modelDisplayName(),
            delta.requestsTotal(),
            delta.requestsSuccess(),
            delta.requestsError(),
            delta.promptTokens(),
            delta.outputTokens(),
            delta.cachedTokens(),
            delta.cacheKnownPromptTokens(),
            delta.cacheKnownRequests(),
            delta.totalTtftMs(),
            delta.ttftCount(),
            delta.totalGenerationMs(),
            delta.generationCount(),
            delta.throughputOutputTokens(),
            delta.throughputTtftMs(),
            delta.throughputGenerationMs(),
            delta.backoffRetries(),
            delta.failures429(),
            delta.failures5xx(),
            delta.failuresTimeout(),
            delta.failuresOther(),
            delta.runtimeProvisionMsSum(),
            delta.runtimeProvisionCount(),
            delta.claimWaitMsSum(),
            delta.claimWaitCount(),
            delta.recordedAtMs(),
            delta.recordedAtMs()
        };
    }

    private static Object[] updateSetArguments(RollupDelta delta) {
        return new Object[] {
            delta.modelDisplayName(),
            delta.modelDisplayName(),
            delta.requestsTotal(),
            delta.requestsSuccess(),
            delta.requestsError(),
            delta.promptTokens(),
            delta.outputTokens(),
            delta.cachedTokens(),
            delta.cacheKnownPromptTokens(),
            delta.cacheKnownRequests(),
            delta.totalTtftMs(),
            delta.ttftCount(),
            delta.totalGenerationMs(),
            delta.generationCount(),
            delta.throughputOutputTokens(),
            delta.throughputTtftMs(),
            delta.throughputGenerationMs(),
            delta.backoffRetries(),
            delta.failures429(),
            delta.failures5xx(),
            delta.failuresTimeout(),
            delta.failuresOther(),
            delta.runtimeProvisionMsSum(),
            delta.runtimeProvisionCount(),
            delta.claimWaitMsSum(),
            delta.claimWaitCount(),
            delta.recordedAtMs(),
            delta.recordedAtMs()
        };
    }

    private static RollupRow mapRow(ResultSet result, int rowNum) throws SQLException {
        return new RollupRow(
                result.getLong("bucket_hour_ms"),
                result.getString("workspace_id"),
                result.getString("source_kind"),
                result.getString("model_key"),
                result.getString("model_display_name"),
                result.getLong("requests_total"),
                result.getLong("requests_success"),
                result.getLong("requests_error"),
                result.getLong("prompt_tokens"),
                result.getLong("output_tokens"),
                result.getLong("cached_tokens"),
                result.getLong("cache_known_prompt_tokens"),
                result.getLong("cache_known_requests"),
                result.getLong("total_ttft_ms"),
                result.getLong("ttft_count"),
                result.getLong("total_generation_ms"),
                result.getLong("generation_count"),
                result.getLong("throughput_output_tokens"),
                result.getLong("throughput_ttft_ms"),
                result.getLong("throughput_generation_ms"),
                result.getLong("backoff_retries"),
                result.getLong("failures_429"),
                result.getLong("failures_5xx"),
                result.getLong("failures_timeout"),
                result.getLong("failures_other"),
                result.getLong("runtime_provision_ms_sum"),
                result.getLong("runtime_provision_count"),
                result.getLong("claim_wait_ms_sum"),
                result.getLong("claim_wait_count"));
    }

    private static List<String> normalizeWorkspaces(Collection<String> workspaceIds) {
        if (workspaceIds == null || workspaceIds.isEmpty()) {
            return List.of();
        }
        LinkedHashSet<String> unique = new LinkedHashSet<>();
        for (String id : workspaceIds) {
            if (id != null && !id.isBlank()) {
                unique.add(id);
            }
        }
        return new ArrayList<>(unique);
    }

    private static void validateDelta(RollupDelta delta) {
        Objects.requireNonNull(delta, "delta");
        requireNonBlank(delta.tenantId(), "tenantId");
        requireNonBlank(delta.workspaceId(), "workspaceId");
        Objects.requireNonNull(delta.ownerActorKey(), "ownerActorKey");
        if (delta.ownerActorKey().length() > 36) {
            throw new IllegalArgumentException("ownerActorKey exceeds max length");
        }
        requireNonBlank(delta.sourceKind(), "sourceKind");
        requireNonBlank(delta.modelKey(), "modelKey");
        Objects.requireNonNull(delta.modelDisplayName(), "modelDisplayName");
        if (!VALID_SOURCE_KINDS.contains(delta.sourceKind())) {
            throw new IllegalArgumentException("Unsupported sourceKind: " + delta.sourceKind());
        }
        if (delta.modelKey().length() != MODEL_KEY_LENGTH) {
            throw new IllegalArgumentException("modelKey must be 64 characters");
        }
        if (delta.modelDisplayName().length() > MAX_DISPLAY_NAME_LENGTH) {
            throw new IllegalArgumentException("modelDisplayName exceeds max length");
        }
        if (delta.bucketHourMs() < 0 || delta.bucketHourMs() % HOUR_MS != 0) {
            throw new IllegalArgumentException("bucketHourMs must be aligned to UTC hour boundary");
        }
        requireNonNegative(delta.requestsTotal(), "requestsTotal");
        requireNonNegative(delta.requestsSuccess(), "requestsSuccess");
        requireNonNegative(delta.requestsError(), "requestsError");
        requireNonNegative(delta.promptTokens(), "promptTokens");
        requireNonNegative(delta.outputTokens(), "outputTokens");
        requireNonNegative(delta.cachedTokens(), "cachedTokens");
        requireNonNegative(delta.cacheKnownPromptTokens(), "cacheKnownPromptTokens");
        requireNonNegative(delta.cacheKnownRequests(), "cacheKnownRequests");
        requireNonNegative(delta.totalTtftMs(), "totalTtftMs");
        requireNonNegative(delta.ttftCount(), "ttftCount");
        requireNonNegative(delta.totalGenerationMs(), "totalGenerationMs");
        requireNonNegative(delta.generationCount(), "generationCount");
        requireNonNegative(delta.throughputOutputTokens(), "throughputOutputTokens");
        requireNonNegative(delta.throughputTtftMs(), "throughputTtftMs");
        requireNonNegative(delta.throughputGenerationMs(), "throughputGenerationMs");
        requireNonNegative(delta.backoffRetries(), "backoffRetries");
        requireNonNegative(delta.failures429(), "failures429");
        requireNonNegative(delta.failures5xx(), "failures5xx");
        requireNonNegative(delta.failuresTimeout(), "failuresTimeout");
        requireNonNegative(delta.failuresOther(), "failuresOther");
        requireNonNegative(delta.runtimeProvisionMsSum(), "runtimeProvisionMsSum");
        requireNonNegative(delta.runtimeProvisionCount(), "runtimeProvisionCount");
        requireNonNegative(delta.claimWaitMsSum(), "claimWaitMsSum");
        requireNonNegative(delta.claimWaitCount(), "claimWaitCount");
        requireNonNegative(delta.recordedAtMs(), "recordedAtMs");
        if (delta.cacheKnownRequests() == 0
                && (delta.cachedTokens() > 0 || delta.cacheKnownPromptTokens() > 0)) {
            throw new IllegalArgumentException(
                    "cache tokens must be zero when cacheKnownRequests is zero");
        }
        if (delta.cacheKnownPromptTokens() > delta.promptTokens()) {
            throw new IllegalArgumentException(
                    "cacheKnownPromptTokens cannot exceed promptTokens");
        }
        if (delta.cachedTokens() > delta.cacheKnownPromptTokens()) {
            throw new IllegalArgumentException(
                    "cachedTokens cannot exceed cacheKnownPromptTokens");
        }
    }

    private static void requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must not be blank");
        }
    }

    private static void requireNonNegative(long value, String field) {
        if (value < 0) {
            throw new IllegalArgumentException(field + " must be non-negative: " + value);
        }
    }
}
