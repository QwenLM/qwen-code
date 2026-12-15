package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;
import java.util.Objects;

/**
 * The authoritative ownership record of a non-Workspace Session. The row is
 * written in the same transaction as the Session, receipt and creation
 * event, and is immutable for the lifetime of that Session.
 */
public final class ManagedSessionPrincipal {
    /** The only row layout this build writes or trusts. */
    public static final int VERSION = 1;

    private ManagedSessionPrincipal() {
    }

    /** The durable ownership row of one Session. */
    public record Row(int version, String userId, boolean actorPresent,
            String actorSubjectId) {
    }

    /** Writes the version-1 ownership row; rolls back with the creating tx. */
    public static void insert(JdbcTemplate jdbc, String tenantId,
            String sessionId, SessionPrincipal principal, long now) {
        Objects.requireNonNull(principal, "principal");
        jdbc.update("INSERT INTO ma_session_principal (tenant_id, session_id,"
                        + " version, user_id, is_actor_present,"
                        + " actor_subject_id, gmt_create)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?)",
                tenantId, sessionId, VERSION, principal.userId(),
                principal.actorPresent() ? 1 : 0, principal.actorSubjectId(),
                now);
    }

    /** The ownership row of the Session, or null when none was written. */
    public static Row find(JdbcTemplate jdbc, String tenantId,
            String sessionId) {
        List<Row> rows = jdbc.query(
                "SELECT version, user_id, is_actor_present, actor_subject_id"
                        + " FROM ma_session_principal WHERE tenant_id = ?"
                        + " AND session_id = ?",
                (result, index) -> new Row(result.getInt(1),
                        result.getString(2), result.getInt(3) != 0,
                        result.getString(4)),
                tenantId, sessionId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /**
     * Whether the row names exactly this principal. Present vs absent actor
     * state is compared separately from the subject value, and a legacy
     * Session without a row never matches.
     */
    public static boolean matches(Row row, SessionPrincipal principal) {
        return row != null && principal != null && row.version() == VERSION
                && row.userId().equals(principal.userId())
                && row.actorPresent() == principal.actorPresent()
                && Objects.equals(row.actorSubjectId(),
                        principal.actorSubjectId());
    }

    /**
     * The receipt stamp for an unbound Session. It carries the full
     * principal rather than the two-member Workspace actor key, which
     * cannot represent the business actor distinction.
     */
    public static byte[] actorKey(SessionPrincipal principal) {
        if (principal == null) {
            // An anonymous caller admitted to a legacy no-row Session stamps
            // the unattributed marker — the same empty key an actorless create
            // writes — rather than a structured principal key.
            return new byte[0];
        }
        return principal.receiptActorKey();
    }

    /**
     * Whether the principal owns the unbound Session exactly: tenant, user
     * and actor presence plus subject. A legacy Session without an
     * ownership row never matches.
     */
    public static boolean owns(JdbcTemplate jdbc, String tenantId,
            String sessionId, SessionPrincipal principal) {
        return principal != null && principal.tenantId().equals(tenantId)
                && matches(find(jdbc, tenantId, sessionId), principal);
    }

    /** The enforcing twin of {@link #owns}: a miss answers 404. */
    public static void requireOwnership(JdbcTemplate jdbc, String tenantId,
            String sessionId, SessionPrincipal principal) {
        if (!owns(jdbc, tenantId, sessionId, principal)) {
            throw new ManagedAgentException(404,
                    "session_not_found", "The Session was not found.");
        }
    }

    /**
     * Whether the recorded ownership row, when one exists, names this
     * principal. A row-less legacy Session stays open — its caller's read
     * gate already admitted it tenant-wide — and so does the raw-actor path,
     * which that gate authorised without a principal. Callers use this to
     * keep an admission decision on the same identity granularity as the row.
     */
    public static boolean permits(JdbcTemplate jdbc, String tenantId,
            String sessionId, SessionPrincipal principal) {
        if (principal == null) {
            return true;
        }
        AuthorityRow authority = fetchAuthority(jdbc, tenantId, sessionId);
        if (authority == null) {
            return true;
        }
        return authority.row() == null
                ? authority.principalCreated() == 0
                : matches(authority.row(), principal);
    }

    /**
     * Raw-actor twin of {@link #permits}: a present row only admits an
     * actor-absent row matching {@code actorId}; a row-less Session is open
     * unless marked as principal-created.
     */
    public static boolean permitsRawActor(JdbcTemplate jdbc, String tenantId,
            String sessionId, String actorId) {
        AuthorityRow authority = fetchAuthority(jdbc, tenantId, sessionId);
        if (authority == null) {
            return true;
        }
        Row row = authority.row();
        if (row != null) {
            return row.version() == VERSION && !row.actorPresent()
                    && Objects.equals(row.userId(), actorId);
        }
        return authority.principalCreated() == 0;
    }

    /**
     * The unified write authority over an unbound Session; identical to the
     * read authority. A legacy Session has no per-actor mutation gate, so the
     * row — when present — is the only authority that distinguishes callers.
     */
    public static void requireAuthority(JdbcTemplate jdbc, String tenantId,
            String sessionId, SessionPrincipal principal) {
        requireReadAuthority(jdbc, tenantId, sessionId, principal);
    }

    /** The raw-actor twin of {@link #requireAuthority} (R11-3/R11-4). */
    public static void requireAuthority(JdbcTemplate jdbc, String tenantId,
            String sessionId, String actorId) {
        requireReadAuthority(jdbc, tenantId, sessionId, actorId);
    }

    /**
     * The unified authority over an unbound Session. A present ownership row
     * is the sole authority: deleting it revokes access even for the creator,
     * and an anonymous caller never matches a row. A legacy Session that never
     * wrote a row stays tenant-wide — anonymous callers included — so its
     * action gate, where one exists, refuses a foreign actor; a principal-
     * created Session whose row was deleted is invisible, its structured
     * creation receipt marking it past deletion.
     */
    public static void requireReadAuthority(JdbcTemplate jdbc, String tenantId,
            String sessionId, SessionPrincipal principal) {
        if (principal != null && !principal.tenantId().equals(tenantId)) {
            throw new ManagedAgentException(404,
                    "session_not_found", "The Session was not found.");
        }
        AuthorityRow authority = fetchAuthority(jdbc, tenantId, sessionId);
        if (authority == null) {
            return;
        }
        requireFetched(tenantId, authority.row(), authority.principalCreated(),
                principal);
    }

    /**
     * The raw-actor twin of {@link #requireReadAuthority} (R7-1): the caller is
     * the filter-admitted actor string, bounded in code points rather than by
     * the principal's byte budget. Construction of a principal is deferred
     * until a row actually has to be matched, and only a row recorded without
     * an actor present can name a raw actor.
     */
    public static void requireReadAuthority(JdbcTemplate jdbc, String tenantId,
            String sessionId, String actorId) {
        AuthorityRow authority = fetchAuthority(jdbc, tenantId, sessionId);
        if (authority == null) {
            return;
        }
        requireFetchedRawActor(authority.row(), authority.principalCreated(),
                actorId);
    }

    private static AuthorityRow fetchAuthority(JdbcTemplate jdbc,
            String tenantId, String sessionId) {
        // One statement for the whole authority question: a present ownership
        // row is the sole authority, so skip the receipt check entirely when
        // p.version is present and short-circuit with EXISTS otherwise.
        List<AuthorityRow> rows = jdbc.query(
                "SELECT p.version, p.user_id, p.is_actor_present,"
                        + " p.actor_subject_id,"
                        + " CASE WHEN p.version IS NOT NULL THEN 0"
                        + " WHEN EXISTS (SELECT 1 FROM ma_request_receipt r"
                        + " WHERE r.namespace = 'SESSION_COMMAND'"
                        + " AND r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.operation = 'CREATE_SESSION'"
                        + " AND r.actor_id IS NOT NULL"
                        + " AND LENGTH(r.actor_id) > 0"
                        + " AND (ms.creator_actor_key IS NULL"
                        + " OR r.actor_id <> ms.creator_actor_key))"
                        + " THEN 1 ELSE 0 END"
                        + " FROM ma_session ms LEFT JOIN ma_session_principal p"
                        + " ON p.tenant_id = ms.tenant_id AND"
                        + " p.session_id = ms.session_id"
                        + " WHERE ms.tenant_id = ? AND ms.session_id = ?",
                (result, index) -> new AuthorityRow(
                        result.getObject(1) == null ? null
                                : new Row(result.getInt(1),
                                        result.getString(2),
                                        result.getInt(3) != 0,
                                        result.getString(4)),
                        result.getInt(5)),
                tenantId, sessionId, tenantId, sessionId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private static void requireFetchedRawActor(Row row, int principalCreated,
            String actorId) {
        if (row != null) {
            // A raw actor carries no encoded subject, so it can only name a row
            // written without an actor present.
            if (row.version() != VERSION || row.actorPresent()
                    || !Objects.equals(row.userId(), actorId)) {
                throw new ManagedAgentException(404,
                        "session_not_found", "The Session was not found.");
            }
            return;
        }
        if (principalCreated != 0) {
            throw new ManagedAgentException(404,
                    "session_not_found", "The Session was not found.");
        }
    }

    private static void requireFetched(String tenantId, Row row,
            int principalCreated, SessionPrincipal principal) {
        if (row != null) {
            if (!matches(row, principal)) {
                throw new ManagedAgentException(404,
                        "session_not_found", "The Session was not found.");
            }
            return;
        }
        if (principalCreated != 0) {
            throw new ManagedAgentException(404,
                    "session_not_found", "The Session was not found.");
        }
    }

    private record AuthorityRow(Row row, int principalCreated) {
    }

    /**
     * A principal may only act inside its own tenant; a cross-tenant or
     * missing principal answers the same 404 as a missing Session.
     */
    public static void requireTenant(String tenantId,
            SessionPrincipal principal) {
        if (principal == null || !principal.tenantId().equals(tenantId)) {
            throw new ManagedAgentException(404, "session_not_found",
                    "The Session was not found.");
        }
    }
}
