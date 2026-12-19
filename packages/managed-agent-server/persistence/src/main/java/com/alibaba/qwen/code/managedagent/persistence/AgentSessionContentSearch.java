package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchHit;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchMatch;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionSearchResult;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Two-stage bounded full-text session search (titles, then message content)
 * under the exact authorization and visibility predicates of session listing.
 */
final class AgentSessionContentSearch {
    private static final Logger LOG = LoggerFactory.getLogger(AgentSessionContentSearch.class);
    static final int MAX_CONTENT_CANDIDATE_ROWS = 500;
    private static final long SEARCH_DEADLINE_MILLIS = 5_000L;
    private static final int SNIPPET_BEFORE_CHARS = 60;
    private static final int SNIPPET_AFTER_CHARS = 140;
    private static final Set<String> TEXT_PART_TYPES = Set.of("input_text", "output_text", "text");
    private static final Pattern WHITESPACE_RUN = Pattern.compile("\\s+");
    private static final SessionSearchMatch TITLE_MATCH =
            new SessionSearchMatch("title", null, null, null, null);

    private static final String SESSION_SELECT_FROM =
            "SELECT ma_session.tenant_id, ma_session.session_id, ma_session.agent_id,"
                    + " ma_session.agent_revision, ma_session.title, ma_session.status,"
                    + " ma_session.harness_boot_id, ma_session.harness_event_epoch, ma_session.harness_last_event_id,"
                    + " ma_session.gmt_create, ma_session.gmt_modified, ma_session.deleted_at, ma_session.version,"
                    + " ma_session.approval_mode, ma_session.tool_profile, ma_session.agent_definition_digest,"
                    + " ma_session.public_child_agents_version, ma_session.model_config_digest, ma_session.memory_store_id,"
                    + " ma_session.owner_only, ma_session.preview, ma_session.workspace_id, ma_session.workspace_generation,"
                    + " ma_session.workspace_storage_id, ma_session.workspace_config_ref, ma_session.workspace_policy_ref,"
                    + " ma_session.context_config_ref, ma_session.context_revision, ma_session.cwd_relative,"
                    + " COALESCE(es.last_sequence, 0) AS list_last_sequence,"
                    + " COALESCE(es.replay_floor_sequence, 0) AS list_floor_sequence,"
                    + " w.tenant_id AS worktree_tenant_id, w.session_id AS worktree_session_id,"
                    + " w.workspace_id AS worktree_workspace_id, w.worktree_id AS worktree_worktree_id,"
                    + " w.state AS worktree_state, w.plan_json AS worktree_plan_json,"
                    + " w.identity_json AS worktree_identity_json, w.operation_id AS worktree_operation_id,"
                    + " w.revision AS worktree_revision, w.failure_code AS worktree_failure_code,"
                    + " w.owner_actor_key AS worktree_owner_actor_key, o.claim_owner AS worktree_claim_owner,"
                    + " o.claim_generation AS worktree_claim_generation, o.claim_until AS worktree_claim_until,"
                    + " o.phase AS worktree_phase, o.attempt_count AS worktree_attempt_count FROM"
                    + " ma_session LEFT JOIN ma_event_stream es ON es.tenant_id ="
                    + " ma_session.tenant_id AND es.session_id = ma_session.session_id AND"
                    + " es.stream_kind = 'SESSION' AND es.stream_id = ''"
                    + " LEFT JOIN ma_session_worktree w ON w.tenant_id = ma_session.tenant_id"
                    + " AND w.session_id = ma_session.session_id LEFT JOIN ma_operation o"
                    + " ON o.operation_kind = 'SESSION_WORKTREE' AND o.tenant_id = w.tenant_id"
                    + " AND o.operation_id = w.operation_id";

    private static final String AUTHORIZED_SESSION_WHERE =
            " WHERE ma_session.session_kind = 'PUBLIC' AND ma_session.tenant_id = ? AND"
                    + " ma_session.status <> 'DELETED' AND (ma_session.workspace_id IS NULL OR EXISTS (SELECT 1"
                    + " FROM ma_workspace_access wa WHERE wa.tenant_id ="
                    + " ma_session.tenant_id AND wa.workspace_id = ma_session.workspace_id"
                    + " AND wa.actor_id = ? AND wa.role IN ('READER', 'OPERATOR',"
                    + " 'OWNER'))) AND (ma_session.owner_only = 0 OR"
                    + " COALESCE(ma_session.owner_actor_key, ma_session.creator_actor_key) = ?)";

    private final AgentStoreRows storeRows;
    private final WorktreeFiles worktreeFiles;
    private final JdbcTemplate jdbc;
    private final ObjectMapper objectMapper;
    private final Clock clock;

    AgentSessionContentSearch(AgentStoreRows storeRows,
            WorktreeFiles worktreeFiles,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper,
            Clock clock) {
        this.storeRows = storeRows;
        this.worktreeFiles = worktreeFiles;
        this.jdbc = jdbc;
        this.objectMapper = objectMapper;
        this.clock = clock;
    }

    SessionSearchResult searchSessions(String tenantId, String actorId,
            String query, String archiveState, String workspaceId, int limit) {
        if (actorId != null) {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        }
        long deadlineMillis = clock.millis() + SEARCH_DEADLINE_MILLIS;
        String archiveClause = archiveClause(archiveState);
        boolean filterWorkspace = !StringUtils.isEmpty(workspaceId);
        String workspaceClause = filterWorkspace ? " AND ma_session.workspace_id = ?" : "";

        Map<String, JdbcSessionWorktreeStore.Row> worktrees = new LinkedHashMap<>();
        List<SessionRecord> titleRows = findTitleMatches(
                tenantId, actorId, query, archiveClause, workspaceClause,
                filterWorkspace ? workspaceId : null, limit, worktrees);
        if (titleRows.size() > limit) {
            List<SessionRecord> capped = titleRows.subList(0, limit);
            List<SessionSearchHit> hits = capped.stream()
                    .map(session -> new SessionSearchHit(session, TITLE_MATCH))
                    .toList();
            return new SessionSearchResult(hits, true,
                    descriptors(capped, worktrees));
        }

        List<SessionSearchHit> hits = new ArrayList<>(limit);
        Set<String> matchedIds = new HashSet<>();
        for (SessionRecord session : titleRows) {
            hits.add(new SessionSearchHit(session, TITLE_MATCH));
            matchedIds.add(session.sessionId());
        }

        int remaining = limit - hits.size();
        ContentScan scan = scanContentMatches(
                tenantId, actorId, query, archiveClause, workspaceClause,
                filterWorkspace ? workspaceId : null,
                matchedIds, remaining, deadlineMillis);
        boolean truncated = scan.truncated();
        if (!scan.matches().isEmpty()) {
            Map<String, SessionRecord> loaded = loadSessionsByIds(
                    tenantId, new ArrayList<>(scan.matches().keySet()), worktrees);
            for (Map.Entry<String, SessionSearchMatch> entry : scan.matches().entrySet()) {
                SessionRecord session = loaded.get(entry.getKey());
                if (session != null) {
                    hits.add(new SessionSearchHit(session, entry.getValue()));
                }
            }
        }

        List<SessionRecord> allSessions = hits.stream()
                .map(SessionSearchHit::session)
                .toList();
        return new SessionSearchResult(List.copyOf(hits), truncated,
                descriptors(allSessions, worktrees));
    }

    private List<SessionRecord> findTitleMatches(String tenantId, String actorId,
            String query, String archiveClause, String workspaceClause,
            String workspaceId, int limit,
            Map<String, JdbcSessionWorktreeStore.Row> worktrees) {
        List<Object> arguments = new ArrayList<>();
        arguments.add(tenantId);
        arguments.add(actorId);
        arguments.add(actorId);
        if (workspaceId != null) {
            arguments.add(workspaceId);
        }
        arguments.add(query);
        arguments.add(limit + 1);
        return jdbc.query(
                SESSION_SELECT_FROM + AUTHORIZED_SESSION_WHERE
                        + archiveClause + workspaceClause
                        + " AND LOCATE(LOWER(?), LOWER(COALESCE(ma_session.title, ''))) > 0"
                        + " ORDER BY ma_session.gmt_modified DESC, ma_session.session_id DESC"
                        + " LIMIT ?",
                (result, index) -> {
                    SessionRecord session = storeRows.sessionListMapper.mapRow(result, index);
                    if (result.getString("worktree_worktree_id") != null) {
                        worktrees.put(session.sessionId(),
                                JdbcSessionWorktreeStore.readRow(result, "worktree_"));
                    }
                    return session;
                },
                arguments.toArray());
    }

    private ContentScan scanContentMatches(String tenantId, String actorId,
            String query, String archiveClause, String workspaceClause,
            String workspaceId, Set<String> alreadyMatched,
            int remaining, long deadlineMillis) {
        List<Object> arguments = new ArrayList<>();
        arguments.add(tenantId);
        arguments.add(actorId);
        arguments.add(actorId);
        if (workspaceId != null) {
            arguments.add(workspaceId);
        }
        arguments.add(jsonStringFragment(query));
        arguments.add(MAX_CONTENT_CANDIDATE_ROWS + 1);

        List<MessageCandidate> candidates = jdbc.query(
                "SELECT m.session_id, m.item_role, m.parts_json, m.body_resource_ref"
                        + " FROM ma_message m"
                        + " JOIN ma_session ON ma_session.tenant_id = m.tenant_id"
                        + " AND ma_session.session_id = m.session_id"
                        + AUTHORIZED_SESSION_WHERE + archiveClause + workspaceClause
                        + " AND m.item_type = 'message'"
                        + " AND m.item_role IN ('user', 'assistant')"
                        + " AND (LOCATE(LOWER(?), LOWER(m.parts_json)) > 0"
                        + " OR m.body_resource_ref IS NOT NULL)"
                        + " ORDER BY ma_session.gmt_modified DESC, ma_session.session_id DESC,"
                        + " m.last_sequence DESC"
                        + " LIMIT ?",
                (result, index) -> new MessageCandidate(
                        result.getString("session_id"),
                        result.getString("item_role"),
                        result.getString("parts_json"),
                        result.getString("body_resource_ref")),
                arguments.toArray());

        boolean candidateOverflow = candidates.size() > MAX_CONTENT_CANDIDATE_ROWS;
        int scanCount = Math.min(candidates.size(), MAX_CONTENT_CANDIDATE_ROWS);
        Pattern pattern = Pattern.compile(Pattern.quote(query),
                Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
        Map<String, SessionSearchMatch> matches = new LinkedHashMap<>();
        boolean truncated = false;

        for (int i = 0; i < scanCount; i++) {
            if (clock.millis() >= deadlineMillis) {
                truncated = true;
                break;
            }
            MessageCandidate candidate = candidates.get(i);
            if (alreadyMatched.contains(candidate.sessionId())) {
                continue;
            }
            String plainText = extractPlainText(tenantId, candidate);
            if (plainText == null || plainText.isEmpty()) {
                continue;
            }
            Matcher matcher = pattern.matcher(plainText);
            if (!matcher.find()) {
                continue;
            }
            if (matches.size() >= remaining) {
                truncated = true;
                break;
            }
            alreadyMatched.add(candidate.sessionId());
            matches.put(candidate.sessionId(), buildContentMatch(
                    plainText, matcher.start(), matcher.end(), candidate.role()));
        }
        if (candidateOverflow) {
            truncated = true;
        }
        return new ContentScan(matches, truncated);
    }

    private String extractPlainText(String tenantId, MessageCandidate candidate) {
        String rawJson;
        if (candidate.bodyResourceRef() != null) {
            rawJson = readExternalBody(tenantId, candidate.sessionId(), candidate.bodyResourceRef());
            if (rawJson == null) {
                return null;
            }
        } else {
            rawJson = candidate.partsJson();
        }
        if (rawJson == null || rawJson.isEmpty()) {
            return null;
        }
        List<ItemPartRecord> parts;
        try {
            parts = objectMapper.readValue(rawJson, AgentMessageProjection.PARTS_TYPE);
        } catch (IOException failure) {
            LOG.debug("Skipping unparseable message parts for session {}", candidate.sessionId(), failure);
            return null;
        }
        if (parts == null || parts.isEmpty()) {
            return null;
        }
        StringBuilder text = new StringBuilder();
        for (ItemPartRecord part : parts) {
            if (part == null || !TEXT_PART_TYPES.contains(part.type())) {
                continue;
            }
            String value = part.text();
            if (value == null || value.isEmpty()) {
                continue;
            }
            if (!text.isEmpty()) {
                text.append('\n');
            }
            text.append(value);
        }
        return text.toString();
    }

    private String readExternalBody(String tenantId, String sessionId, String resourceRef) {
        try {
            List<String> components = ManagedIdentityRef.decode(
                    resourceRef.getBytes(StandardCharsets.US_ASCII));
            if (components.size() < 3) {
                return null;
            }
            return ChildMessageBodyText.read(jdbc, tenantId, sessionId, components.get(2));
        } catch (RuntimeException failure) {
            LOG.debug("Skipping unavailable external message body for session {}", sessionId, failure);
            return null;
        }
    }

    private Map<String, SessionRecord> loadSessionsByIds(String tenantId,
            List<String> sessionIds,
            Map<String, JdbcSessionWorktreeStore.Row> worktrees) {
        List<Object> arguments = new ArrayList<>(sessionIds.size() + 1);
        arguments.add(tenantId);
        arguments.addAll(sessionIds);
        Map<String, SessionRecord> sessions = new HashMap<>(sessionIds.size() * 2);
        jdbc.query(
                SESSION_SELECT_FROM
                        + " WHERE ma_session.session_kind = 'PUBLIC'"
                        + " AND ma_session.tenant_id = ?"
                        + " AND ma_session.status <> 'DELETED'"
                        + " AND ma_session.session_id IN ("
                        + AgentStoreRows.placeholders(sessionIds.size()) + ")",
                result -> {
                    SessionRecord session = storeRows.sessionListMapper.mapRow(result, 0);
                    sessions.put(session.sessionId(), session);
                    if (result.getString("worktree_worktree_id") != null) {
                        worktrees.put(session.sessionId(),
                                JdbcSessionWorktreeStore.readRow(result, "worktree_"));
                    }
                },
                arguments.toArray());
        return sessions;
    }

    private Map<String, JdbcSessionWorktreeStore.Descriptor> descriptors(
            List<SessionRecord> sessions,
            Map<String, JdbcSessionWorktreeStore.Row> worktrees) {
        var selected = sessions.stream()
                .map(session -> worktrees.get(session.sessionId()))
                .filter(Objects::nonNull)
                .toList();
        return JdbcSessionWorktreeStore.descriptors(worktreeFiles, jdbc, selected);
    }

    private String jsonStringFragment(String query) {
        try {
            String serialized = objectMapper.writeValueAsString(query);
            return serialized.substring(1, serialized.length() - 1);
        } catch (IOException failure) {
            return query;
        }
    }

    private static String archiveClause(String archiveState) {
        return switch (archiveState) {
            case "archived" -> " AND ma_session.status = 'ARCHIVED'";
            case "unarchived" -> " AND ma_session.status <> 'ARCHIVED'";
            default -> "";
        };
    }

    static SessionSearchMatch buildContentMatch(String plainText,
            int matchStartRaw, int matchEndRaw, String role) {
        int windowStart = Math.max(0, matchStartRaw - SNIPPET_BEFORE_CHARS);
        if (windowStart > 0 && windowStart < matchStartRaw
                && Character.isLowSurrogate(plainText.charAt(windowStart))) {
            windowStart++;
        }
        int windowEnd = Math.min(plainText.length(), matchEndRaw + SNIPPET_AFTER_CHARS);
        if (windowEnd < plainText.length() && windowEnd > matchEndRaw
                && Character.isHighSurrogate(plainText.charAt(windowEnd - 1))) {
            windowEnd--;
        }
        boolean trimmedStart = windowStart > 0;
        boolean trimmedEnd = windowEnd < plainText.length();

        String prefix = collapseWhitespace(plainText.substring(windowStart, matchStartRaw));
        if (!trimmedStart && prefix.startsWith(" ")) {
            prefix = prefix.substring(1);
        }
        String matched = collapseWhitespace(plainText.substring(matchStartRaw, matchEndRaw));
        String suffix = collapseWhitespace(plainText.substring(matchEndRaw, windowEnd));
        if (!trimmedEnd && suffix.endsWith(" ")) {
            suffix = suffix.substring(0, suffix.length() - 1);
        }

        StringBuilder snippet = new StringBuilder(
                prefix.length() + matched.length() + suffix.length() + 2);
        if (trimmedStart) {
            snippet.append('\u2026');
        }
        snippet.append(prefix);
        int matchStart = snippet.length();
        snippet.append(matched);
        int matchEnd = snippet.length();
        snippet.append(suffix);
        if (trimmedEnd) {
            snippet.append('\u2026');
        }
        return new SessionSearchMatch("content", snippet.toString(), matchStart, matchEnd, role);
    }

    private static String collapseWhitespace(String value) {
        if (value.isEmpty()) {
            return value;
        }
        return WHITESPACE_RUN.matcher(value).replaceAll(" ");
    }

    private record MessageCandidate(String sessionId, String role,
            String partsJson, String bodyResourceRef) {
    }

    private record ContentScan(Map<String, SessionSearchMatch> matches, boolean truncated) {
    }
}
