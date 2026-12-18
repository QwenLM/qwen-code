package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.security.SecureRandom;
import java.time.Duration;
import java.util.Base64;
import java.util.List;

/**
 * Short-lived, single-use tickets that carry an authenticated tenant/actor
 * identity from an authenticated HTTP request to the {@code GET /acp}
 * WebSocket upgrade. Browsers cannot set custom authentication headers on a
 * WebSocket, so the caller mints a ticket on the authenticated WebShell
 * surface and offers it as the {@code qwen-bearer.<ticket>} subprotocol.
 *
 * <p>Tickets live in SQL by SHA-256 hash only so upgrades may reach any
 * control-plane replica, expire under the database clock, and are consumed
 * atomically on first use.
 */
@Component
public final class AcpTicketStore {
    /** A ticket lives only long enough to complete one upgrade. */
    static final Duration TTL = Duration.ofSeconds(30);
    /** Bounds the table even if callers mint tickets without upgrading. */
    static final int MAX_LIVE_TICKETS = 1024;
    /** Per-tenant share of the budget so one tenant cannot starve others. */
    static final int MAX_LIVE_TICKETS_PER_TENANT = 256;
    private static final int MAX_TICKET_LENGTH = 128;
    private static final String NOW = ManagedSchemaTime.SQL_NOW;

    /** The tenant/actor admission a ticket carries to the ACP WS upgrade. */
    public record Admission(String tenantId, String actorId) {
    }

    private final JdbcTemplate jdbc;
    private final SecureRandom random = new SecureRandom();

    public AcpTicketStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    /** Mints a single-use ACP upgrade ticket for an authenticated actor. */
    public String issue(String tenantId, String actorId) {
        jdbc.update("DELETE FROM ma_acp_ticket WHERE expires_at <= " + NOW);
        long[] live = jdbc.queryForObject("SELECT COUNT(*),"
                        + " COALESCE(SUM(CASE WHEN tenant_id = ? THEN 1 ELSE 0 END), 0)"
                        + " FROM ma_acp_ticket WHERE expires_at > " + NOW,
                (row, index) -> new long[] {row.getLong(1), row.getLong(2)},
                tenantId);
        long total = live == null ? 0L : live[0];
        long tenantCount = live == null ? 0L : live[1];
        if (total >= MAX_LIVE_TICKETS) {
            throw new ManagedAgentException(503, "acp_ticket_capacity",
                    "Too many live ACP tickets; retry shortly.");
        }
        if (tenantCount >= MAX_LIVE_TICKETS_PER_TENANT) {
            throw new ManagedAgentException(503, "acp_ticket_capacity",
                    "Too many live ACP tickets for this tenant; retry shortly.");
        }
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String ticket = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        jdbc.update("INSERT INTO ma_acp_ticket (ticket_hash, tenant_id, actor_id,"
                        + " expires_at, gmt_create)"
                        + " VALUES (?, ?, ?, " + NOW + " + ?, " + NOW + ")",
                DigestUtils.sha256Hex(ticket), tenantId, actorId, TTL.toMillis());
        return ticket;
    }

    /** Consumes a ticket once; returns null when unknown, expired or already used. */
    public Admission consume(String ticket) {
        if (ticket == null || ticket.isEmpty() || ticket.length() > MAX_TICKET_LENGTH) {
            return null;
        }
        String hash = DigestUtils.sha256Hex(ticket);
        List<Admission> found = jdbc.query("SELECT tenant_id, actor_id FROM ma_acp_ticket"
                        + " WHERE ticket_hash = ?",
                (row, index) -> new Admission(row.getString(1), row.getString(2)),
                hash);
        if (found.isEmpty()) {
            return null;
        }
        int consumed = jdbc.update("DELETE FROM ma_acp_ticket WHERE ticket_hash = ?"
                + " AND expires_at > " + NOW, hash);
        return consumed == 1 ? found.getFirst() : null;
    }
}
