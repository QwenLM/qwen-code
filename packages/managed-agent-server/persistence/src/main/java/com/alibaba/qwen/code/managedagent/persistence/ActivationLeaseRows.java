package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Objects;

/**
 * Reads and projects structured activation lease metadata on {@code ma_session_journal_tx} so
 * frequent renewals and head restores avoid loading {@code record_bytes} or fetching journal
 * packs, while keeping the pack-aware {@code record_bytes} path for legacy/unprojected rows.
 */
final class ActivationLeaseRows {
    private static final int MAX_METADATA_ID_CHARS = 128;

    private final JdbcTemplate jdbc;
    private final ToolPublicationObjectStore objects;

    ActivationLeaseRows(JdbcTemplate jdbc, ToolPublicationObjectStore objects) {
        this.jdbc = jdbc;
        this.objects = objects;
    }

    record CommitMetadata(String activationId, long eventEpoch, String workerId,
            long initialRenewalSeq, long initialExpiresAt) {
    }

    private record RowCandidate(long revision, String activationId, Long eventEpoch,
            String workerId, Long initialRenewalSeq, Long initialExpiresAt,
            Long savedUntil, Long savedRenewal) {
    }

    static CommitMetadata extractCommitMetadata(String operation, List<JsonNode> records) {
        if ((!"installActivation".equals(operation) && !"renewActivation".equals(operation))
                || records == null || records.isEmpty() || records.getFirst() == null) {
            return null;
        }
        JsonNode event = records.getFirst().path("managedSession");
        JsonNode payload = event.path("payload");
        if (!"activation.changed".equals(event.path("kind").asText())
                || !"active".equals(payload.path("phase").asText())) {
            return null;
        }
        JsonNode activationIdNode = payload.path("activationId");
        JsonNode workerIdNode = payload.path("workerId");
        JsonNode epochNode = payload.path("epoch");
        JsonNode renewalNode = payload.path("renewalSeq");
        JsonNode expiresNode = payload.path("expiresAt");
        if (!activationIdNode.isTextual() || !workerIdNode.isTextual()
                || !epochNode.isIntegralNumber() || !epochNode.canConvertToLong()
                || !(renewalNode.isMissingNode()
                        || renewalNode.isIntegralNumber() && renewalNode.canConvertToLong())
                || !expiresNode.isIntegralNumber() || !expiresNode.canConvertToLong()) {
            return null;
        }
        String activationId = activationIdNode.textValue();
        String workerId = workerIdNode.textValue();
        long epoch = epochNode.longValue();
        // The shipped client omits renewalSeq on installActivation and readers
        // treat the missing key as 0, so installs project initial sequence 0.
        long renewal = renewalNode.isMissingNode() ? 0L : renewalNode.longValue();
        long expiresAt = expiresNode.longValue();
        if (activationId.isEmpty() || activationId.length() > MAX_METADATA_ID_CHARS
                || workerId.isEmpty() || workerId.length() > MAX_METADATA_ID_CHARS
                || epoch < 1
                || renewal < 0 || renewal > ManagedSessionStoreModels.MAX_SAFE_COUNTER
                || expiresAt < 0 || expiresAt > ManagedSessionStoreModels.MAX_SAFE_COUNTER) {
            return null;
        }
        return new CommitMetadata(activationId, epoch, workerId, renewal, expiresAt);
    }

    ManagedSessionStoreModels.ActivationLease restoreActivationLease(JournalStoreRows.HeadRow head) {
        if (!"active".equals(head.activationPhase())) {
            return null;
        }
        var rows = queryLatest(head);
        if (rows.isEmpty()) {
            return null;
        }
        RowCandidate candidate = rows.getFirst();
        if (candidate.savedUntil() == null && candidate.savedRenewal() == null) {
            return null;
        }
        return resolve(head, candidate).lease();
    }

    JournalStoreRows.ActivationLeaseRow activationLeaseRow(JournalStoreRows.HeadRow head) {
        var rows = queryLatest(head);
        if (rows.size() != 1) {
            throw JournalStoreRows.journalCorrupt();
        }
        return resolve(head, rows.getFirst());
    }

    private List<RowCandidate> queryLatest(JournalStoreRows.HeadRow head) {
        // Every activation renewal reads this row, three times a minute per
        // resident Session. Reading the projected metadata columns avoids
        // fetching record_bytes (or pulling a published journal pack from OSS)
        // on every renewal while staying on idx_ma_session_journal_tx_activation.
        return jdbc.query("SELECT journal_revision, activation_id, activation_event_epoch,"
                        + " activation_worker_id, activation_initial_renewal_seq,"
                        + " activation_initial_expires_at, activation_lease_until,"
                        + " activation_renewal_seq FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ? AND activation_epoch = ?"
                        + " AND is_activation_record = TRUE ORDER BY journal_revision DESC LIMIT 1",
                (result, index) -> new RowCandidate(
                        result.getLong("journal_revision"),
                        result.getString("activation_id"),
                        result.getObject("activation_event_epoch", Long.class),
                        result.getString("activation_worker_id"),
                        result.getObject("activation_initial_renewal_seq", Long.class),
                        result.getObject("activation_initial_expires_at", Long.class),
                        result.getObject("activation_lease_until", Long.class),
                        result.getObject("activation_renewal_seq", Long.class)),
                head.tenantId(), head.sessionId(), head.activationEpoch());
    }

    private JournalStoreRows.ActivationLeaseRow resolve(JournalStoreRows.HeadRow head,
            RowCandidate candidate) {
        boolean allStructured = candidate.activationId() != null
                && candidate.eventEpoch() != null
                && candidate.workerId() != null
                && candidate.initialRenewalSeq() != null
                && candidate.initialExpiresAt() != null;
        boolean anyStructured = candidate.activationId() != null
                || candidate.eventEpoch() != null
                || candidate.workerId() != null
                || candidate.initialRenewalSeq() != null
                || candidate.initialExpiresAt() != null;
        if (allStructured) {
            if (candidate.activationId().isEmpty()
                    || candidate.workerId().isEmpty()
                    || candidate.eventEpoch() < 1
                    || candidate.initialRenewalSeq() < 0
                    || candidate.initialRenewalSeq() > ManagedSessionStoreModels.MAX_SAFE_COUNTER
                    || candidate.initialExpiresAt() < 0
                    || candidate.initialExpiresAt() > ManagedSessionStoreModels.MAX_SAFE_COUNTER) {
                throw JournalStoreRows.journalCorrupt();
            }
            return buildLeaseRow(head, candidate.revision(), candidate.activationId(),
                    candidate.eventEpoch(), candidate.workerId(),
                    candidate.initialRenewalSeq(), candidate.initialExpiresAt(),
                    candidate.savedUntil(), candidate.savedRenewal());
        }
        if (anyStructured) {
            throw JournalStoreRows.journalCorrupt();
        }
        return resolveFromRecordBytes(head, candidate);
    }

    private JournalStoreRows.ActivationLeaseRow resolveFromRecordBytes(
            JournalStoreRows.HeadRow head, RowCandidate candidate) {
        var rows = jdbc.query("SELECT record_bytes, record_digest, byte_length"
                        + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ?"
                        + " AND journal_revision = ?",
                (result, index) -> {
                    try {
                        byte[] raw = result.getBytes("record_bytes");
                        long byteLength = result.getLong("byte_length");
                        String digest = result.getString("record_digest");
                        if (raw == null) {
                            if (objects == null) {
                                throw JournalStoreRows.journalCorrupt();
                            }
                            raw = new JdbcJournalPacks(jdbc, objects, null).resolveBytes(
                                    head.tenantId(), head.sessionId(), candidate.revision(),
                                    digest, byteLength);
                        }
                        if (raw == null || raw.length != byteLength
                                || !JournalStoreRows.sha256(raw).equals(digest)) {
                            throw JournalStoreRows.journalCorrupt();
                        }
                        String first = new String(raw, StandardCharsets.UTF_8).split("\n", 2)[0];
                        JsonNode event = JournalStoreRows.TERMINAL_JSON.readTree(first)
                                .path("managedSession");
                        JsonNode payload = event.path("payload");
                        if (!"activation.changed".equals(event.path("kind").asText())
                                || !"active".equals(payload.path("phase").asText())) {
                            throw JournalStoreRows.journalCorrupt();
                        }
                        long renewal = payload.path("renewalSeq").asLong(0);
                        long until = payload.path("expiresAt").asLong(-1);
                        return buildLeaseRow(head, candidate.revision(),
                                payload.path("activationId").textValue(),
                                payload.path("epoch").asLong(),
                                payload.path("workerId").textValue(),
                                renewal, until,
                                candidate.savedUntil(), candidate.savedRenewal());
                    } catch (IOException error) {
                        throw JournalStoreRows.journalCorrupt();
                    }
                }, head.tenantId(), head.sessionId(), candidate.revision());
        if (rows.size() != 1) {
            throw JournalStoreRows.journalCorrupt();
        }
        return rows.getFirst();
    }

    private static JournalStoreRows.ActivationLeaseRow buildLeaseRow(
            JournalStoreRows.HeadRow head, long revision, String activationId, long epoch,
            String workerId, long renewal, long until, Long savedUntil, Long savedRenewal) {
        if ((savedUntil == null) != (savedRenewal == null)
                || savedUntil != null && (savedUntil < until || savedRenewal <= renewal
                        || savedRenewal > ManagedSessionStoreModels.MAX_SAFE_COUNTER)) {
            throw JournalStoreRows.journalCorrupt();
        }
        var lease = new ManagedSessionStoreModels.ActivationLease(
                activationId, epoch,
                savedRenewal == null ? renewal : savedRenewal,
                savedUntil == null ? until : savedUntil);
        if (!Objects.equals(head.activationId(), lease.activationId())
                || !Objects.equals(head.activationEventEpoch(), lease.epoch())
                || !Objects.equals(head.activationExpiresAt(), lease.expiresAt())) {
            throw JournalStoreRows.journalCorrupt();
        }
        return new JournalStoreRows.ActivationLeaseRow(revision, workerId, lease);
    }
}
