package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore.SuspectBoot;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.LongSupplier;

/** Discovers committed wake inputs independently of their source relay or MQ notice. */
@Repository
public class JdbcWakeRecoveryStore
        implements WakeRecoveryStore {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int MAX_PROOF_JSON_BYTES = 256 * 1024;
    private static final Set<String> SOURCES = Set.of("monitor", "channel", "child_agent",
            "workflow", "automation", "session_message", "loop", "pr_event", "session_delegation");
    private static final int PROOF_REVISIONS = 32;
    static final long RETRY_MS = ManagedAgentSettings.WakeRecovery.MAX_CLAIM_RETRY_DELAY_MILLIS;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final ReentrantLock cacheLock = new ReentrantLock();
    private final LinkedHashMap<Candidate, Proof> pendingProofs = new LinkedHashMap<>(128, 0.75f, true);
    private JdbcJournalPacks packs;
    private LongSupplier nowMillis = System::currentTimeMillis;

    public JdbcWakeRecoveryStore(JdbcTemplate jdbc) {
        this(jdbc, new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
    }

    @Autowired
    public JdbcWakeRecoveryStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager != null
                ? manager : new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
    }

    @Autowired(required = false)
    void setJournalPacks(JdbcJournalPacks packs) {
        this.packs = packs;
    }

    /** Test hook: the clock the not-yet-due loop exemption compares against. */
    void setNowMillis(LongSupplier nowMillis) {
        this.nowMillis = nowMillis;
    }

    private record RevisionSize(long revision, long byteLength) {
    }

    private record Chunk(String workspaceId, long revision, long firstSequence,
            long lastSequence, int eventCount, String encoding, byte[] bytes,
            long byteLength, String digest) {
    }

    private static final class Proof {
        private final Set<String> pending = new HashSet<>();
        private final Set<String> settled = new HashSet<>();
        /** The unsettled deferred loop inputs this proof has skipped so far. */
        private final Set<String> deferredTurns = new HashSet<>();
        private long revision;
        private long sequence;
        private boolean complete;
        private boolean persisted;
        /** A deferred loop input was skipped: the proof may answer "nothing
         * pending" only once every deferred input is settled or due. The
         * progress itself is cacheable — refusing the answer, not the pages
         * read, is what keeps a wake input past the page window reachable. */
        private boolean deferred;
        /** The earliest deferred notBefore. At or past it a cached proof that
         * certifies nothing is discarded so the input is re-read as due
         * (counted), not skipped. A proof that is also complete answers true
         * from the complete shortcut before this expiry is consulted; it is
         * invalidated by the journal revision advancing, not by the fire time. */
        private long deferredUntil = Long.MAX_VALUE;
    }

    @Override
    public List<Candidate> findPending(String defaultWorkspace, int limit) {
        return findPendingPage(defaultWorkspace, limit, Set.of(), Set.of(), null).candidates();
    }

    @Override
    public List<SuspectBoot> suspectBoots() {
        return WakeRecoveryQueries.findSuspectBoots(jdbc);
    }

    @Override
    public PendingPage findPendingPage(String defaultWorkspace, int limit,
            Set<String> excludedKeys, Set<String> saturatedTenants, WakeCursor after) {
        return findPendingPage(defaultWorkspace, limit, excludedKeys, saturatedTenants, after,
                suspectBoots());
    }

    @Override
    public PendingPage findPendingPage(String defaultWorkspace, int limit,
            Set<String> excludedKeys, Set<String> saturatedTenants, WakeCursor after,
            List<SuspectBoot> suspectBoots) {
        return WakeRecoveryQueries.findPendingPage(
                jdbc, defaultWorkspace, limit, excludedKeys, saturatedTenants, after, suspectBoots);
    }

    public TraceContext latestTurnTraceContext(Candidate candidate) {
        return jdbc.query("SELECT traceparent, tracestate FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND traceparent IS NOT NULL ORDER BY id DESC LIMIT 1",
                (row, index) -> TraceContext.parse(row.getString("traceparent"), row.getString("tracestate")),
                candidate.tenantId(), candidate.sessionId()).stream()
                .filter(Objects::nonNull).findFirst().orElse(null);
    }

    /** A durable delay survives a failed load or a process dying after this claim. */
    @Override
    public boolean claim(Candidate candidate) {
        return claim(candidate, RETRY_MS);
    }

    @Override
    public boolean claim(Candidate candidate, long retryMillis) {
        long delay = Math.max(1L, retryMillis);
        return Boolean.TRUE.equals(transactions.execute(status -> {
            // Match admission/lifecycle's Session-before-head lock order. An UPDATE
            // subquery would first lock the head, then wait for a shared Session lock.
            var session = jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ?"
                            + " AND session_id = ? AND session_kind = 'PUBLIC' AND status = 'ACTIVE'"
                            + " AND retired_at IS NULL"
                            + " AND (workspace_id IS NULL OR workspace_id = ?) FOR UPDATE",
                    String.class, candidate.tenantId(), candidate.sessionId(), candidate.workspaceId());
            if (session.isEmpty() || ManagedConfigStore.blocked(jdbc, candidate.tenantId(), candidate.sessionId())) {
                return false;
            }
            return jdbc.update("UPDATE ma_session_head h SET wake_retry_at = LEAST(" + ManagedSchemaTime.SQL_NOW
                        + " + ?, " + Long.MAX_VALUE + ") WHERE h.tenant_id = ? AND"
                        + " h.harness_session_id = ? AND h.workspace_id = ?"
                        + " AND h.head_kind = 'MANAGED_SESSION' AND h.journal_revision = ?"
                        + " AND h.compacted_through_revision = 0"
                        + " AND h.is_wake_scan_pending = TRUE AND h.wake_retry_at <= " + ManagedSchemaTime.SQL_NOW
                        + " AND" + WakeRecoveryQueries.UNOWNED,
                delay, candidate.tenantId(), candidate.sessionId(),
                candidate.workspaceId(), candidate.journalRevision()) == 1;
        }));
    }

    @Override
    public long deferredUntil(Candidate candidate) {
        cacheLock.lock();
        try {
            Proof cached = pendingProofs.get(candidate);
            if (cached != null) {
                if (!cached.complete && cached.deferred
                        && cached.revision == candidate.journalRevision()
                        && cached.deferredUntil > 0L && cached.deferredUntil < Long.MAX_VALUE) {
                    return cached.deferredUntil;
                }
                return 0L;
            }
        } finally {
            cacheLock.unlock();
        }
        var rows = jdbc.query("SELECT scanned_revision, deferred_until FROM ma_wake_recovery_proof"
                        + " WHERE tenant_id = ? AND session_id = ? AND workspace_id = ?"
                        + " AND target_journal_revision = ? AND target_committed_sequence = ?",
                (row, index) -> {
                    long scanned = row.getLong("scanned_revision");
                    long until = row.getLong("deferred_until");
                    return !row.wasNull() && scanned == candidate.journalRevision() && until > 0L ? until : 0L;
                },
                candidate.tenantId(), candidate.sessionId(), candidate.workspaceId(),
                candidate.journalRevision(), candidate.committedSequence());
        return rows.isEmpty() ? 0L : rows.getFirst();
    }

    @Override
    public boolean deferUntil(Candidate candidate, long wakeAtMillis) {
        return WakeRecoveryQueries.deferUntil(jdbc, transactions, candidate, wakeAtMillis);
    }

    /** An empty result yields a partial proof without certifying consumption. */
    public Optional<Boolean> hasPendingInput(Candidate candidate) {
        if (JdbcRuntimeStageStore.hasWakeWorthyRow(
                jdbc, ManagedSessionStore.sessionScopeKey(candidate.tenantId(), candidate.sessionId()))) {
            return Optional.of(true);
        }
        if (candidate.compactedThroughRevision() != 0) {
            throw corrupt();
        }
        boolean checkpointPresent = false;
        Proof proof;
        cacheLock.lock();
        try {
            pendingProofs.keySet().removeIf(old -> !old.equals(candidate)
                    && old.tenantId().equals(candidate.tenantId())
                    && old.workspaceId().equals(candidate.workspaceId())
                    && old.sessionId().equals(candidate.sessionId()));
            proof = pendingProofs.remove(candidate);
            if (proof != null && proof.complete) {
                pendingProofs.put(candidate, proof);
                return Optional.of(true);
            }
        } finally {
            cacheLock.unlock();
        }
        if (proof != null) {
            checkpointPresent = proof.persisted;
        } else {
            proof = loadCheckpoint(candidate);
            if (proof != null) {
                checkpointPresent = true;
            }
        }
        // A cached deferred proof expires at the earliest deferred fire time:
        // past it the input is due and must be counted, not skipped again.
        if (proof != null && proof.deferred
                && nowMillis.getAsLong() >= proof.deferredUntil) {
            if (checkpointPresent) {
                deleteCheckpoint(candidate.tenantId(), candidate.sessionId());
                checkpointPresent = false;
            }
            proof = null;
        }
        if (proof == null) {
            proof = new Proof();
        }
        long initialRevision = proof.revision;
        Set<String> pending = proof.pending;
        Set<String> settled = proof.settled;
        long revision = proof.revision;
        long sequence = proof.sequence;
        try {
            int scanned = 0;
            while (revision < candidate.journalRevision() && scanned < PROOF_REVISIONS) {
                int window = (int) Math.min(candidate.journalRevision() - revision, PROOF_REVISIONS - scanned);
                int batchLimit = selectJournalBatchLimit(candidate, revision, window);
                List<Chunk> page = jdbc.query("SELECT workspace_id, journal_revision, first_sequence,"
                                + " last_sequence, event_count, record_encoding, record_bytes, byte_length,"
                                + " record_digest FROM ma_session_journal_tx WHERE tenant_id = ?"
                                + " AND session_id = ? AND journal_revision > ? AND journal_revision <= ?"
                                + " ORDER BY journal_revision LIMIT ?",
                        (row, index) -> new Chunk(row.getString("workspace_id"), row.getLong("journal_revision"),
                                row.getLong("first_sequence"), row.getLong("last_sequence"), row.getInt("event_count"),
                                row.getString("record_encoding"), row.getBytes("record_bytes"),
                                row.getLong("byte_length"), row.getString("record_digest")),
                        candidate.tenantId(), candidate.sessionId(), revision, revision + batchLimit, batchLimit);
                if (page.size() != batchLimit) {
                    throw corrupt();
                }
                for (Chunk chunk : page) {
                    if (chunk.revision() != ++revision || !candidate.workspaceId().equals(chunk.workspaceId())
                            || !"identity".equals(chunk.encoding())
                            || chunk.byteLength() < 1
                            || chunk.byteLength() > ManagedSessionStoreModels.MAX_TRANSACTION_BYTES
                            || chunk.eventCount() < 0
                            || chunk.eventCount() > ManagedSessionStoreModels.MAX_TRANSACTION_EVENTS) {
                        throw corrupt();
                    }
                    byte[] bytes = chunk.bytes();
                    if (bytes == null && packs != null) {
                        bytes = packs.resolveBytes(candidate.tenantId(), candidate.sessionId(),
                                chunk.revision(), chunk.digest(), chunk.byteLength());
                    }
                    if (bytes == null
                            || bytes.length != chunk.byteLength()
                            || !DigestUtils.sha256Hex(bytes).equals(chunk.digest())) {
                        throw corrupt();
                    }
                    String[] lines = new String(bytes, StandardCharsets.UTF_8).split("\n");
                    if (lines.length < chunk.eventCount()
                            || chunk.eventCount() > 0 && chunk.firstSequence() != sequence + 1) {
                        throw corrupt();
                    }
                    for (int index = 0; index < chunk.eventCount(); index++) {
                        JsonNode record = ManagedExtensionRecordStore.parse(lines[index]);
                        JsonNode event = record == null ? null : record.get("managedSession");
                        if (event == null || !"managed_session_event_v1".equals(record.path("subtype").asText())
                                || !event.path("v").isIntegralNumber() || event.path("v").intValue() != 1
                                || !event.path("sequence").isIntegralNumber()
                                || event.path("sequence").longValue() != ++sequence
                                || !candidate.tenantId().equals(event.path("sessionKey").path("tenantId").asText())
                                || !candidate.workspaceId().equals(event.path("sessionKey").path("workspaceId").asText())
                                || !candidate.sessionId().equals(event.path("sessionKey").path("sessionId").asText())) {
                            throw corrupt();
                        }
                        String turnId = event.path("payload").path("turnId").textValue();
                        if ("turn.settled".equals(event.path("kind").asText())) {
                            if (turnId == null || turnId.isEmpty()) {
                                throw corrupt();
                            }
                            settled.add(turnId);
                            pending.remove(turnId);
                            // A cancelled (settled) unfired wakeup no longer arms
                            // the hint: drop it from the deferred latch.
                            if (proof.deferredTurns.remove(turnId)
                                    && proof.deferredTurns.isEmpty()) {
                                proof.deferred = false;
                                proof.deferredUntil = Long.MAX_VALUE;
                            }
                        } else if (isWakeInput(event)) {
                            if (turnId == null || turnId.isEmpty()) {
                                throw corrupt();
                            }
                            if (!settled.contains(turnId)) {
                                if (isDeferredLoopInput(event)) {
                                    proof.deferred = true;
                                    proof.deferredTurns.add(turnId);
                                    proof.deferredUntil = Math.min(proof.deferredUntil,
                                            event.path("payload").path("notBefore").longValue());
                                } else {
                                    pending.add(turnId);
                                }
                            }
                        }
                    }
                    if (chunk.lastSequence() != sequence) {
                        throw corrupt();
                    }
                }
                scanned += page.size();
            }
            proof.revision = revision;
            proof.sequence = sequence;
            if (revision == candidate.journalRevision() && sequence != candidate.committedSequence()) {
                throw corrupt();
            }
        } catch (IllegalStateException failure) {
            deleteCheckpoint(candidate.tenantId(), candidate.sessionId());
            throw failure;
        }
        if (revision == candidate.journalRevision()) {
            if (pending.isEmpty()) {
                // A journal whose only unsettled wake inputs are deferred loop
                // wakeups certifies nothing: keep the hint so recovery attaches
                // once a wakeup is due. Answering false here would clear the
                // durable hint and silently drop the armed wakeup. The proven
                // prefix is still cached below — the empty answer, not the
                // progress, is what a deferred proof refuses.
                if (!proof.deferred) {
                    if (checkpointPresent) {
                        deleteCheckpoint(candidate.tenantId(), candidate.sessionId());
                    }
                    return Optional.of(false);
                }
            } else {
                proof.complete = true;
                proof.persisted = false;
                pending.clear();
                settled.clear();
                if (checkpointPresent) {
                    deleteCheckpoint(candidate.tenantId(), candidate.sessionId());
                }
            }
        }
        if (!proof.complete && (!proof.persisted || proof.revision != initialRevision)) {
            proof.persisted = saveCheckpoint(candidate, proof, checkpointPresent);
        }
        // A complete proof attaches even beside a deferred wakeup: its pending
        // input needs recovery now, regardless of the wakeup's fire time. It
        // falls through to the put below so the proven prefix is memoized —
        // returning here would re-prove from revision zero on every scan.
        // The complete Candidate fences every continuation to the same immutable
        // prefix. Losing it restarts proof at zero; it never clears a durable hint.
        Candidate oldestToCheck = null;
        cacheLock.lock();
        try {
            if (pendingProofs.size() < 128) {
                pendingProofs.put(candidate, proof);
                return proof.complete ? Optional.of(true) : Optional.empty();
            }
            var completed = pendingProofs.entrySet().stream()
                    .filter(entry -> entry.getValue().complete).findFirst();
            if (completed.isPresent()) {
                pendingProofs.remove(completed.get().getKey());
                pendingProofs.put(candidate, proof);
                return proof.complete ? Optional.of(true) : Optional.empty();
            }
            oldestToCheck = pendingProofs.firstEntry().getKey();
        } finally {
            cacheLock.unlock();
        }
        boolean resumable = canResume(oldestToCheck);
        cacheLock.lock();
        try {
            if (!resumable) {
                pendingProofs.remove(oldestToCheck);
            } else if (pendingProofs.size() >= 128) {
                // Rotate cleanup without evicting a live continuation: otherwise
                // a backlog larger than the cache can restart every proof forever.
                pendingProofs.get(oldestToCheck);
                return proof.complete ? Optional.of(true) : Optional.empty();
            }
            if (pendingProofs.size() < 128) {
                pendingProofs.put(candidate, proof);
            }
        } finally {
            cacheLock.unlock();
        }
        return proof.complete ? Optional.of(true) : Optional.empty();
    }

    private int selectJournalBatchLimit(Candidate candidate, long afterRevision, int window) {
        if (window <= 1) {
            return 1;
        }
        List<RevisionSize> sizes = jdbc.query("SELECT journal_revision, byte_length"
                        + " FROM ma_session_journal_tx WHERE tenant_id = ?"
                        + " AND session_id = ? AND journal_revision > ? AND journal_revision <= ?"
                        + " ORDER BY journal_revision LIMIT ?",
                (row, index) -> new RevisionSize(row.getLong("journal_revision"), row.getLong("byte_length")),
                candidate.tenantId(), candidate.sessionId(), afterRevision, candidate.journalRevision(), window);
        if (sizes.size() != window) {
            throw corrupt();
        }
        long expectedRevision = afterRevision + 1;
        long selectedBytes = 0;
        int selectedCount = 0;
        for (RevisionSize size : sizes) {
            if (size.revision() != expectedRevision++
                    || size.byteLength() < 1
                    || size.byteLength() > ManagedSessionStoreModels.MAX_TRANSACTION_BYTES) {
                throw corrupt();
            }
            if (selectedCount > 0 && selectedBytes + size.byteLength()
                    > ManagedSessionStoreModels.MAX_TRANSACTION_BYTES) {
                break;
            }
            selectedBytes += size.byteLength();
            selectedCount++;
        }
        return selectedCount;
    }

    private boolean canResume(Candidate candidate) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head h JOIN ma_session s ON"
                        + " s.tenant_id = h.tenant_id AND s.session_id = h.session_id"
                        + " WHERE h.tenant_id = ? AND"
                        + " h.harness_session_id = ? AND h.workspace_id = ? AND h.head_kind = 'MANAGED_SESSION'"
                        + " AND h.journal_revision = ? AND h.committed_sequence = ?"
                        + " AND h.compacted_through_revision = 0 AND h.is_wake_scan_pending = TRUE AND"
                        + WakeRecoveryQueries.UNOWNED
                        + " AND s.session_kind = 'PUBLIC' AND s.status = 'ACTIVE'"
                        + " AND s.retired_at IS NULL"
                        + " AND (s.workspace_id IS NULL OR s.workspace_id = ?)",
                Long.class, candidate.tenantId(), candidate.sessionId(), candidate.workspaceId(), candidate.journalRevision(),
                candidate.committedSequence(), candidate.workspaceId()) == 1;
    }

    /** Only a full prefix at this exact revision may clear the hint. */
    public boolean recordPending(Candidate candidate, boolean pending) {
        String scopeKey = ManagedSessionStore.sessionScopeKey(candidate.tenantId(), candidate.sessionId());
        return Boolean.TRUE.equals(transactions.execute(status -> {
            // Match deferUntil's Session-before-head lock order so a concurrent
            // close cannot clear the wake hint between this check and the write.
            var session = jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ?"
                            + " AND session_id = ? AND session_kind = 'PUBLIC' AND status = 'ACTIVE'"
                            + " AND retired_at IS NULL"
                            + " AND (workspace_id IS NULL OR workspace_id = ?) FOR UPDATE",
                    String.class, candidate.tenantId(), candidate.sessionId(), candidate.workspaceId());
            if (session.isEmpty()) {
                return false;
            }
            if (!pending) {
                boolean cleared = jdbc.update("UPDATE ma_session_head SET is_wake_pending = FALSE, wake_head_revision = ?"
                                + " WHERE tenant_id = ? AND"
                                + " harness_session_id = ? AND workspace_id = ? AND journal_revision = ?"
                                + " AND compacted_through_revision = 0"
                                + " AND is_wake_scan_pending = TRUE"
                                + " AND NOT EXISTS (SELECT 1 FROM ma_runtime_stage"
                                + " WHERE runtime_session_key = ? AND is_wake_worthy = 1)",
                        candidate.journalRevision(), candidate.tenantId(), candidate.sessionId(),
                        candidate.workspaceId(), candidate.journalRevision(), scopeKey) == 1;
                if (cleared) {
                    deleteCheckpoint(candidate.tenantId(), candidate.sessionId());
                }
                return cleared;
            }
            return jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE, wake_head_revision = ?"
                            + " WHERE tenant_id = ? AND"
                            + " harness_session_id = ? AND workspace_id = ? AND journal_revision = ?"
                            + " AND compacted_through_revision = 0"
                            + " AND is_wake_scan_pending = TRUE",
                    candidate.journalRevision(), candidate.tenantId(), candidate.sessionId(),
                    candidate.workspaceId(), candidate.journalRevision()) == 1;
        }));
    }

    private Proof loadCheckpoint(Candidate candidate) {
        var rows = jdbc.query("SELECT workspace_id, target_journal_revision, target_committed_sequence,"
                        + " scanned_revision, scanned_sequence, proof_json, deferred_until"
                        + " FROM ma_wake_recovery_proof WHERE tenant_id = ? AND session_id = ?",
                (row, index) -> {
                    long deferredVal = row.getLong("deferred_until");
                    Long deferredUntil = row.wasNull() ? null : deferredVal;
                    return new StoredCheckpoint(row.getString("workspace_id"),
                            row.getLong("target_journal_revision"), row.getLong("target_committed_sequence"),
                            row.getLong("scanned_revision"), row.getLong("scanned_sequence"),
                            row.getString("proof_json"), deferredUntil);
                },
                candidate.tenantId(), candidate.sessionId());
        if (rows.isEmpty()) {
            return null;
        }
        StoredCheckpoint stored = rows.getFirst();
        if (!candidate.workspaceId().equals(stored.workspaceId())
                || stored.targetRevision() != candidate.journalRevision()
                || stored.targetSequence() != candidate.committedSequence()
                || stored.scannedRevision() < 0
                || stored.scannedRevision() > candidate.journalRevision()
                || stored.scannedSequence() < 0
                || stored.scannedSequence() > candidate.committedSequence()) {
            deleteCheckpoint(candidate.tenantId(), candidate.sessionId());
            return null;
        }
        Proof proof = decodeProof(stored);
        if (proof == null) {
            deleteCheckpoint(candidate.tenantId(), candidate.sessionId());
            return null;
        }
        return proof;
    }

    private boolean saveCheckpoint(Candidate candidate, Proof proof, boolean checkpointPresent) {
        String serialized = encodeProof(proof);
        if (serialized.getBytes(StandardCharsets.UTF_8).length > MAX_PROOF_JSON_BYTES) {
            if (checkpointPresent) {
                deleteCheckpoint(candidate.tenantId(), candidate.sessionId());
            }
            return false;
        }
        Long deferredUntil = proof.deferred && proof.deferredUntil < Long.MAX_VALUE
                ? proof.deferredUntil : null;
        transactions.executeWithoutResult(status -> {
            var existing = jdbc.query("SELECT target_journal_revision, scanned_revision"
                            + " FROM ma_wake_recovery_proof WHERE tenant_id = ? AND session_id = ?",
                    (row, index) -> new long[] {row.getLong(1), row.getLong(2)},
                    candidate.tenantId(), candidate.sessionId());
            if (existing.isEmpty()) {
                jdbc.update("INSERT IGNORE INTO ma_wake_recovery_proof (tenant_id, workspace_id, session_id,"
                                + " target_journal_revision, target_committed_sequence, scanned_revision,"
                                + " scanned_sequence, proof_json, deferred_until, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, "
                                + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                        candidate.tenantId(), candidate.workspaceId(), candidate.sessionId(),
                        candidate.journalRevision(), candidate.committedSequence(),
                        proof.revision, proof.sequence, serialized, deferredUntil);
                return;
            }
            long[] current = existing.getFirst();
            if (current[0] < candidate.journalRevision()
                    || current[0] == candidate.journalRevision() && current[1] <= proof.revision) {
                jdbc.update("UPDATE ma_wake_recovery_proof SET workspace_id = ?, target_journal_revision = ?,"
                                + " target_committed_sequence = ?, scanned_revision = ?, scanned_sequence = ?,"
                                + " proof_json = ?, deferred_until = ?, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                                + " WHERE tenant_id = ? AND session_id = ?"
                                + " AND (target_journal_revision < ?"
                                + " OR (target_journal_revision = ? AND scanned_revision <= ?))",
                        candidate.workspaceId(), candidate.journalRevision(), candidate.committedSequence(),
                        proof.revision, proof.sequence, serialized, deferredUntil,
                        candidate.tenantId(), candidate.sessionId(),
                        candidate.journalRevision(), candidate.journalRevision(), proof.revision);
            }
        });
        return true;
    }

    private void deleteCheckpoint(String tenantId, String sessionId) {
        jdbc.update("DELETE FROM ma_wake_recovery_proof WHERE tenant_id = ? AND session_id = ?",
                tenantId, sessionId);
    }

    private static String encodeProof(Proof proof) {
        ObjectNode root = JSON.createObjectNode();
        writeStringSet(root.putArray("pending"), proof.pending);
        writeStringSet(root.putArray("settled"), proof.settled);
        writeStringSet(root.putArray("deferredTurns"), proof.deferredTurns);
        try {
            return JSON.writeValueAsString(root);
        } catch (JsonProcessingException failure) {
            throw new IllegalStateException("Wake recovery proof is not serializable", failure);
        }
    }

    private static void writeStringSet(ArrayNode target, Set<String> values) {
        for (String value : new TreeSet<>(values)) {
            target.add(value);
        }
    }

    private static Proof decodeProof(StoredCheckpoint stored) {
        if (stored.proofJson() == null) {
            return null;
        }
        JsonNode root;
        try {
            root = JSON.readTree(stored.proofJson());
        } catch (JsonProcessingException invalid) {
            return null;
        }
        if (root == null || !root.isObject()) {
            return null;
        }
        Proof proof = new Proof();
        if (!readStringSet(root.get("pending"), proof.pending)
                || !readStringSet(root.get("settled"), proof.settled)
                || !readStringSet(root.get("deferredTurns"), proof.deferredTurns)) {
            return null;
        }
        if (stored.deferredUntil() != null) {
            if (stored.deferredUntil() <= 0 || proof.deferredTurns.isEmpty()) {
                return null;
            }
            proof.deferred = true;
            proof.deferredUntil = stored.deferredUntil();
        } else if (!proof.deferredTurns.isEmpty()) {
            return null;
        }
        proof.revision = stored.scannedRevision();
        proof.sequence = stored.scannedSequence();
        proof.persisted = true;
        return proof;
    }

    private static boolean readStringSet(JsonNode node, Set<String> target) {
        if (node == null || !node.isArray()) {
            return false;
        }
        for (JsonNode entry : node) {
            String text = entry.textValue();
            if (text == null || text.isEmpty()) {
                return false;
            }
            target.add(text);
        }
        return true;
    }

    private record StoredCheckpoint(String workspaceId, long targetRevision, long targetSequence,
            long scannedRevision, long scannedSequence, String proofJson, Long deferredUntil) {
    }

    static boolean isWakeInput(JsonNode event) {
        return "input.accepted".equals(event.path("kind").asText())
                && SOURCES.contains(event.path("payload").path("source").asText());
    }

    /**
     * A loop wakeup whose fire time is still in the future is deferred, not
     * parked: it must not make wake recovery attach the Harness. A due or
     * immediate loop input (no notBefore, or one already past) still counts.
     * A deferred proof keeps its progress cached but never answers false; a
     * proof that certifies nothing expires at the earliest deferred fire time
     * so the input is re-read as due, while one that is also complete answers
     * true from the complete shortcut and stays memoized until the journal
     * advances. A settlement drops it from the deferred latch.
     */
    private boolean isDeferredLoopInput(JsonNode event) {
        JsonNode payload = event.path("payload");
        if (!"loop".equals(payload.path("source").asText())) {
            return false;
        }
        JsonNode notBefore = payload.path("notBefore");
        return notBefore.isIntegralNumber() && notBefore.longValue() > nowMillis.getAsLong();
    }

    private static IllegalStateException corrupt() {
        return new IllegalStateException("Wake recovery cannot prove the complete committed Session journal");
    }
}
