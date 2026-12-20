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
import org.springframework.dao.QueryTimeoutException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Comparator;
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
    private static final Comparator<SessionRecord> SESSION_RECENCY =
            Comparator.<SessionRecord>comparingLong(SessionRecord::updatedAt).reversed()
                    .thenComparing(SessionRecord::sessionId, Comparator.reverseOrder());

    private static final String SESSION_SELECT_FROM = AgentStoreRows.SESSION_LIST_SELECT_FROM;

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
        List<SessionRecord> titleRows;
        try {
            titleRows = findTitleMatches(
                    tenantId, actorId, query, archiveClause, workspaceClause,
                    filterWorkspace ? workspaceId : null, limit, worktrees, deadlineMillis);
        } catch (QueryTimeoutException timeout) {
            LOG.debug("Session title search ran out of budget for tenant {}", tenantId, timeout);
            return new SessionSearchResult(List.of(), true, Map.of());
        }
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
            Map<String, SessionRecord> loaded = Map.of();
            try {
                loaded = loadSessionsByIds(
                        tenantId, new ArrayList<>(scan.matches().keySet()), worktrees, deadlineMillis);
            } catch (QueryTimeoutException timeout) {
                LOG.debug("Session search hydration ran out of budget for tenant {}", tenantId, timeout);
                truncated = true;
            }
            // The scan visits probable matches first, so restore the recency order
            // callers see from session listing before returning the selected hits.
            for (SessionRecord session : loaded.values().stream().sorted(SESSION_RECENCY).toList()) {
                hits.add(new SessionSearchHit(session, scan.matches().get(session.sessionId())));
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
            Map<String, JdbcSessionWorktreeStore.Row> worktrees, long deadlineMillis) {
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
                ToolPublicationRetentionStore.boundedParameters(
                        jdbc, statementTimeoutSeconds(deadlineMillis), arguments.toArray()),
                (result, index) -> {
                    SessionRecord session = storeRows.sessionListMapper.mapRow(result, index);
                    if (result.getString("worktree_worktree_id") != null) {
                        worktrees.put(session.sessionId(),
                                JdbcSessionWorktreeStore.readRow(result, "worktree_"));
                    }
                    return session;
                });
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
        String fragment = jsonStringFragment(query);
        arguments.add(fragment);
        arguments.add(fragment);
        arguments.add(MAX_CONTENT_CANDIDATE_ROWS + 1);

        List<MessageCandidate> candidates;
        try {
            candidates = jdbc.query(
                    "SELECT m.session_id, m.item_role, m.parts_json, m.body_resource_ref"
                            + " FROM ma_message m"
                            + " JOIN ma_session ON ma_session.tenant_id = m.tenant_id"
                            + " AND ma_session.session_id = m.session_id"
                            + AUTHORIZED_SESSION_WHERE + archiveClause + workspaceClause
                            + " AND m.item_type = 'message'"
                            + " AND m.item_role IN ('user', 'assistant')"
                            + " AND (LOCATE(LOWER(?), LOWER(m.parts_json)) > 0"
                            + " OR m.body_resource_ref IS NOT NULL)"
                            // Probable matches first: an externalized body only maybe holds the
                            // query, so it must not consume the row cap ahead of a LOCATE hit.
                            + " ORDER BY CASE WHEN LOCATE(LOWER(?), LOWER(m.parts_json)) > 0"
                            + " THEN 0 ELSE 1 END, ma_session.gmt_modified DESC,"
                            + " ma_session.session_id DESC, m.last_sequence DESC"
                            + " LIMIT ?",
                    ToolPublicationRetentionStore.boundedParameters(
                            jdbc, statementTimeoutSeconds(deadlineMillis), arguments.toArray()),
                    (result, index) -> new MessageCandidate(
                            result.getString("session_id"),
                            result.getString("item_role"),
                            result.getString("parts_json"),
                            result.getString("body_resource_ref")));
        } catch (QueryTimeoutException timeout) {
            LOG.debug("Session content search ran out of budget for tenant {}", tenantId, timeout);
            return new ContentScan(Map.of(), true);
        }

        boolean candidateOverflow = candidates.size() > MAX_CONTENT_CANDIDATE_ROWS;
        int scanCount = Math.min(candidates.size(), MAX_CONTENT_CANDIDATE_ROWS);
        Map<String, String> bodies;
        boolean bodiesTruncated = false;
        try {
            bodies = prefetchBodies(tenantId, candidates, scanCount, deadlineMillis);
        } catch (QueryTimeoutException timeout) {
            LOG.debug("Session content body read ran out of budget for tenant {}", tenantId, timeout);
            bodies = Map.of();
            bodiesTruncated = true;
        }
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
            String plainText = extractPlainText(candidate, bodies);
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
        if (candidateOverflow || bodiesTruncated) {
            truncated = true;
        }
        return new ContentScan(matches, truncated);
    }

    private Map<String, String> prefetchBodies(String tenantId,
            List<MessageCandidate> candidates, int scanCount, long deadlineMillis) {
        List<ChildMessageBodyText.BodyRef> refs = new ArrayList<>();
        for (int i = 0; i < scanCount; i++) {
            MessageCandidate candidate = candidates.get(i);
            String resourceId = bodyResourceId(candidate.bodyResourceRef());
            if (resourceId != null) {
                refs.add(new ChildMessageBodyText.BodyRef(candidate.sessionId(), resourceId));
            }
        }
        return ChildMessageBodyText.readBodies(
                jdbc, tenantId, refs, statementTimeoutSeconds(deadlineMillis));
    }

    private String extractPlainText(MessageCandidate candidate, Map<String, String> bodies) {
        String rawJson;
        if (candidate.bodyResourceRef() != null) {
            String resourceId = bodyResourceId(candidate.bodyResourceRef());
            rawJson = resourceId == null ? null
                    : bodies.get(ChildMessageBodyText.bodyKey(candidate.sessionId(), resourceId));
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
            if (part == null || part.type() == null
                    || !TEXT_PART_TYPES.contains(part.type())) {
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

    private static String bodyResourceId(String resourceRef) {
        if (resourceRef == null) {
            return null;
        }
        try {
            List<String> components = ManagedIdentityRef.decode(
                    resourceRef.getBytes(StandardCharsets.US_ASCII));
            return components.size() >= 3 ? components.get(2) : null;
        } catch (RuntimeException failure) {
            LOG.debug("Skipping unreadable external message body reference", failure);
            return null;
        }
    }

    /**
     * The Java scan deadline cannot stop a non-sargable LOCATE scan holding a
     * pool connection, and a client abort does not cancel JDBC execution, so
     * each statement is bounded by the budget left when it starts.
     */
    private int statementTimeoutSeconds(long deadlineMillis) {
        return (int) Math.max(1L, (deadlineMillis - clock.millis() + 999L) / 1_000L);
    }

    private Map<String, SessionRecord> loadSessionsByIds(String tenantId,
            List<String> sessionIds,
            Map<String, JdbcSessionWorktreeStore.Row> worktrees, long deadlineMillis) {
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
                ToolPublicationRetentionStore.boundedParameters(
                        jdbc, statementTimeoutSeconds(deadlineMillis), arguments.toArray()),
                result -> {
                    SessionRecord session = storeRows.sessionListMapper.mapRow(result, 0);
                    sessions.put(session.sessionId(), session);
                    if (result.getString("worktree_worktree_id") != null) {
                        worktrees.put(session.sessionId(),
                                JdbcSessionWorktreeStore.readRow(result, "worktree_"));
                    }
                });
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
