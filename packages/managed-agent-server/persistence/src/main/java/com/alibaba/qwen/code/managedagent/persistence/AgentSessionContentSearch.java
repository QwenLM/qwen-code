package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionTitleHistory;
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
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Three-stage bounded full-text session search (titles, former-title history,
 * then message content) under the exact authorization and visibility predicates
 * of session listing.
 */
final class AgentSessionContentSearch {
    private static final Logger LOG = LoggerFactory.getLogger(AgentSessionContentSearch.class);
    static final int MAX_CONTENT_CANDIDATE_ROWS = 500;
    static final long MAX_EXTERNAL_BODY_BATCH_BYTES = 2L * 1024 * 1024;
    static final int MAX_EXTERNAL_BODY_BATCH_ROWS = 16;
    static final long MAX_EXTERNAL_BODY_TOTAL_BYTES = 16L * 1024 * 1024;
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

    private static final String AUTHORIZED_SESSION_WHERE = AgentStoreRows.AUTHORIZED_SESSION_WHERE;

    private final AgentStoreRows storeRows;
    private final WorktreeFiles worktreeFiles;
    private final JdbcTemplate jdbc;
    private final ObjectMapper objectMapper;
    private final Clock clock;
    private final ToolPublicationObjectStore objects;
    private final long maxExternalBodyBatchBytes;
    private final long maxExternalBodyTotalBytes;

    AgentSessionContentSearch(AgentStoreRows storeRows,
            WorktreeFiles worktreeFiles,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper,
            Clock clock) {
        this(storeRows, worktreeFiles, jdbc, objectMapper, clock, null,
                MAX_EXTERNAL_BODY_BATCH_BYTES, MAX_EXTERNAL_BODY_TOTAL_BYTES);
    }

    AgentSessionContentSearch(AgentStoreRows storeRows,
            WorktreeFiles worktreeFiles,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper,
            Clock clock,
            ToolPublicationObjectStore objects) {
        this(storeRows, worktreeFiles, jdbc, objectMapper, clock, objects,
                MAX_EXTERNAL_BODY_BATCH_BYTES, MAX_EXTERNAL_BODY_TOTAL_BYTES);
    }

    AgentSessionContentSearch(AgentStoreRows storeRows,
            WorktreeFiles worktreeFiles,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper,
            Clock clock,
            long maxExternalBodyBatchBytes,
            long maxExternalBodyTotalBytes) {
        this(storeRows, worktreeFiles, jdbc, objectMapper, clock, null,
                maxExternalBodyBatchBytes, maxExternalBodyTotalBytes);
    }

    AgentSessionContentSearch(AgentStoreRows storeRows,
            WorktreeFiles worktreeFiles,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper,
            Clock clock,
            ToolPublicationObjectStore objects,
            long maxExternalBodyBatchBytes,
            long maxExternalBodyTotalBytes) {
        this.storeRows = storeRows;
        this.worktreeFiles = worktreeFiles;
        this.jdbc = jdbc;
        this.objectMapper = objectMapper;
        this.clock = clock;
        this.objects = objects;
        this.maxExternalBodyBatchBytes = maxExternalBodyBatchBytes;
        this.maxExternalBodyTotalBytes = maxExternalBodyTotalBytes;
    }

    SessionSearchResult searchSessions(String tenantId, String actorId,
            String query, String archiveState, String workspaceId, int limit) {
        return searchSessions(tenantId, actorId, query, archiveState, workspaceId, false, limit);
    }

    SessionSearchResult searchSessions(String tenantId, String actorId,
            String query, String archiveState, String workspaceId,
            boolean unassignedOnly, int limit) {
        if (actorId != null) {
            ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        }
        long deadlineMillis = clock.millis() + SEARCH_DEADLINE_MILLIS;
        String archiveClause = archiveClause(archiveState);
        boolean filterWorkspace = !unassignedOnly && !StringUtils.isEmpty(workspaceId);
        String workspaceClause = unassignedOnly
                ? " AND ma_session.workspace_id IS NULL"
                : filterWorkspace ? " AND ma_session.workspace_id = ?" : "";
        String boundWorkspaceId = filterWorkspace ? workspaceId : null;
        List<Object> baseArguments = new ArrayList<>(4);
        baseArguments.add(tenantId);
        baseArguments.add(actorId);
        baseArguments.add(actorId);
        if (boundWorkspaceId != null) {
            baseArguments.add(boundWorkspaceId);
        }
        Map<String, JdbcSessionWorktreeStore.Row> worktrees = new LinkedHashMap<>();
        String privateClause;
        List<SessionRecord> titleRows;
        try {
            privateClause = ExternalPrivateWorkspaceGuard.notHiddenClause(
                    jdbc, tenantId, actorId, baseArguments, "ma_session.workspace_storage_id",
                    statementTimeoutSeconds(deadlineMillis));
            titleRows = findTitleMatches(
                    query, archiveClause, workspaceClause, privateClause, baseArguments,
                    limit, worktrees, deadlineMillis);
        } catch (QueryTimeoutException timeout) {
            LOG.debug("Session search ran out of budget for tenant {}", tenantId, timeout);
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

        boolean truncated = false;
        int remainingAfterTitle = limit - hits.size();
        try {
            List<SessionSearchHit> historyHits = findTitleHistoryMatches(
                    tenantId, query, archiveClause, workspaceClause, privateClause,
                    baseArguments, matchedIds, remainingAfterTitle, worktrees, deadlineMillis);
            if (historyHits.size() > remainingAfterTitle) {
                truncated = true;
                historyHits = historyHits.subList(0, remainingAfterTitle);
            }
            for (SessionSearchHit hit : historyHits) {
                hits.add(hit);
                matchedIds.add(hit.session().sessionId());
            }
        } catch (QueryTimeoutException timeout) {
            LOG.debug("Session title-history search ran out of budget for tenant {}", tenantId, timeout);
            truncated = true;
        }

        int remaining = limit - hits.size();
        ContentScan scan = truncated
                ? new ContentScan(Map.of(), true)
                : scanContentMatches(
                        tenantId, query, archiveClause, workspaceClause, privateClause, baseArguments,
                        matchedIds, remaining, deadlineMillis);
        truncated = truncated || scan.truncated();
        if (!scan.matches().isEmpty()) {
            Map<String, SessionRecord> loaded = Map.of();
            try {
                loaded = loadSessionsByIds(
                        archiveClause, workspaceClause, privateClause, baseArguments,
                        new ArrayList<>(scan.matches().keySet()), worktrees, deadlineMillis);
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

    Optional<SessionTitleHistory> getSessionTitleHistory(String tenantId, String sessionId) {
        return AgentSessionTitleHistory.read(jdbc, tenantId, sessionId);
    }

    private List<SessionSearchHit> findTitleHistoryMatches(String tenantId, String query,
            String archiveClause, String workspaceClause, String privateClause,
            List<Object> baseArguments, Set<String> alreadyMatched, int remaining,
            Map<String, JdbcSessionWorktreeStore.Row> worktrees, long deadlineMillis) {
        long candidateNow = clock.millis();
        if (candidateNow >= deadlineMillis) {
            throw new QueryTimeoutException("Session title history search exceeded its deadline");
        }
        int probeCap = Math.max(0, remaining) + 1;
        List<Object> arguments = new ArrayList<>(baseArguments);
        arguments.add(query);
        arguments.add(query);
        arguments.add(probeCap + alreadyMatched.size());
        List<TitleHistoryCandidate> candidates = jdbc.query(
                SESSION_SELECT_FROM + AUTHORIZED_SESSION_WHERE
                        + archiveClause + workspaceClause + privateClause
                        + " AND (EXISTS (SELECT 1 FROM ma_session_title_history h"
                        + " WHERE h.tenant_id = ma_session.tenant_id"
                        + " AND h.session_id = ma_session.session_id"
                        + " AND LOCATE(LOWER(?), LOWER(h.title)) > 0)"
                        + " OR (ma_session.title IS NOT NULL AND ma_session.title <> ''"
                        + " AND ma_session.opening_prompt IS NOT NULL AND ma_session.opening_prompt <> ''"
                        + " AND ma_session.title <> ma_session.opening_prompt"
                        + " AND LOCATE(LOWER(?), LOWER(ma_session.opening_prompt)) > 0))"
                        + " ORDER BY ma_session.gmt_modified DESC, ma_session.session_id DESC"
                        + " LIMIT ?",
                ToolPublicationRetentionStore.boundedParameters(
                        jdbc, remainingTimeoutSeconds(deadlineMillis, candidateNow),
                        arguments.toArray()),
                (result, index) -> {
                    SessionRecord session = storeRows.sessionListMapper.mapRow(result, index);
                    if (result.getString("worktree_worktree_id") != null) {
                        worktrees.put(session.sessionId(),
                                JdbcSessionWorktreeStore.readRow(result, "worktree_"));
                    }
                    return new TitleHistoryCandidate(session, result.getString("opening_prompt"));
                });
        Pattern pattern = Pattern.compile(Pattern.quote(query),
                Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
        List<SessionSearchHit> matched = new ArrayList<>();
        for (TitleHistoryCandidate candidate : candidates) {
            if (matched.size() >= probeCap) {
                break;
            }
            long loopNow = clock.millis();
            if (loopNow >= deadlineMillis) {
                throw new QueryTimeoutException("Session title history search exceeded its deadline");
            }
            SessionRecord session = candidate.session();
            if (alreadyMatched.contains(session.sessionId())) {
                continue;
            }
            var former = AgentSessionTitleHistory.findNewestMatchingFormerTitle(
                    jdbc, tenantId, session.sessionId(), session.title(),
                    candidate.openingPrompt(), query,
                    remainingTimeoutSeconds(deadlineMillis, loopNow));
            if (former.isEmpty()) {
                continue;
            }
            String text = former.get();
            Matcher matcher = pattern.matcher(text);
            if (!matcher.find()) {
                continue;
            }
            SessionSearchMatch match = buildSnippetMatch(
                    "title_history", text, matcher.start(), matcher.end(), null);
            matched.add(new SessionSearchHit(session, match));
        }
        return matched;
    }

    private List<SessionRecord> findTitleMatches(String query, String archiveClause,
            String workspaceClause, String privateClause, List<Object> baseArguments, int limit,
            Map<String, JdbcSessionWorktreeStore.Row> worktrees, long deadlineMillis) {
        List<Object> arguments = new ArrayList<>(baseArguments);
        arguments.add(query);
        arguments.add(limit + 1);
        return jdbc.query(
                SESSION_SELECT_FROM + AUTHORIZED_SESSION_WHERE
                        + archiveClause + workspaceClause + privateClause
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

    private ContentScan scanContentMatches(String tenantId, String query, String archiveClause,
            String workspaceClause, String privateClause, List<Object> baseArguments,
            Set<String> alreadyMatched, int remaining, long deadlineMillis) {
        List<Object> arguments = new ArrayList<>(baseArguments);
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
                            + privateClause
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
        Pattern pattern = Pattern.compile(Pattern.quote(query),
                Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
        Map<String, SessionSearchMatch> matches = new LinkedHashMap<>();
        List<MessageCandidate> externalCandidates = new ArrayList<>();
        boolean truncated = false;

        // Evaluate inline candidates before touching ma_resource BLOBs so
        // inline hits that already fill the limit cost zero external reads.
        for (int i = 0; i < scanCount; i++) {
            if (clock.millis() >= deadlineMillis) {
                truncated = true;
                break;
            }
            MessageCandidate candidate = candidates.get(i);
            if (candidate.bodyResourceRef() != null) {
                externalCandidates.add(candidate);
                continue;
            }
            if (alreadyMatched.contains(candidate.sessionId())) {
                continue;
            }
            if (recordCandidateMatch(candidate, candidate.partsJson(), pattern,
                    alreadyMatched, matches, remaining)) {
                truncated = true;
                break;
            }
        }
        if (!truncated && !externalCandidates.isEmpty()) {
            truncated = scanExternalCandidates(tenantId, externalCandidates, pattern,
                    alreadyMatched, matches, remaining, deadlineMillis);
        }
        if (candidateOverflow) {
            truncated = true;
        }
        return new ContentScan(matches, truncated);
    }

    private boolean scanExternalCandidates(String tenantId,
            List<MessageCandidate> externalCandidates, Pattern pattern,
            Set<String> alreadyMatched, Map<String, SessionSearchMatch> matches,
            int remaining, long deadlineMillis) {
        List<ExternalCandidate> candidates = new ArrayList<>();
        Set<ChildMessageBodyText.BodyRef> uniqueRefs = new LinkedHashSet<>();
        for (MessageCandidate candidate : externalCandidates) {
            if (alreadyMatched.contains(candidate.sessionId())) {
                continue;
            }
            String resourceId = bodyResourceId(candidate.bodyResourceRef());
            if (resourceId == null) {
                continue;
            }
            ChildMessageBodyText.BodyRef ref =
                    new ChildMessageBodyText.BodyRef(candidate.sessionId(), resourceId);
            candidates.add(new ExternalCandidate(candidate, ref));
            uniqueRefs.add(ref);
        }
        if (candidates.isEmpty()) {
            return false;
        }
        if (clock.millis() >= deadlineMillis) {
            return true;
        }

        Map<String, Long> bodyLengths;
        try {
            bodyLengths = ChildMessageBodyText.readBodyLengths(
                    jdbc, objects, tenantId, List.copyOf(uniqueRefs), statementTimeoutSeconds(deadlineMillis));
        } catch (QueryTimeoutException timeout) {
            LOG.debug("Session content body metadata read ran out of budget for tenant {}", tenantId, timeout);
            return true;
        }
        List<ExternalCandidate> pending = new ArrayList<>(candidates.size());
        for (ExternalCandidate item : candidates) {
            String key = ChildMessageBodyText.bodyKey(item.ref().sessionId(), item.ref().resourceId());
            if (bodyLengths.containsKey(key)) {
                pending.add(item);
            }
        }
        if (pending.isEmpty()) {
            return false;
        }

        int cursor = 0;
        long totalBytesRead = 0L;
        while (cursor < pending.size()) {
            if (clock.millis() >= deadlineMillis) {
                return true;
            }
            List<ExternalCandidate> batch = new ArrayList<>();
            List<ChildMessageBodyText.BodyRef> batchRefs = new ArrayList<>();
            Set<String> batchKeys = new HashSet<>();
            long batchBytes = 0L;
            boolean budgetExhausted = false;
            while (cursor < pending.size() && batchRefs.size() < MAX_EXTERNAL_BODY_BATCH_ROWS) {
                ExternalCandidate item = pending.get(cursor);
                if (alreadyMatched.contains(item.candidate().sessionId())) {
                    cursor++;
                    continue;
                }
                String key = ChildMessageBodyText.bodyKey(
                        item.ref().sessionId(), item.ref().resourceId());
                boolean alreadyInBatch = batchKeys.contains(key);
                long addedBytes = alreadyInBatch ? 0L : Math.max(0L, bodyLengths.get(key));
                if (!alreadyInBatch
                        && addedBytes > maxExternalBodyTotalBytes - totalBytesRead - batchBytes) {
                    budgetExhausted = true;
                    break;
                }
                if (!alreadyInBatch && !batch.isEmpty()
                        && addedBytes > maxExternalBodyBatchBytes - batchBytes) {
                    break;
                }
                batch.add(item);
                if (batchKeys.add(key)) {
                    batchRefs.add(item.ref());
                    batchBytes += addedBytes;
                }
                cursor++;
            }
            if (batch.isEmpty()) {
                return budgetExhausted;
            }
            Map<String, String> bodies;
            try {
                bodies = ChildMessageBodyText.readBodies(
                        jdbc, objects, tenantId, batchRefs, statementTimeoutSeconds(deadlineMillis),
                        clock, deadlineMillis);
            } catch (QueryTimeoutException timeout) {
                LOG.debug("Session content body read ran out of budget for tenant {}", tenantId, timeout);
                return true;
            }
            totalBytesRead += batchBytes;
            for (ExternalCandidate item : batch) {
                if (clock.millis() >= deadlineMillis) {
                    return true;
                }
                MessageCandidate candidate = item.candidate();
                if (alreadyMatched.contains(candidate.sessionId())) {
                    continue;
                }
                String rawJson = bodies.get(ChildMessageBodyText.bodyKey(
                        item.ref().sessionId(), item.ref().resourceId()));
                if (recordCandidateMatch(candidate, rawJson, pattern,
                        alreadyMatched, matches, remaining)) {
                    return true;
                }
            }
        }
        return false;
    }

    private boolean recordCandidateMatch(MessageCandidate candidate, String rawJson,
            Pattern pattern, Set<String> alreadyMatched,
            Map<String, SessionSearchMatch> matches, int remaining) {
        String plainText = extractPlainText(candidate.sessionId(), rawJson);
        if (plainText == null || plainText.isEmpty()) {
            return false;
        }
        Matcher matcher = pattern.matcher(plainText);
        if (!matcher.find()) {
            return false;
        }
        if (matches.size() >= remaining) {
            return true;
        }
        alreadyMatched.add(candidate.sessionId());
        matches.put(candidate.sessionId(), buildContentMatch(
                plainText, matcher.start(), matcher.end(), candidate.role()));
        return false;
    }

    private String extractPlainText(String sessionId, String rawJson) {
        if (rawJson == null || rawJson.isEmpty()) {
            return null;
        }
        List<ItemPartRecord> parts;
        try {
            parts = objectMapper.readValue(rawJson, AgentMessageProjection.PARTS_TYPE);
        } catch (IOException failure) {
            LOG.debug("Skipping unparseable message parts for session {}", sessionId, failure);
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
        return remainingTimeoutSeconds(deadlineMillis, clock.millis());
    }

    private static int remainingTimeoutSeconds(long deadlineMillis, long nowMillis) {
        return (int) Math.max(1L, (deadlineMillis - nowMillis + 999L) / 1_000L);
    }

    private Map<String, SessionRecord> loadSessionsByIds(String archiveClause,
            String workspaceClause, String privateClause, List<Object> baseArguments,
            List<String> sessionIds,
            Map<String, JdbcSessionWorktreeStore.Row> worktrees, long deadlineMillis) {
        List<Object> arguments = new ArrayList<>(baseArguments.size() + sessionIds.size());
        arguments.addAll(baseArguments);
        arguments.addAll(sessionIds);
        Map<String, SessionRecord> sessions = new HashMap<>(sessionIds.size() * 2);
        jdbc.query(
                SESSION_SELECT_FROM + AUTHORIZED_SESSION_WHERE
                        + archiveClause + workspaceClause + privateClause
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
        return buildSnippetMatch("content", plainText, matchStartRaw, matchEndRaw, role);
    }

    static SessionSearchMatch buildSnippetMatch(String field, String plainText,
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
        return new SessionSearchMatch(field, snippet.toString(), matchStart, matchEnd, role);
    }

    private static String collapseWhitespace(String value) {
        if (value.isEmpty()) {
            return value;
        }
        return WHITESPACE_RUN.matcher(value).replaceAll(" ");
    }

    private record TitleHistoryCandidate(SessionRecord session, String openingPrompt) {
    }

    private record MessageCandidate(String sessionId, String role,
            String partsJson, String bodyResourceRef) {
    }

    private record ExternalCandidate(MessageCandidate candidate,
            ChildMessageBodyText.BodyRef ref) {
    }

    private record ContentScan(Map<String, SessionSearchMatch> matches, boolean truncated) {
    }
}
