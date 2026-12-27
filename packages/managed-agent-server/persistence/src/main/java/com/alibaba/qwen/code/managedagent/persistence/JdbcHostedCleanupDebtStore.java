package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.HostedCleanupDebtStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Lists the cleanup debts no live Turn can discharge.
 *
 * <p>A {@code HOSTED_CLEANUP} row in {@code ma_resource_ref} is the durable
 * owed projection; its descriptor names the Turn whose original Runtime still
 * needs a confirmed release. A Session with an active Turn is skipped: that
 * Turn's driver still owns the debt, and a cleanup-only load there would race
 * the live Turn for the Session's writer lease.
 *
 * <p>The scan is keyset-paginated over the raw rows. The cursor advances past
 * every row it reads, including ones whose descriptor is unreadable, so a
 * stuck prefix cannot wedge the page and starve later debts; the caller wraps
 * the cursor back to the start once a page comes up short.
 */
@Component
public class JdbcHostedCleanupDebtStore implements HostedCleanupDebtStore {
    private static final Logger LOG = LoggerFactory.getLogger(JdbcHostedCleanupDebtStore.class);

    private static final String OWED =
            "SELECT r.tenant_id, r.workspace_id, r.session_id, r.owner_ref, r.gmt_create,"
                    + " m.inline_bytes FROM ma_resource_ref r JOIN ma_resource m"
                    + " ON m.tenant_id = r.tenant_id AND m.session_id = r.session_id"
                    + " AND m.resource_id = r.resource_id"
                    + " WHERE r.owner_kind = 'HOSTED_CLEANUP' AND m.state = 'REFERENCED'"
                    + " AND m.storage_kind = 'MYSQL_INLINE' AND r.workspace_id IS NOT NULL"
                    + " AND (r.gmt_create > ? OR (r.gmt_create = ? AND r.owner_ref > ?))"
                    + " AND NOT EXISTS (SELECT 1 FROM ma_turn t WHERE t.tenant_id = r.tenant_id"
                    + " AND t.session_id = r.session_id"
                    + " AND t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING'))"
                    // A seal that certified this debt as a background hold owns
                    // its discharge: the drain-only wake settles it, so a
                    // cleanup-only load here would only race that wake. A seal
                    // that parked a Turn owns that Turn's own debt the same way:
                    // the resumed Turn releases it when it settles, and a load
                    // here would only reopen the park.
                    + " AND NOT EXISTS (SELECT 1 FROM ma_session_head h"
                    + " WHERE h.head_kind = 'MANAGED_SESSION' AND h.tenant_id = r.tenant_id"
                    + " AND h.session_id = r.session_id AND h.state = 'SEALED'"
                    + " AND (h.wake_seal_background = 1 OR h.wake_seal_parked_prompt_id IS NOT NULL)"
                    + " AND h.wake_seal_revision = h.journal_revision)"
                    + " AND NOT EXISTS (SELECT 1 FROM ma_hosted_cleanup_retry c"
                    + " WHERE c.tenant_id = r.tenant_id AND c.owner_ref = r.owner_ref"
                    + " AND c.claim_lease_until > " + ManagedSchemaTime.SQL_NOW + ")"
                    + " ORDER BY r.gmt_create, r.owner_ref LIMIT ?";

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final Set<String> warned = ConcurrentHashMap.newKeySet();

    public JdbcHostedCleanupDebtStore(JdbcTemplate jdbc) {
        this(jdbc, new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
    }

    @Autowired
    public JdbcHostedCleanupDebtStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager != null
                ? manager : new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
    }

    public ScanPage findOwed(int limit, long afterCreate, String afterOwnerKey) {
        List<Map<String, Object>> rows =
                jdbc.queryForList(OWED, afterCreate, afterCreate,
                        ManagedSchemaKeys.identity(afterOwnerKey), limit);
        List<CleanupDebt> debts = new ArrayList<>();
        long nextCreate = afterCreate;
        String nextOwnerKey = afterOwnerKey;
        for (var row : rows) {
            nextCreate = ((Number) row.get("gmt_create")).longValue();
            nextOwnerKey = text(row.get("owner_ref"));
            String tenant = text(row.get("tenant_id"));
            String workspace = text(row.get("workspace_id"));
            String session = text(row.get("session_id"));
            Object inline = row.get("inline_bytes");
            String promptId = promptId(tenant, workspace, session, nextOwnerKey,
                    inline instanceof byte[] bytes ? bytes : null);
            if (promptId != null) {
                debts.add(new CleanupDebt(tenant, workspace, session, nextOwnerKey, promptId));
            }
        }
        return new ScanPage(debts, nextCreate, nextOwnerKey, rows.size() < limit);
    }

    @Override
    public boolean claim(CleanupDebt debt, long leaseMillis) {
        byte[] ownerRef = ManagedSchemaKeys.identity(debt.ownerKey());
        return Boolean.TRUE.equals(transactions.execute(status -> {
            // Probe without locks first so concurrent cold-start claimants use INSERT IGNORE
            // without taking gap locks or upgrading an INSERT IGNORE S-lock to an X-lock.
            var existing = jdbc.query("SELECT claim_lease_until, " + ManagedSchemaTime.SQL_NOW
                            + " FROM ma_hosted_cleanup_retry WHERE tenant_id = ? AND owner_ref = ?",
                    (row, index) -> new long[] {row.getLong(1), row.getLong(2)},
                    debt.tenantId(), ownerRef);
            if (existing.isEmpty()) {
                int inserted = jdbc.update("INSERT IGNORE INTO ma_hosted_cleanup_retry"
                                + " (tenant_id, session_id, owner_ref, claim_lease_until, failure_count,"
                                + " gmt_create, gmt_modified) VALUES (?, ?, ?, "
                                + ManagedSchemaTime.SQL_NOW + " + ?, 0, "
                                + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                        debt.tenantId(), debt.sessionId(), ownerRef, leaseMillis);
                return inserted == 1;
            }
            long[] lease = existing.getFirst();
            if (lease[0] > lease[1]) {
                return false;
            }
            return jdbc.update("UPDATE ma_hosted_cleanup_retry SET session_id = ?,"
                            + " claim_lease_until = " + ManagedSchemaTime.SQL_NOW + " + ?,"
                            + " gmt_modified = " + ManagedSchemaTime.SQL_NOW
                            + " WHERE tenant_id = ? AND owner_ref = ?"
                            + " AND claim_lease_until <= " + ManagedSchemaTime.SQL_NOW,
                    debt.sessionId(), leaseMillis, debt.tenantId(), ownerRef) == 1;
        }));
    }

    @Override
    public void recordAccepted(CleanupDebt debt, long delayMillis) {
        byte[] ownerRef = ManagedSchemaKeys.identity(debt.ownerKey());
        transactions.executeWithoutResult(status -> jdbc.update(
                "UPDATE ma_hosted_cleanup_retry SET claim_lease_until = " + ManagedSchemaTime.SQL_NOW + " + ?,"
                        + " failure_count = 0, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                        + " WHERE tenant_id = ? AND owner_ref = ?",
                delayMillis, debt.tenantId(), ownerRef));
    }

    @Override
    public int recordFailure(CleanupDebt debt, long initialDelayMillis, long maxDelayMillis) {
        byte[] ownerRef = ManagedSchemaKeys.identity(debt.ownerKey());
        Integer recorded = transactions.execute(status -> {
            var rows = jdbc.queryForList("SELECT failure_count FROM ma_hosted_cleanup_retry"
                            + " WHERE tenant_id = ? AND owner_ref = ? FOR UPDATE",
                    Integer.class, debt.tenantId(), ownerRef);
            if (rows.isEmpty()) {
                return 0;
            }
            int failures = Math.min(rows.getFirst() + 1, 8);
            long delay = Math.min(maxDelayMillis,
                    initialDelayMillis << Math.min(failures - 1, 5));
            jdbc.update("UPDATE ma_hosted_cleanup_retry SET failure_count = ?,"
                            + " claim_lease_until = " + ManagedSchemaTime.SQL_NOW + " + ?,"
                            + " gmt_modified = " + ManagedSchemaTime.SQL_NOW
                            + " WHERE tenant_id = ? AND owner_ref = ?",
                    failures, delay, debt.tenantId(), ownerRef);
            return failures;
        });
        return recorded == null ? 0 : recorded;
    }

    /**
     * The descriptor is the only durable place naming the owed Turn. A readable
     * but foreign descriptor is not this Session's debt, and an unreadable one
     * must not erase it: both keep the projection untouched and leave the debt
     * for an operator.
     */
    private String promptId(String tenant, String workspace, String session,
            String owner, byte[] bytes) {
        JsonNode body = bytes == null ? null
                : ManagedExtensionRecordStore.parse(new String(bytes, StandardCharsets.UTF_8));
        JsonNode key = body == null ? null : body.path("sessionKey");
        String promptId = body == null ? null : body.path("promptId").asText(null);
        if (body == null || body.path("v").asInt() != 1 || promptId == null || key == null
                || !tenant.equals(key.path("tenantId").asText())
                || !workspace.equals(key.path("workspaceId").asText())
                || !session.equals(key.path("sessionId").asText())) {
            // The debt is unreadable, not gone: the scan will see it again on
            // every cycle, so name it once per process instead of per scan.
            String warnedKey = tenant + "\n" + owner;
            if (warned.size() < 1024 && warned.add(warnedKey)) {
                LOG.warn("Hosted cleanup debt has an unreadable descriptor tenant={}"
                        + " session={} owner={}", tenant, session, owner);
            }
            return null;
        }
        return promptId;
    }

    private static String text(Object value) {
        return value == null ? null : value instanceof byte[] bytes
                ? new String(bytes, StandardCharsets.UTF_8)
                : value.toString();
    }
}
