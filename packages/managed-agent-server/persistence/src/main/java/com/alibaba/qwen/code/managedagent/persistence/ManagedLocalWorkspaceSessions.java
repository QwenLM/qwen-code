package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.EventProjectionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellExportPage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceValues;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Supplier;

@Repository
@Profile("managed-local")
public class ManagedLocalWorkspaceSessions {
    private static final String VISIBLE = "SELECT session_id, title, creator_actor_key, owner_only, id, version, status"
            + " FROM ma_session"
            + " WHERE tenant_id = ? AND workspace_id = ? AND workspace_generation = ? AND workspace_storage_id = ?"
            + " AND session_kind = 'PUBLIC' AND status <> 'DELETED' AND deleted_at IS NULL AND retired_at IS NULL"
            + " AND parent_session_id IS NULL AND root_session_id IS NULL AND parent_child_run_id IS NULL"
            + " AND child_depth IS NULL AND memory_store_id IS NULL AND owner_actor_key = creator_actor_key"
            + " AND (owner_only = 0 OR owner_actor_key = ?)";
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final EventProjectionStore events;
    private final ObjectMapper mapper;

    public ManagedLocalWorkspaceSessions(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            EventProjectionStore events,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.jdbc = jdbc;
        this.events = events;
        this.mapper = mapper;
        transaction = new TransactionTemplate(manager);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
    }

    public Map<String, Object> query(TenantContext caller, String workspace, String cursor, int limit) {
        if (cursor != null && !validSessionId(cursor)) {
            throw new ManagedAgentException(400, "invalid_cursor", "Invalid Session cursor.");
        }
        return transaction.execute(status -> {
            Binding binding = requireWorkspace(caller, workspace);
            var rows = jdbc.query(VISIBLE + " AND session_id > ? ORDER BY session_id LIMIT ?",
                    (row, index) -> {
                        boolean mine = caller.actorId().equals(row.getString("creator_actor_key"));
                        boolean canShare = mine && binding.access().atLeast(WorkspaceAccess.OPERATOR);
                        boolean shared = !row.getBoolean("owner_only");
                        String title = row.getString("title");
                        return Map.<String, Object>of("sessionId", row.getString("session_id"),
                                "title", title == null ? "" : title, "shared", shared,
                                "mine", mine, "canShare", canShare,
                                "canChat", canShare && !shared && "ACTIVE".equals(row.getString("status")));
                    }, caller.tenantId(), workspace, binding.generation(), binding.storage(), caller.actorId(),
                    cursor == null ? "" : cursor, limit + 1);
            if (rows.size() <= limit) {
                return Map.of("data", rows, "hasMore", false);
            }
            return Map.of("data", rows.subList(0, limit), "hasMore", true,
                    "nextCursor", rows.get(limit - 1).get("sessionId"));
        });
    }

    public WebShellExportPage read(TenantContext caller, String workspace, String session,
            Supplier<WebShellExportPage> transcript) {
        return transaction.execute(status -> {
            requireSession(caller, workspace, session, false);
            return transcript.get();
        });
    }

    public Map<String, Boolean> share(TenantContext caller, String workspace, String session, boolean shared) {
        return transaction.execute(status -> {
            var current = requireSession(caller, workspace, session, true);
            jdbc.update("UPDATE ma_session SET owner_only = ?, version = version + 1, gmt_modified = "
                    + ManagedSchemaTime.SQL_NOW + " WHERE tenant_id = ? AND session_id = ? AND owner_only = ?",
                    shared ? 0 : 1, caller.tenantId(), session, shared ? 1 : 0);
            return Map.of("shared", shared, "canChat", !shared && current.active());
        });
    }

    public Map<String, Object> chatContext(TenantContext caller, String workspace, String session) {
        return transaction.execute(status -> {
            ChatState state = requireChat(caller, workspace, session);
            var messages = jdbc.query("SELECT turn_id, source_key, event_type, data_json FROM ma_public_event"
                    + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''"
                    + " AND turn_id LIKE 'localchat!_%' ESCAPE '!'"
                    + " AND event_type IN ('item.input.added', 'item.output_text.delta')"
                    + " ORDER BY sequence_id DESC LIMIT 20", (row, index) -> {
                        boolean user = "item.input.added".equals(row.getString("event_type"));
                        String role = user ? "user" : "assistant";
                        if (!(row.getString("turn_id") + ":" + role).equals(row.getString("source_key"))) {
                            return null;
                        }
                        try {
                            var data = mapper.readTree(row.getString("data_json"));
                            var block = user ? data.path("input").path(0) : data;
                            if (user && (data.path("input").size() != 1 || block.size() != 2
                                    || !"text".equals(block.path("type").textValue()))) {
                                return null;
                            }
                            if (data.size() != (user ? 3 : 1)) {
                                return null;
                            }
                            String text = block.path("text").textValue();
                            return text == null ? null : Map.of("role", role, "content", text);
                        } catch (JsonProcessingException error) {
                            throw new IllegalStateException("Invalid local chat event.", error);
                        }
                    }, caller.tenantId(), session);
            messages.removeIf(Objects::isNull);
            return Map.of("version", state.version(), "messages", messages.reversed());
        });
    }

    public void chatCommit(TenantContext caller, String workspace, String session, String version,
            String input, String reply) {
        transaction.executeWithoutResult(status -> {
            ChatState state = requireChat(caller, workspace, session);
            if (!state.version().equals(version)) {
                throw new ManagedAgentException(409, "chat_conflict", "Session changed. Reload chat context.");
            }
            String tenant = caller.tenantId();
            String pair = AgentStoreRows.publicId("localchat");
            events.appendPublicEventIfAbsent(tenant, session, pair, "item.input.added",
                    AgentEventJournal.acceptedData(pair, List.of(Map.of("type", "text", "text", input))),
                    false, pair + ":user");
            events.appendPublicEventIfAbsent(tenant, session, pair, "item.output_text.delta",
                    Map.of("text", reply), false, pair + ":assistant");
            // The terminal event settles the assistant projection and bumps the session version without a ma_turn.
            events.appendPublicEventIfAbsent(tenant, session, pair, "turn.completed",
                    Map.of("turnId", pair), true, pair + ":end");
            long target = state.tail() + 3;
            while (true) {
                var batch = events.materializeNextBatch(tenant, session, 64);
                if (batch.coveredSequence() >= target) {
                    break;
                }
                if (!batch.advanced()) {
                    throw new ManagedAgentException(409, "message_projection_pending",
                            "Transcript is not current.");
                }
            }
        });
    }

    private ChatState requireChat(TenantContext caller, String workspace, String session) {
        Binding binding = requireWorkspace(caller, workspace);
        List<ChatSession> rows = validSessionId(session)
                ? jdbc.query(VISIBLE + " AND session_id = ? FOR UPDATE",
                        (row, index) -> new ChatSession(
                                caller.actorId().equals(row.getString("creator_actor_key")),
                                !row.getBoolean("owner_only"),
                                "ACTIVE".equals(row.getString("status")),
                                row.getLong("id"), row.getLong("version")),
                        caller.tenantId(), workspace, binding.generation(), binding.storage(), caller.actorId(), session)
                : List.of();
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "Session not found.");
        }
        ChatSession current = rows.getFirst();
        if (!current.mine() || current.shared() || !current.active()) {
            throw new ManagedAgentException(409, "session_not_chattable", "Session is not available for chat.");
        }
        if (!binding.access().atLeast(WorkspaceAccess.OPERATOR)) {
            throw new ManagedAgentException(403, "chat_forbidden", "Session chat is not permitted.");
        }
        long tail = jdbc.queryForObject("SELECT last_sequence FROM ma_event_stream WHERE tenant_id = ?"
                + " AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = '' FOR UPDATE",
                Long.class, caller.tenantId(), session);
        return new ChatState(DigestUtils.sha256Hex(
                current.id() + ":" + current.version() + ":" + binding.grantId() + ":" + tail), tail);
    }

    private record ChatState(String version, long tail) {
    }

    private record ChatSession(boolean mine, boolean shared, boolean active, long id, long version) {
    }

    private record SessionState(String creator, boolean active) {
    }

    private SessionState requireSession(TenantContext caller, String workspace, String session, boolean share) {
        Binding binding = requireWorkspace(caller, workspace);
        List<SessionState> rows = validSessionId(session)
                ? jdbc.query(VISIBLE + " AND session_id = ?" + (share ? " FOR UPDATE" : JdbcLockClauses.share(jdbc)),
                        (row, index) -> new SessionState(row.getString("creator_actor_key"),
                                "ACTIVE".equals(row.getString("status"))),
                        caller.tenantId(), workspace, binding.generation(), binding.storage(), caller.actorId(), session)
                : List.of();
        if (rows.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "Session not found.");
        }
        if (share && (!binding.access().atLeast(WorkspaceAccess.OPERATOR)
                || !caller.actorId().equals(rows.getFirst().creator()))) {
            throw new ManagedAgentException(403, "share_forbidden", "Session sharing is not permitted.");
        }
        return rows.getFirst();
    }

    private Binding requireWorkspace(TenantContext caller, String workspace) {
        String actor = caller.requireActorId();
        if (WorkspaceValues.isIdentifier(workspace)) {
            var bindings = jdbc.query("SELECT w.workspace_generation, w.storage_id, a.role, a.id FROM ma_workspace w"
                    + " JOIN ma_storage s ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                    + " JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                    + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.state = 'ACTIVE' AND w.workspace_kind = 'ROOT'"
                    + " AND s.storage_kind = 'LOCAL' AND s.registration_state = 'REGISTERED'"
                    + " AND a.actor_id = ? AND a.role IN ('READER', 'OPERATOR', 'OWNER')" + JdbcLockClauses.share(jdbc),
                    (row, index) -> new Binding(row.getLong(1), row.getString(2), WorkspaceAccess.valueOf(row.getString(3)),
                            row.getLong(4)),
                    caller.tenantId(), workspace, actor);
            if (bindings.size() == 1) {
                return bindings.getFirst();
            }
        }
        throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
    }

    private static boolean validSessionId(String session) {
        return WorkspaceValues.isIdentifier(session) && session.length() <= 64;
    }

    private record Binding(long generation, String storage, WorkspaceAccess access, long grantId) {
    }
}
