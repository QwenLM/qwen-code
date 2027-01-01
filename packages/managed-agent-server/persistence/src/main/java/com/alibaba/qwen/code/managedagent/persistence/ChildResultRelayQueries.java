package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;

/** The child result relay's discovery SQL, split from the store's execution logic. */
final class ChildResultRelayQueries {
    private ChildResultRelayQueries() { }

    /**
     * The child Session kinds — the {@code task_kind} values the relay
     * discovery page and the close cascade both act on (#13803): one SQL
     * list, so a third kind joins both queries or neither.
     */
    static final String CHILD_SESSION_KINDS_SQL =
            "('child_agent', 'workflow')";

    private static final String CHILD_COLUMNS = "r.tenant_id, r.session_id, r.record_id, r.revision,"
            + " r.delivery_state, r.record_resource_id";
    private static final String CHILD_WITHOUT_CLOSE = " AND r.task_kind IN " + CHILD_SESSION_KINDS_SQL
            + " AND NOT EXISTS (SELECT 1 FROM ma_operation c WHERE c.tenant_id = r.tenant_id AND c.session_id = r.session_id"
            + " AND c.operation_id = r.record_id AND c.operation_kind = 'CHILD_SESSION_CLOSE')";

    // delivery_state is null on the shell kind, and the relay drives the
    // two child Session kinds (`child_agent` and `workflow`, the latter
    // since the workflow runtime slice of #13803); the ledger join drops
    // every row whose classification is terminal (delivered, orphaned or
    // given up), because the bounded discovery set is for work still
    // owed — accumulated terminal rows would otherwise starve the
    // fleet-wide scan behind its LIMIT. The
    // eligibility halves apply to both delivery arms: an unfiltered
    // accepted/consumed arm lets backed-off or foreign-leased rows squat
    // every slot of the bounded page, so a newer due launch is never
    // reached. A lease hides a row from other workers, never from its
    // claimant (claim() lets that owner continue immediately, and the
    // five-second heartbeat would otherwise wait out the thirty-second
    // lease). A record whose delivery already advanced (the consumer
    // raced ahead) owes its ledger the owed-work walk no matter which
    // intermediate state an interruption left it in — a watching or
    // delivering row owes mark_accepted/close/classify; a binding row
    // whose settle committed (and whose close_debt write then failed) is
    // owed exactly the same retention, so the arm admits every
    // non-terminal state. The cancelled arm is the same debt: the
    // FAILED/CANCELLED arm's fail commit moves delivery to `cancelled`
    // while the close admission may still be owed, and this page is the
    // only thing that can ever drive that admission again. `close_debt`
    // rides the same arm: the parent's settlement commits first so
    // quota never waits on a host's close capability, and the ledger
    // row keeps the retained close admission discoverable until a
    // capable scan discharges it.
    // Debts sort after every other due row: they accumulate one per
    // finished child where close is unavailable, and ahead of the page
    // they would keep a newer launch from ever being reached.
    // Within each arm the row that has been due the longest comes first.
    // Every look parks a row, so the page turns over even when more
    // children run than it holds; by age, the oldest would fill it for as
    // long as they run. A launch without a ledger row is due since its
    // creation.
    // H2 otherwise retains the first branch limit across repeated executions.
    // The ledger's operation_id and the record_id it mirrors are both VARCHAR
    // under utf8mb4_bin, so plain equality is byte-exact (admission bans the
    // trailing spaces a PAD SPACE collation would fold).
    // Runs with a ledger row are found from the ledger, through an index
    // on its state. Found from the records, every child that ever finished
    // would be visited on every scan. Only a launch without a ledger row
    // has to be found from the records.
    static String pendingSql() {
        return "SELECT tenant_id, session_id, record_id, revision, delivery_state, record_resource_id FROM ("
                    + "SELECT * FROM (SELECT " + CHILD_COLUMNS + ", 0 AS priority, l.available_at AS due_at, r.gmt_create"
                    + " FROM ma_operation l JOIN ma_session_record r"
                    + " ON r.tenant_id = l.tenant_id AND r.session_id = l.session_id"
                    + " AND r.domain = 'child_run' AND r.record_id = l.operation_id"
                    + " WHERE l.operation_kind = 'CHILD_SESSION_START' AND l.state NOT IN ('done', 'orphaned', 'unknown')"
                    + " AND l.available_at <= " + ManagedSchemaTime.SQL_NOW
                    + " AND (l.claim_until IS NULL OR l.claim_until <= " + ManagedSchemaTime.SQL_NOW + " OR l.claim_owner = ?)"
                    + " AND r.delivery_state IN ('planned', 'accepting', 'unknown', 'accepted', 'consumed', 'cancelled')"
                    + CHILD_WITHOUT_CLOSE
                    + " ORDER BY due_at, r.gmt_create, r.session_id, r.record_id LIMIT ?) open_work"
                    + " UNION ALL SELECT * FROM (SELECT " + CHILD_COLUMNS + ", 0 AS priority, r.gmt_create AS due_at, r.gmt_create"
                    + " FROM ma_session_record r"
                    + " WHERE r.domain = 'child_run' AND r.delivery_state IN ('planned', 'accepting', 'unknown')"
                    + " AND NOT EXISTS (SELECT 1 FROM ma_operation l WHERE l.tenant_id = r.tenant_id AND l.session_id = r.session_id"
                    + " AND l.operation_id = r.record_id AND l.operation_kind = 'CHILD_SESSION_START')"
                    + CHILD_WITHOUT_CLOSE
                    + " ORDER BY r.gmt_create, r.session_id, r.record_id LIMIT ?) new_work"
                    + " UNION ALL SELECT * FROM (SELECT o.tenant_id, o.session_id, o.operation_id AS record_id,"
                    + " COALESCE(r.revision, 0) AS revision, COALESCE(r.delivery_state, 'accepted') AS delivery_state,"
                    + " r.record_resource_id, 1 AS priority, o.available_at AS due_at, o.gmt_create FROM ma_operation o"
                    + " LEFT JOIN ma_session_record r ON r.tenant_id = o.tenant_id AND r.session_id = o.session_id"
                    + " AND r.domain = 'child_run' AND r.record_id = o.operation_id"
                    + " WHERE o.operation_kind = 'CHILD_SESSION_CLOSE' AND o.state = 'close_debt'"
                    + " AND o.available_at <= " + ManagedSchemaTime.SQL_NOW
                    + " AND (o.claim_until IS NULL OR o.claim_until <= " + ManagedSchemaTime.SQL_NOW + " OR o.claim_owner = ?)"
                    + " ORDER BY due_at, o.gmt_create, o.session_id, o.operation_id LIMIT ?) close_work"
                    + ") pending ORDER BY priority, due_at, gmt_create, session_id, record_id LIMIT ?";
    }
}
