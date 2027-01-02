package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.function.LongFunction;
import java.util.function.Supplier;

@Service
@Qualifier("managedAgentTransactionManager")
public class JdbcManagedUserMessageStore
        implements ManagedUserMessageStore {
    private WorktreeFiles worktreeFiles;
    @Autowired
    public void configureWorktreeFiles(WorktreeFiles value) { worktreeFiles = value; }

    private static final TypeReference<List<Map<String, Object>>> INPUT = new TypeReference<>() { };
    private static final int MESSAGE_ID_MAX_LENGTH = 64;
    private static final String COMMAND_KEY = " WHERE tenant_id = ? AND session_id = ? AND actor_id = ? AND idempotency_key = ?";
    // Shared by the claim's early-out and the lock-free empty-claim check, so they agree on which messages count.
    static final String CLAIMABLE_STATES = "state IN ('queued', 'claimed')";
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final RequestDigests digests;
    private final UserMessagePolicy agents;
    private final TransactionTemplate lockedQuery;
    private long retirementCursor;
    private long retirementRoundEnd;

    public JdbcManagedUserMessageStore(JdbcTemplate jdbc, ObjectMapper json, RequestDigests digests, UserMessagePolicy agents) {
        this(jdbc, json, digests, agents, new DataSourceTransactionManager(jdbc.getDataSource()));
    }

    @Autowired
    public JdbcManagedUserMessageStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json, RequestDigests digests,
            @Qualifier("managedUserMessagePolicy") UserMessagePolicy agents,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.json = json;
        this.digests = digests;
        this.agents = agents;
        this.lockedQuery = new TransactionTemplate(manager != null
                ? manager : new DataSourceTransactionManager(jdbc.getDataSource()));
        this.lockedQuery.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
    }

    // Each ordinary queue transaction locks its Session row first, which orders it against the Session's other queue
    // transactions. REPEATABLE READ would also take gap locks on key ranges shared with the tenant's other
    // Sessions, where their concurrent inserts deadlock (#18793).
    public Snapshot queryMessages(String tenant, String actor, String session) {
        agents.authorizeUserMessages(tenant, actor, session);
        if (!agents.supportsUserMessageQueue()) {
            throw conflict("unsupported_feature");
        }
        // Each read sees the latest commit, as it did inside a READ COMMITTED transaction, so only the reconcile
        // below needs one.
        Snapshot fast = tryReadSnapshot(tenant, session);
        if (fast != null) {
            return fast;
        }
        return lockedQuery.execute(status -> {
            lock(tenant, session);
            reconcile(tenant, session);
            return snapshot(tenant, session);
        });
    }

    public Receipt getMessageReceipt(String tenant, String actor, String session, String messageId) {
        agents.authorizeUserMessageRead(tenant, actor, session);
        if (StringUtils.isBlank(messageId)
                || messageId.codePointCount(0, messageId.length()) > MESSAGE_ID_MAX_LENGTH) {
            throw refusal("invalid_request", "The user message id is invalid.");
        }
        var receipts = jdbc.query("SELECT m.message_id, m.sequence_number, m.revision,"
                        + " CASE WHEN m.state = 'claimed' AND t.status IN ('COMPLETED', 'FAILED', 'CANCELLED')"
                        + " THEN 'recovery_blocked' ELSE m.state END,"
                        + " m.turn_id, m.consumed_sequence"
                        + " FROM ma_user_message m"
                        + " LEFT JOIN ma_turn t"
                        + " ON t.tenant_id = m.tenant_id AND t.session_id = m.session_id AND t.turn_id = m.turn_id"
                        + " WHERE m.tenant_id = ? AND m.session_id = ? AND m.message_id = ? AND m.message_id NOT LIKE 'ext:%'",
                (row, index) -> {
                    String state = row.getString(4);
                    Long consumedSequence = "consumed".equals(state) ? row.getObject(6, Long.class) : null;
                    return new Receipt(row.getString(1), row.getLong(2), row.getLong(3),
                            state, row.getString(5), consumedSequence);
                }, tenant, session, messageId);
        if (receipts.isEmpty()) {
            throw new ManagedAgentException(404, "user_message_not_found", "The user message was not found.");
        }
        return receipts.getFirst();
    }

    private ExternalTextReferences references;

    @Autowired
    void configureReferences(ExternalTextReferences value) { references = value; }

    record HeldText(String messageId, long sequence, ExternalTextReferences.Snapshot snapshot) {
        HeldText(String messageId, long sequence, ExternalTextReferences.StoredSnapshot stored) {
            this(messageId, sequence, stored.at(sequence));
        }
    }

    public HeldText holdExternalText(String tenant, String actor, String session, String key, Map<String, ?> input) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        agents.authorizeUserMessages(tenant, actor, session);
        validateKey(key);
        var reference = ExternalTextReferences.checkedReference(input);
        String digest = digests.digest(List.of("external-text/1", tenant, actor, session, key, reference));
        String pending = encode("resolving:" + UUID.randomUUID());
        String id = "ext:" + UUID.randomUUID();
        var reservation = lockedQuery.execute(tx -> {
            var locked = lockExternal(tenant, actor, session, reference);
            String result = commandResult(tenant, actor, session, key, digest);
            if (result != null) {
                String saved = decode(result, JsonNode.class).textValue();
                if (saved == null || !saved.startsWith("ext:")) {
                    throw conflict("user_message_recovery_blocked");
                }
                return new Reservation(locked.contextRevision(), restore(tenant, actor, session, saved, locked, digest, reference));
            }
            requireCapacity(tenant, session);
            jdbc.update("INSERT INTO ma_user_message_command (tenant_id, session_id, actor_id, idempotency_key, request_digest, result_json)"
                    + " VALUES (?, ?, ?, ?, ?, ?)", tenant, session, actor, key, digest, pending);
            return new Reservation(locked.contextRevision(), null);
        });
        if (reservation.replay() != null) {
            return reservation.replay();
        }
        try {
            var snapshot = references.resolve(tenant, actor, session, reference);
            return lockedQuery.execute(tx -> {
                var locked = lockExternal(tenant, actor, session, reference);
                if (!Objects.equals(locked.contextRevision(), reservation.context())) {
                    throw WorkspaceFileStore.changed();
                }
                requireActiveAndEnsureQueue(tenant, session, locked.status());
                requireCapacity(tenant, session);
                long sequence = insertMessage(tenant, actor, session, locked, id, "external_held",
                        position -> encode(Map.of("sequence", position, "snapshot", snapshot.toWire(digest))));
                bumpQueueRevision(tenant, session);
                if (jdbc.update("UPDATE ma_user_message_command SET result_json = ?" + COMMAND_KEY + " AND result_json = ? AND request_digest = ?",
                        encode(id), tenant, session, actor, key, pending, digest) != 1) {
                    throw conflict("user_message_recovery_blocked");
                }
                return new HeldText(id, sequence, snapshot);
            });
        } catch (RuntimeException failure) {
            jdbc.update("DELETE FROM ma_user_message_command" + COMMAND_KEY + " AND result_json = ? AND request_digest = ?",
                    tenant, session, actor, key, pending, digest);
            throw failure;
        }
    }

    private record Reservation(Long context, HeldText replay) { }

    private LockedSession lockExternal(String tenant, String actor, String session, Map<String, String> reference) {
        // The broker locks storage before the Session. Serialize both paths on placement first.
        JournalFencing.lockBounded(() -> WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        var locked = lockSessionRow(tenant, session);
        if (locked.contextRevision() == null || !agents.supportsUserMessageQueue()) {
            throw conflict("unsupported_feature");
        }
        references.requireLockedScope(tenant, actor, session, reference.get("scopeRevision"));
        agents.authorizeUserMessages(tenant, actor, session);
        ManagedModelCatalogStore.requireModelGrant(locked.modelGrantActor(), actor);
        return locked;
    }

    private HeldText restore(String tenant, String actor, String session, String id, LockedSession locked,
            String digest, Map<String, String> reference) {
        var rows = jdbc.query("SELECT sequence_number, input_json FROM ma_user_message"
                        + " WHERE tenant_id = ? AND session_id = ? AND actor_id = ? AND message_id = ? AND state = 'external_held'"
                        + " AND revision = 1 AND turn_id IS NULL AND prompt_id IS NULL AND consumed_sequence IS NULL AND context_revision = ?",
                (row, index) -> new HeldText(id, row.getLong(1), ExternalTextReferences.restore(tenant, actor, session,
                        digest, reference, decode(row.getString(2), JsonNode.class))), tenant, session, actor, id, locked.contextRevision());
        if (rows.isEmpty()) {
            throw conflict("user_message_recovery_blocked");
        }
        return rows.getFirst();
    }

    private static void validateKey(String key) {
        if (key == null || key.isBlank()) {
            throw refusal("invalid_request", "A bounded Idempotency-Key is required.");
        }
        try {
            BrokerValues.requireIdempotencyKey(key, "Idempotency-Key");
        } catch (IllegalArgumentException invalid) {
            throw refusal("invalid_request", "A bounded Idempotency-Key is required.");
        }
    }

    public Snapshot command(String tenant, String actor, String session, String key, Command command) {
        agents.authorizeUserMessageActor(tenant, actor, session);
        validateKey(key);
        boolean gated = command != null
                && ("submit".equals(command.action()) || "resume".equals(command.action()));
        Long verifiedRevision = null;
        if (gated && jdbc.queryForList("SELECT 1 FROM ma_user_message_command" + COMMAND_KEY, tenant, session, actor, key).isEmpty()) {
            var descriptor = JdbcSessionWorktreeStore.descriptor(worktreeFiles, jdbc, tenant, session);
            if (descriptor != null) {
                if (!"ready".equals(descriptor.state())) {
                    throw SessionWorktreeStore.error(descriptor.errorCode() == null
                            ? "worktree_" + descriptor.state() : descriptor.errorCode());
                }
                verifiedRevision = descriptor.revision();
            }
        }
        Long revision = verifiedRevision;
        CommandOutcome outcome = lockedQuery.execute(status -> commandLocked(tenant, actor, session, key, command,
                gated ? revision : null));
        if (outcome.notifySendNow()) {
            agents.requestUserMessageSendNow(tenant, session);
        }
        return outcome.snapshot();
    }

    private record CommandOutcome(Snapshot snapshot, boolean notifySendNow) { }

    private String commandResult(String tenant, String actor, String session, String key, String digest) {
        var results = jdbc.query("SELECT request_digest, result_json FROM ma_user_message_command" + COMMAND_KEY, (row, index) -> {
            if (!digest.equals(row.getString(1))) {
                throw conflict("idempotency_conflict");
            }
            return row.getString(2);
        }, tenant, session, actor, key);
        return results.isEmpty() ? null : results.getFirst();
    }

    private void requireWorktreeReady(String tenant, String session, Long verifiedRevision) {
        var row = JdbcSessionWorktreeStore.find(jdbc, tenant, session);
        if (row == null) {
            if (verifiedRevision != null) {
                throw SessionWorktreeStore.error("worktree_identity_conflict");
            }
            return;
        }
        if (!"READY".equals(row.state()) || verifiedRevision == null
                || row.revision() != verifiedRevision) {
            throw SessionWorktreeStore.error("worktree_identity_conflict");
        }
    }

    private CommandOutcome commandLocked(String tenant, String actor, String session, String key, Command command,
            Long verifiedRevision) {
        LockedSession locked = lockSessionRow(tenant, session);
        String status = locked.status();
        if (command == null || command.action() == null) {
            throw refusal("invalid_request", "A queue action is required.");
        }
        String digest = digests.digest(command);
        String replay = commandResult(tenant, actor, session, key, digest);
        if (replay != null) {
            return new CommandOutcome(decode(replay, Snapshot.class), false);
        }
        agents.authorizeUserMessages(tenant, actor, session);
        requireActiveAndEnsureQueue(tenant, session, status);
        if (!agents.supportsUserMessageQueue()) {
            throw conflict("unsupported_feature");
        }
        reconcile(tenant, session);
        boolean notifySendNow = false;
        switch (command.action()) {
            case "submit" -> {
                requireWorktreeReady(tenant, session, verifiedRevision);
                ManagedModelCatalogStore.requireModelGrant(locked.modelGrantActor(), actor);
                List<Map<String, Object>> input = input(locked.toolProfile(), command.input());
                requireCapacity(tenant, session);
                long sequence = insertMessage(tenant, actor, session, locked, "umsg_" + UUID.randomUUID(), "queued", ignored -> encode(input));
                jdbc.update("UPDATE ma_session SET preview = ?, preview_revision = ?, gmt_modified = "
                                + ManagedSchemaTime.SQL_NOW
                                + " WHERE tenant_id = ? AND session_id = ? AND preview_revision < ?",
                        previewOf(input), sequence, tenant, session, sequence);
                bumpQueueRevision(tenant, session);
                SideQueryConversation.mainInputAccepted(jdbc, tenant, session);
            }
            case "edit", "withdraw" -> {
                boolean edit = "edit".equals(command.action());
                if (edit) {
                    ManagedModelCatalogStore.requireModelGrant(locked.modelGrantActor(), actor);
                }
                String input = edit ? encode(input(locked.toolProfile(), command.input())) : null;
                if (input == null && snapshot(tenant, session).messages().stream()
                        .anyMatch(message -> message.id().equals(command.messageId()) && "recovery_blocked".equals(message.state()))) {
                    jdbc.update("UPDATE ma_user_message_queue SET is_paused = TRUE WHERE tenant_id = ? AND session_id = ?", tenant, session);
                }
                // Keep a blocked claim's identity so a late durable receipt can still settle it.
                int changed = input == null
                        ? jdbc.update("UPDATE ma_user_message SET revision = CASE WHEN state = 'queued' THEN revision + 1 ELSE revision END, state = 'withdrawn'"
                                + " WHERE tenant_id = ? AND session_id = ? AND message_id = ? AND revision = ? AND state IN ('queued', 'recovery_blocked')",
                                tenant, session, command.messageId(), command.expectedRevision())
                        : jdbc.update("UPDATE ma_user_message SET input_json = ?, revision = revision + 1"
                                + " WHERE tenant_id = ? AND session_id = ? AND message_id = ? AND revision = ? AND state = 'queued'",
                                input, tenant, session, command.messageId(), command.expectedRevision());
                if (changed != 1) {
                    throw conflict("user_message_conflict");
                }
                bumpQueueRevision(tenant, session);
            }
            case "resume" -> {
                requireWorktreeReady(tenant, session, verifiedRevision);
                if ("RECOVERY_BLOCKED".equals(latestTurn(tenant, session).get("status"))) {
                    throw conflict("user_message_recovery_blocked");
                }
                if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                        + " AND state = 'recovery_blocked'", Integer.class, tenant, session) > 0) {
                    throw conflict("user_message_recovery_blocked");
                }
                String turn = latestTurn(tenant, session).get("turnId");
                jdbc.update("UPDATE ma_user_message_queue SET is_paused = FALSE, resumed_turn_id = ? WHERE tenant_id = ? AND session_id = ?",
                        turn, tenant, session);
                bumpQueueRevision(tenant, session);
            }
            case "send_now" -> {
                if (!agents.supportsUserMessageSendNow()) {
                    throw conflict("unsupported_feature");
                }
                if (command.messageId() != null || command.expectedRevision() != null || command.input() != null) {
                    throw refusal("invalid_request", "send_now does not accept message mutation fields.");
                }
                Snapshot current = snapshot(tenant, session);
                if (current.paused()) {
                    throw conflict("user_message_queue_paused");
                }
                boolean hasQueued = current.messages().stream()
                        .anyMatch(message -> "queued".equals(message.state()));
                String turnStatus = latestTurn(tenant, session).getOrDefault("status", "");
                notifySendNow = hasQueued && ("ACCEPTED".equals(turnStatus) || "RUNNING".equals(turnStatus));
            }
            default -> throw refusal("invalid_request", "Unknown user message action.");
        }
        Snapshot result = snapshot(tenant, session);
        jdbc.update("INSERT INTO ma_user_message_command (tenant_id, session_id, idempotency_key, actor_id, request_digest, result_json)"
                + " VALUES (?, ?, ?, ?, ?, ?)", tenant, session,
                key,
                actor, digest, encode(result));
        return new CommandOutcome(result, notifySendNow);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public List<Message> claim(String tenant, String session, String promptId, boolean initialOnly) {
        return claimLocked(tenant, session, lockSession(tenant, session), promptId, initialOnly);
    }

    /** Runs the writer authorization in the claim's transaction, so its Session lock covers the claim. */
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public List<Message> claimAuthorized(String tenant, String session, Supplier<String> authorizedStatus,
            String promptId, boolean initialOnly) {
        return claimWithLockedSession(tenant, session, authorizedStatus.get(), promptId, initialOnly);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public List<Message> claimWithLockedSession(String tenant, String session, String lockedSessionStatus,
            String promptId, boolean initialOnly) {
        String status = lockedSessionStatus != null && JournalFencing.isTransactional(jdbc)
                ? lockedSessionStatus : lockSession(tenant, session);
        return claimLocked(tenant, session, status, promptId, initialOnly);
    }

    private List<Message> claimLocked(String tenant, String session, String status, String promptId,
            boolean initialOnly) {
        // With no queued or claimed message the pass below claims and answers
        // nothing. Every writer of those states takes this Session row first,
        // so none can add one before this claim ends. A queue pause that
        // reconcile would set here is set by the next queue command, read or
        // dispatch before it acts on the flag.
        if ("ACTIVE".equals(status) && jdbc.queryForList("SELECT 1 FROM ma_user_message WHERE tenant_id = ?"
                + " AND session_id = ? AND " + CLAIMABLE_STATES + " LIMIT 1", tenant, session).isEmpty()) {
            return List.of();
        }
        requireActiveAndEnsureQueue(tenant, session, status);
        reconcile(tenant, session);
        if (initialOnly) {
            return read(tenant, session, "state = 'claimed' AND prompt_id = ?", promptId);
        }
        if (snapshot(tenant, session).paused()) {
            return List.of();
        }
        var turns = jdbc.query("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND prompt_id = ?"
                        + " AND status IN ('ACCEPTED', 'RUNNING')",
                (row, index) -> row.getString(1), tenant, session, promptId);
        if (turns.isEmpty()) {
            return List.of();
        }
        Long context = jdbc.queryForObject("SELECT context_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                Long.class, tenant, session);
        Integer mismatches = jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                        + " AND state = 'queued' AND COALESCE(context_revision, -1) <> COALESCE(?, -1)", Integer.class, tenant, session, context);
        if (mismatches != null && mismatches > 0) {
            jdbc.update("UPDATE ma_user_message SET state = 'recovery_blocked' WHERE tenant_id = ? AND session_id = ? AND state = 'queued'",
                    tenant, session);
            jdbc.update("UPDATE ma_user_message_queue SET is_paused = TRUE WHERE tenant_id = ? AND session_id = ?", tenant, session);
            bumpQueueRevision(tenant, session);
            return List.of();
        }
        int claimed = jdbc.update("UPDATE ma_user_message SET state = 'claimed', turn_id = ?, prompt_id = ? WHERE tenant_id = ?"
                + " AND session_id = ? AND state = 'queued'", turns.getFirst(), promptId, tenant, session);
        if (claimed > 0) {
            bumpQueueRevision(tenant, session);
        }
        // A lost reply must never make an already claimed message look absent.
        return read(tenant, session, "state = 'claimed' AND prompt_id = ?", promptId);
    }

    public List<Map<String, String>> readySessions() {
        // Half of the page takes tenants in turn, so one backlog cannot keep another tenant out of it. The other half
        // takes the Sessions tried longest ago, so those whose dispatch keeps failing cannot fill it as their tenants' first.
        return jdbc.query("SELECT r.tenant_id, r.session_id FROM (SELECT q.tenant_id, q.session_id, q.last_dispatch_at, q.id,"
                + " ROW_NUMBER() OVER (PARTITION BY q.tenant_id ORDER BY q.last_dispatch_at, q.id) AS tenant_turn"
                + " FROM ma_user_message_queue q JOIN ma_session s"
                + " ON s.tenant_id = q.tenant_id AND s.session_id = q.session_id WHERE s.status = 'ACTIVE'"
                + " AND q.is_paused = FALSE AND EXISTS (SELECT 1 FROM ma_user_message m WHERE m.tenant_id = q.tenant_id"
                + " AND m.session_id = q.session_id AND m.state = 'queued') AND NOT EXISTS (SELECT 1 FROM ma_turn t"
                + " WHERE t.tenant_id = q.tenant_id AND t.session_id = q.session_id AND t.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED'))"
                + " AND NOT EXISTS (SELECT 1 FROM ma_user_message blocked WHERE blocked.tenant_id = q.tenant_id"
                + " AND blocked.session_id = q.session_id AND blocked.state IN ('claimed', 'recovery_blocked'))"
                + ") r ORDER BY LEAST(ROW_NUMBER() OVER (ORDER BY r.tenant_turn, r.last_dispatch_at, r.id),"
                + " ROW_NUMBER() OVER (ORDER BY r.last_dispatch_at, r.id)), r.id LIMIT 32", (row, index) -> Map.of("tenant", row.getString(1), "session", row.getString(2)));
    }

    public void attempted(String tenant, String session) {
        jdbc.update("UPDATE ma_user_message_queue SET last_dispatch_at = "
                + ManagedSchemaTime.SQL_NOW
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public void startNext(String tenant, String session, QueuedTurnSubmitter submitter) {
        if (!agents.supportsUserMessageQueue()) {
            return;
        }
        // The Session row is the first lock, as in Turn admission, which the
        // submitter below runs in this transaction without the tenant guard:
        // it orders this dispatch against lifecycle and other admissions of
        // the Session, and the storage fence is checked by Turn admission.
        var status = jdbc.query("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE SKIP LOCKED",
                (row, index) -> row.getString(1), tenant, session);
        if (status.isEmpty()) {
            return;
        }
        requireActiveAndEnsureQueue(tenant, session, status.getFirst());
        reconcile(tenant, session);
        Snapshot snapshot = snapshot(tenant, session);
        if (snapshot.paused() || snapshot.messages().isEmpty() || snapshot.messages().stream()
                .anyMatch(message -> !"queued".equals(message.state()))) {
            return;
        }
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING', 'RECOVERY_BLOCKED')", Integer.class, tenant, session) > 0) {
            return;
        }
        Long context = jdbc.queryForObject("SELECT context_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        Integer mismatches = jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message WHERE tenant_id = ? AND session_id = ?"
                + " AND state = 'queued' AND COALESCE(context_revision, -1) <> COALESCE(?, -1)", Integer.class, tenant, session, context);
        if (mismatches != null && mismatches > 0) {
            jdbc.update("UPDATE ma_user_message SET state = 'recovery_blocked' WHERE tenant_id = ? AND session_id = ? AND state = 'queued'", tenant, session);
            jdbc.update("UPDATE ma_user_message_queue SET is_paused = TRUE WHERE tenant_id = ? AND session_id = ?", tenant, session);
            return;
        }
        Message first = snapshot.messages().getFirst();
        String actor = jdbc.queryForObject("SELECT actor_id FROM ma_user_message WHERE tenant_id = ? AND session_id = ? AND message_id = ?",
                String.class, tenant, session, first.id());
        List<InputBlock> input = first.input().stream().map(block -> {
            if ("text".equals(block.get("type"))) {
                return new InputBlock("input_text", (String) block.get("text"));
            }
            Map<?, ?> resource = (Map<?, ?>) block.get("resource");
            String name = URLDecoder.decode(((String) resource.get("uri")).substring("managed-input:///".length()), StandardCharsets.UTF_8);
            return new InputBlock("input_file", (String) resource.get("text"), (String) resource.get("mimeType"), null, name);
        }).toList();
        jdbc.update("UPDATE ma_user_message SET state = 'claimed' WHERE tenant_id = ? AND session_id = ? AND message_id = ? AND state = 'queued'", tenant, session, first.id());
        var admission = submitter.submit(tenant, actor, "user-queue:" + first.id(), session, input);
        String prompt = jdbc.queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                String.class, tenant, session, admission.turnId());
        jdbc.update("UPDATE ma_user_message SET state = 'claimed', turn_id = ?, prompt_id = ? WHERE tenant_id = ?"
                + " AND session_id = ? AND message_id = ? AND state = 'claimed'", admission.turnId(), prompt, tenant, session, first.id());
        bumpQueueRevision(tenant, session);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public void retireClosed() {
        if (retirementCursor == 0) {
            Long roundEnd = jdbc.queryForObject("SELECT MAX(id) FROM ma_user_message_queue", Long.class);
            retirementRoundEnd = roundEnd == null ? 0 : roundEnd;
            if (retirementRoundEnd == 0) {
                return;
            }
        }
        record Queue(long id, String tenant, String session) { }
        var queues = jdbc.query("SELECT id, tenant_id, session_id FROM ma_user_message_queue"
                        + " WHERE id > ? AND id <= ? ORDER BY id LIMIT 32",
                (row, index) -> new Queue(row.getLong(1), row.getString(2), row.getString(3)),
                retirementCursor, retirementRoundEnd);
        if (!queues.isEmpty()) {
            // Pre-filter on idx_ma_user_message_pending so idle/empty queues never lock active Session rows.
            Set<SessionKey> queuedSessions = findSessionsWithQueuedMessages(queues.stream()
                    .map(queue -> new SessionKey(queue.tenant(), queue.session())).toList());
            for (Queue queue : queues) {
                if (!queuedSessions.contains(new SessionKey(queue.tenant(), queue.session()))) {
                    continue;
                }
                // Current reads, without waiting on a parent/child lifecycle's differently ordered locks.
                var status = jdbc.query("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE SKIP LOCKED",
                        (row, index) -> row.getString(1), queue.tenant(), queue.session());
                if (!status.isEmpty() && !"ACTIVE".equals(status.getFirst())) {
                    retireQueued(jdbc, queue.tenant(), queue.session());
                }
            }
        }
        // Advance over source rows even when none needs repair; revisit skipped rows after wrapping.
        long lastId = queues.isEmpty() ? 0 : queues.getLast().id();
        retirementCursor = queues.size() < 32 || lastId >= retirementRoundEnd ? 0 : lastId;
    }

    private Set<SessionKey> findSessionsWithQueuedMessages(List<SessionKey> sessions) {
        List<Object> arguments = new ArrayList<>(sessions.size() * 2);
        for (SessionKey session : sessions) {
            arguments.add(session.tenantId());
            arguments.add(session.sessionId());
        }
        Set<SessionKey> queued = new HashSet<>();
        jdbc.query("SELECT DISTINCT tenant_id, session_id FROM ma_user_message"
                        + " WHERE state IN ('queued', 'external_held') AND ("
                        + String.join(" OR ", Collections.nCopies(sessions.size(),
                                "(tenant_id = ? AND session_id = ?)")) + ")",
                (RowCallbackHandler) row -> queued.add(new SessionKey(row.getString(1), row.getString(2))),
                arguments.toArray());
        return queued;
    }

    // The caller holds the non-ACTIVE Session row; do not reacquire earlier lifecycle locks here.
    static void retireQueued(JdbcTemplate jdbc, String tenant, String session) {
        int changed = jdbc.update("UPDATE ma_user_message SET state = 'withdrawn'"
                + " WHERE tenant_id = ? AND session_id = ? AND state IN ('queued', 'external_held')", tenant, session);
        if (changed > 0) {
            jdbc.update("UPDATE ma_user_message_queue SET queue_revision = queue_revision + 1 WHERE tenant_id = ? AND session_id = ?",
                    tenant, session);
        }
    }

    private void requireCapacity(String tenant, String session) {
        Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message WHERE tenant_id = ?"
                + " AND session_id = ? AND state IN ('queued', 'claimed', 'recovery_blocked', 'external_held')", Integer.class, tenant, session);
        if (count != null && count >= 32) {
            throw conflict("user_message_queue_full");
        }
    }

    private long insertMessage(String tenant, String actor, String session, LockedSession locked, String id, String state, LongFunction<String> input) {
        Long sequence = jdbc.queryForObject("SELECT next_sequence FROM ma_user_message_queue"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session);
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                        + " actor_id, input_json, state, context_revision) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)",
                tenant, session, id, sequence, actor, input.apply(sequence), state, locked.contextRevision());
        jdbc.update("UPDATE ma_user_message_queue SET next_sequence = next_sequence + 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        return sequence;
    }

    private void bumpQueueRevision(String tenant, String session) {
        jdbc.update("UPDATE ma_user_message_queue SET queue_revision = queue_revision + 1 WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
    }

    private static String previewOf(List<Map<String, Object>> input) {
        for (Map<String, Object> block : input) {
            if (block.get("text") instanceof String value && !value.isBlank()) {
                return value.length() <= 1024 ? value : value.substring(0, 1024);
            }
        }
        return null;
    }

    private List<Map<String, Object>> input(String profile, List<InputBlock> blocks) {
        List<Map<String, Object>> input = agents.userMessageInput(blocks);
        if (WorkspaceToolProfiles.isExternal(profile)
                && input.stream().anyMatch(block -> !"text".equals(block.get("type")))) {
            throw conflict("workspace_unavailable");
        }
        return input;
    }

    private String lockSession(String tenant, String session) {
        var status = jdbc.query("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> row.getString(1), tenant, session);
        if (status.isEmpty() || "IMPORTING".equals(status.getFirst())) {
            throw new ManagedAgentException(404, "session_not_found", "Session not found.");
        }
        return status.getFirst();
    }

    private record LockedSession(String status, Long contextRevision, String toolProfile, String modelGrantActor) { }

    // A queue command reads the locked row's other columns with the lock: only the lock holder can change them.
    private LockedSession lockSessionRow(String tenant, String session) {
        var rows = jdbc.query("SELECT status, context_revision, tool_profile, model_grant_actor_key FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                (row, index) -> new LockedSession(row.getString(1), row.getObject(2, Long.class), row.getString(3),
                        row.getString(4)),
                tenant, session);
        if (rows.isEmpty() || "IMPORTING".equals(rows.getFirst().status())) {
            throw new ManagedAgentException(404, "session_not_found", "Session not found.");
        }
        return rows.getFirst();
    }

    private void lock(String tenant, String session) {
        requireActiveAndEnsureQueue(tenant, session, lockSession(tenant, session));
    }

    private void requireActiveAndEnsureQueue(String tenant, String session, String status) {
        if (!"ACTIVE".equals(status)) {
            throw conflict("session_not_active");
        }
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message_queue WHERE tenant_id = ? AND session_id = ?",
                Integer.class, tenant, session) == 0) {
            jdbc.update("INSERT INTO ma_user_message_queue (tenant_id, session_id) VALUES (?, ?)", tenant, session);
        }
    }

    private Map<String, String> latestTurn(String tenant, String session) {
        var turns = jdbc.query("SELECT turn_id, status FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY gmt_create DESC, turn_id DESC LIMIT 1",
                (row, index) -> Map.of("turnId", row.getString(1), "status", row.getString(2)), tenant, session);
        return turns.isEmpty() ? Map.of() : turns.getFirst();
    }

    private void reconcile(String tenant, String session) {
        Map<String, String> turn = latestTurn(tenant, session);
        int pausedChanged = 0;
        if (List.of("FAILED", "CANCELLED", "CANCELLING", "RECOVERY_BLOCKED").contains(turn.getOrDefault("status", ""))) {
            String resumed = jdbc.queryForObject("SELECT resumed_turn_id FROM ma_user_message_queue WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, session);
            if (!Objects.equals(resumed, turn.get("turnId"))) {
                pausedChanged = jdbc.update("UPDATE ma_user_message_queue SET is_paused = TRUE WHERE tenant_id = ? AND session_id = ?", tenant, session);
            }
        }
        int blocked = jdbc.update("UPDATE ma_user_message SET state = 'recovery_blocked' WHERE tenant_id = ? AND session_id = ? AND state = 'claimed'"
                + " AND turn_id IN (SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " AND status IN ('COMPLETED', 'FAILED', 'CANCELLED'))", tenant, session, tenant, session);
        if (pausedChanged > 0 || blocked > 0) {
            bumpQueueRevision(tenant, session);
        }
    }

    private Snapshot tryReadSnapshot(String tenant, String session) {
        var status = jdbc.query("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                (row, index) -> row.getString(1), tenant, session);
        if (status.isEmpty() || "IMPORTING".equals(status.getFirst())) {
            throw new ManagedAgentException(404, "session_not_found", "Session not found.");
        }
        if (!"ACTIVE".equals(status.getFirst())) {
            throw conflict("session_not_active");
        }
        record QueueState(boolean paused, String resumedTurnId, long revision) { }
        var queues = jdbc.query("SELECT is_paused, resumed_turn_id, queue_revision FROM ma_user_message_queue"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (row, index) -> new QueueState(row.getBoolean(1), row.getString(2), row.getLong(3)), tenant, session);
        if (queues.isEmpty()) {
            return null;
        }
        QueueState queue = queues.getFirst();
        Map<String, String> turn = latestTurn(tenant, session);
        if (List.of("FAILED", "CANCELLED", "CANCELLING", "RECOVERY_BLOCKED").contains(turn.getOrDefault("status", ""))
                && !Objects.equals(queue.resumedTurnId(), turn.get("turnId"))) {
            return null;
        }
        List<Message> messages = read(tenant, session, "state IN ('queued', 'claimed', 'recovery_blocked')");
        if (messages.stream().anyMatch(message -> "claimed".equals(message.state()))) {
            return null;
        }
        return new Snapshot(queue.paused() || messages.stream().anyMatch(message -> "recovery_blocked".equals(message.state())),
                queue.revision(), messages);
    }

    private Snapshot snapshot(String tenant, String session) {
        record QueueRow(boolean paused, long revision) { }
        QueueRow queue = jdbc.queryForObject("SELECT is_paused, queue_revision FROM ma_user_message_queue"
                + " WHERE tenant_id = ? AND session_id = ?",
                (row, index) -> new QueueRow(row.getBoolean(1), row.getLong(2)), tenant, session);
        List<Message> messages = read(tenant, session, "state IN ('queued', 'claimed', 'recovery_blocked')");
        return new Snapshot(queue.paused() || messages.stream().anyMatch(message -> "recovery_blocked".equals(message.state())),
                queue.revision(), messages);
    }

    private List<Message> read(String tenant, String session, String predicate, Object... parameters) {
        List<Object> args = new ArrayList<>(List.of(tenant, session));
        args.addAll(List.of(parameters));
        return jdbc.query("SELECT message_id, sequence_number, revision, state, input_json, turn_id FROM ma_user_message"
                        + " WHERE tenant_id = ? AND session_id = ? AND " + predicate + " ORDER BY sequence_number",
                (row, index) -> new Message(row.getString(1), row.getLong(2), row.getLong(3), row.getString(4),
                        decodeInput(row.getString(5)), row.getString(6)), args.toArray());
    }

    public static void capture(JdbcTemplate jdbc, String tenant, String session, List<JsonNode> records) {
        for (JsonNode record : records) {
            JsonNode event = record.path("managedSession");
            if (!"message.committed".equals(event.path("kind").asText())
                    || !"user".equals(event.path("payload").path("role").asText())) {
                continue;
            }
            String identity = event.path("payload").path("messageId").asText();
            int separator = identity.lastIndexOf(':');
            if (!identity.startsWith("umsg_") || separator < 0) {
                continue;
            }
            String revisionText = identity.substring(separator + 1);
            if (revisionText.isEmpty() || revisionText.length() > 19
                    || !revisionText.chars().allMatch(character -> character >= '0' && character <= '9')) {
                continue;
            }
            long revision;
            try {
                revision = Long.parseLong(revisionText);
            } catch (NumberFormatException ignored) {
                continue;
            }
            if (revision < 1) {
                continue;
            }
            jdbc.update("UPDATE ma_user_message SET state = 'consumed', consumed_sequence = ? WHERE tenant_id = ?"
                            + " AND session_id = ? AND message_id = ? AND revision = ? AND turn_id IS NOT NULL"
                            + " AND state IN ('claimed', 'recovery_blocked', 'withdrawn')",
                    event.path("sequence").asLong(), tenant, session, identity.substring(0, separator), revision);
        }
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }
    private <T> T decode(String value, Class<T> type) {
        try {
            return json.readerFor(type).with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY,
                    DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readValue(value);
        } catch (JsonProcessingException error) {
            throw conflict("user_message_recovery_blocked");
        }
    }
    private List<Map<String, Object>> decodeInput(String value) {
        try {
            return json.readValue(value, INPUT);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }
    private static ManagedAgentException conflict(String code) {
        return new ManagedAgentException(409, code, "The user message queue changed or is unavailable.");
    }
    private static ManagedAgentException refusal(String code, String message) {
        return new ManagedAgentException(400, code, message);
    }
}
