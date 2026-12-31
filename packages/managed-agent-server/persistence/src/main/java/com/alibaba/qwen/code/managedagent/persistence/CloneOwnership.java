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
                        || !approval(gate.generation(), generation, instance, digest).equals(gate.approved())
                        || !Long.valueOf(gate.generation()).equals(jdbc.queryForObject(
                                "SELECT COALESCE(MAX(generation),0) FROM ma_clone_claim", Long.class))) {
                    return false;
                }
                if (jdbc.update("INSERT INTO ma_clone_claim (generation,instance_id,inventory_digest,"
                                + "gmt_create,gmt_modified) VALUES (?,?,?," + NOW + "," + NOW + ")",
                        generation, identity, digest) != 1
                        || jdbc.update("UPDATE ma_clone_gate SET generation=?,approved_digest=NULL,gmt_modified="
                                + NOW + " WHERE domain_id=1 AND generation=? AND approved_digest=?",
                        generation, gate.generation(), gate.approved()) != 1) {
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
