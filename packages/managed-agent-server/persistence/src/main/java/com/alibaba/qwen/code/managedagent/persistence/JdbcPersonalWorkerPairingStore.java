package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingSession;
import com.alibaba.qwen.code.managedagent.repository.PersonalWorkerPairingRepository;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;

@Repository
@Transactional(transactionManager = "managedAgentTransactionManager")
public class JdbcPersonalWorkerPairingStore implements PersonalWorkerPairingRepository {
    private static final String COLUMNS =
            "pairing_id,kind,device_code_hash,user_code_hash,tenant_id,actor_id,"
                    + "display_name,platform,client_version,protocol_version,state,"
                    + "node_id,attempt_count,expires_at,gmt_create,gmt_modified";

    private static final RowMapper<PairingSession> MAPPER = JdbcPersonalWorkerPairingStore::mapRow;

    private final JdbcTemplate jdbc;

    public JdbcPersonalWorkerPairingStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public void insert(PairingSession session) {
        jdbc.update(
                "INSERT INTO ma_personal_worker_pairing ("
                        + COLUMNS
                        + ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                session.pairingId(),
                session.kind(),
                session.deviceCodeHash(),
                session.userCodeHash(),
                session.tenantId(),
                session.actorId(),
                session.displayName(),
                session.platform(),
                session.clientVersion(),
                session.protocolVersion(),
                session.state(),
                session.nodeId(),
                session.attemptCount(),
                session.expiresAt(),
                session.createdAt(),
                session.modifiedAt());
    }

    @Override
    public PairingSession findByDeviceCodeHash(String deviceCodeHash) {
        List<PairingSession> rows =
                jdbc.query(
                        "SELECT "
                                + COLUMNS
                                + " FROM ma_personal_worker_pairing"
                                + " WHERE device_code_hash=?",
                        MAPPER,
                        deviceCodeHash);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Override
    public PairingSession findPendingByUserCodeHash(String userCodeHash) {
        List<PairingSession> rows =
                jdbc.query(
                        "SELECT "
                                + COLUMNS
                                + " FROM ma_personal_worker_pairing"
                                + " WHERE state=? AND user_code_hash=?",
                        MAPPER,
                        PersonalWorkerModels.PAIRING_PENDING,
                        userCodeHash);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Override
    public boolean approveByUserCodeHash(
            String userCodeHash,
            String tenantId,
            String actorId,
            String displayNameOverride,
            long now) {
        if (displayNameOverride != null && !displayNameOverride.isBlank()) {
            return jdbc.update(
                            "UPDATE ma_personal_worker_pairing SET state=?, tenant_id=?,"
                                    + " actor_id=?, display_name=?, gmt_modified=?"
                                    + " WHERE state=? AND kind=? AND user_code_hash=?"
                                    + " AND expires_at>?",
                            PersonalWorkerModels.PAIRING_APPROVED,
                            tenantId,
                            actorId,
                            displayNameOverride,
                            now,
                            PersonalWorkerModels.PAIRING_PENDING,
                            PersonalWorkerModels.PAIRING_DEVICE_CODE,
                            userCodeHash,
                            now)
                    > 0;
        }
        return jdbc.update(
                        "UPDATE ma_personal_worker_pairing SET state=?, tenant_id=?,"
                                + " actor_id=?, gmt_modified=?"
                                + " WHERE state=? AND kind=? AND user_code_hash=?"
                                + " AND expires_at>?",
                        PersonalWorkerModels.PAIRING_APPROVED,
                        tenantId,
                        actorId,
                        now,
                        PersonalWorkerModels.PAIRING_PENDING,
                        PersonalWorkerModels.PAIRING_DEVICE_CODE,
                        userCodeHash,
                        now)
                > 0;
    }

    @Override
    public boolean denyByUserCodeHash(String userCodeHash, long now) {
        return jdbc.update(
                        "UPDATE ma_personal_worker_pairing SET state=?, gmt_modified=?"
                                + " WHERE state=? AND kind=? AND user_code_hash=?",
                        PersonalWorkerModels.PAIRING_DENIED,
                        now,
                        PersonalWorkerModels.PAIRING_PENDING,
                        PersonalWorkerModels.PAIRING_DEVICE_CODE,
                        userCodeHash)
                > 0;
    }

    @Override
    public PairingSession consumeApprovedByDeviceCodeHash(
            String deviceCodeHash, String expectedKind, String nodeId, long now) {
        List<PairingSession> locked =
                jdbc.query(
                        "SELECT "
                                + COLUMNS
                                + " FROM ma_personal_worker_pairing"
                                + " WHERE device_code_hash=? FOR UPDATE",
                        MAPPER,
                        deviceCodeHash);
        if (locked.isEmpty()) {
            return null;
        }
        PairingSession session = locked.getFirst();
        if (!expectedKind.equals(session.kind())
                || !PersonalWorkerModels.PAIRING_APPROVED.equals(session.state())
                || session.expiresAt() <= now) {
            return null;
        }
        int updated =
                jdbc.update(
                        "UPDATE ma_personal_worker_pairing SET state=?, node_id=?, gmt_modified=?"
                                + " WHERE pairing_id=? AND state=?",
                        PersonalWorkerModels.PAIRING_CONSUMED,
                        nodeId,
                        now,
                        session.pairingId(),
                        PersonalWorkerModels.PAIRING_APPROVED);
        if (updated == 0) {
            return null;
        }
        return new PairingSession(
                session.pairingId(),
                session.kind(),
                session.deviceCodeHash(),
                session.userCodeHash(),
                session.tenantId(),
                session.actorId(),
                session.displayName(),
                session.platform(),
                session.clientVersion(),
                session.protocolVersion(),
                PersonalWorkerModels.PAIRING_CONSUMED,
                nodeId,
                session.attemptCount(),
                session.expiresAt(),
                session.createdAt(),
                now);
    }

    @Override
    public int incrementAttempt(String pairingId, long now) {
        return jdbc.update(
                "UPDATE ma_personal_worker_pairing SET attempt_count=attempt_count+1,"
                        + " gmt_modified=? WHERE pairing_id=?",
                now,
                pairingId);
    }

    @Override
    public int countActivePending(long now) {
        Integer count =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_personal_worker_pairing"
                                + " WHERE state=? AND expires_at>?",
                        Integer.class,
                        PersonalWorkerModels.PAIRING_PENDING,
                        now);
        return count == null ? 0 : count;
    }

    @Override
    public int expireStale(long now) {
        return jdbc.update(
                "UPDATE ma_personal_worker_pairing SET state=?, gmt_modified=?"
                        + " WHERE state IN (?,?) AND expires_at<=?",
                PersonalWorkerModels.PAIRING_EXPIRED,
                now,
                PersonalWorkerModels.PAIRING_PENDING,
                PersonalWorkerModels.PAIRING_APPROVED,
                now);
    }

    @Override
    public int deleteTerminatedBefore(long cutoffMillis, int limit) {
        int capped = Math.max(1, Math.min(limit, 500));
        List<Long> ids =
                jdbc.queryForList(
                        "SELECT id FROM ma_personal_worker_pairing"
                                + " WHERE state IN (?,?,?) AND gmt_modified<=?"
                                + " ORDER BY id ASC LIMIT "
                                + capped,
                        Long.class,
                        PersonalWorkerModels.PAIRING_EXPIRED,
                        PersonalWorkerModels.PAIRING_DENIED,
                        PersonalWorkerModels.PAIRING_CONSUMED,
                        cutoffMillis);
        if (ids.isEmpty()) {
            return 0;
        }
        String placeholders =
                String.join(",", java.util.Collections.nCopies(ids.size(), "?"));
        return jdbc.update(
                "DELETE FROM ma_personal_worker_pairing WHERE id IN (" + placeholders + ")",
                ids.toArray());
    }

    private static PairingSession mapRow(ResultSet rs, int rowNum) throws SQLException {
        return new PairingSession(
                rs.getString("pairing_id"),
                rs.getString("kind"),
                rs.getString("device_code_hash"),
                rs.getString("user_code_hash"),
                rs.getString("tenant_id"),
                rs.getString("actor_id"),
                rs.getString("display_name"),
                rs.getString("platform"),
                rs.getString("client_version"),
                rs.getInt("protocol_version"),
                rs.getString("state"),
                rs.getString("node_id"),
                rs.getInt("attempt_count"),
                rs.getLong("expires_at"),
                rs.getLong("gmt_create"),
                rs.getLong("gmt_modified"));
    }
}
