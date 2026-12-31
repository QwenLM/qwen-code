package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.apache.commons.lang3.StringUtils;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

/** Cold consumption only. No release path, including after failed startup. */
final class CloneOwnership {
    private static final String NOW = ManagedSchemaTime.SQL_NOW;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;

    CloneOwnership(JdbcTemplate jdbc, DataSourceTransactionManager manager) {
        if (jdbc.getDataSource() == null || jdbc.getDataSource() != manager.getDataSource()) {
            throw new IllegalArgumentException("Clone ownership requires one managed data source");
        }
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.transaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        this.transaction.setTimeout(30);
    }

    static String approval(long predecessor, long generation, String instance, String digest) {
        return ManagedSchemaKeys.key("clone-approval-v1", Long.toString(predecessor),
                Long.toString(generation), instance, digest);
    }

    boolean consume(long generation, String instance, String digest) {
        return consume(generation, instance, digest, null);
    }

    boolean consume(long generation, String instance, String digest, CloneColdDrain.Clearance clearance) {
        if (TransactionSynchronizationManager.isActualTransactionActive() || generation <= 0
                || StringUtils.isBlank(instance) || instance.length() > 256
                || digest == null || !digest.matches("[0-9a-f]{64}")) {
            return false;
        }
        byte[] identity = ManagedSchemaKeys.identity(instance);
        if (identity.length > 256) {
            return false;
        }
        try {
            return Boolean.TRUE.equals(transaction.execute(status -> {
                var gate = jdbc.queryForObject("SELECT generation, approved_digest FROM ma_clone_gate"
                                + " WHERE domain_id=1 FOR UPDATE",
                        (row, index) -> new Gate(row.getLong(1), row.getString(2)));
                if (gate == null || gate.generation() < 0 || generation <= gate.generation()
                        || !Long.valueOf(gate.generation()).equals(jdbc.queryForObject(
                                "SELECT COALESCE(MAX(generation),0) FROM ma_clone_claim", Long.class))) {
                    return false;
                }
                String permit = approval(gate.generation(), generation, instance, digest);
                if (clearance != null) {
                    if (gate.approved() != null || gate.generation() != clearance.previous().generation()
                            || !clearance.successor().equals(new CloneColdDrain.Claim(generation, instance, digest))) {
                        return false;
                    }
                    CloneColdDrain.reconcile(jdbc, transaction.getTransactionManager(), gate.generation(), clearance);
                    if (jdbc.update("UPDATE ma_clone_gate SET approved_digest=? WHERE domain_id=1"
                            + " AND generation=? AND approved_digest IS NULL", permit, gate.generation()) != 1) {
                        throw new IllegalStateException("Clone approval failed");
                    }
                } else if (!permit.equals(gate.approved())) {
                    return false;
                }
                if (jdbc.update("INSERT INTO ma_clone_claim (generation,instance_id,inventory_digest,"
                                + "gmt_create,gmt_modified) VALUES (?,?,?," + NOW + "," + NOW + ")",
                        generation, identity, digest) != 1
                        || jdbc.update("UPDATE ma_clone_gate SET generation=?,approved_digest=NULL,gmt_modified="
                                + NOW + " WHERE domain_id=1 AND generation=? AND approved_digest=?",
                        generation, gate.generation(), permit) != 1) {
                    throw new IllegalStateException("Clone ownership transition failed");
                }
                return true;
            }));
        } catch (DuplicateKeyException replay) {
            return false;
        }
    }

    private record Gate(long generation, String approved) {}
}
