package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellShellResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetailsBatchEntry;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetailsBatchResponse;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolDetailsStore;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

@Repository
public class JdbcManagedToolDetailsStore
        implements ManagedToolDetailsStore {
    private static final int READ_LIMIT = 8 * 1024 * 1024;
    private static final int BATCH_READ_LIMIT = 16 * 1024 * 1024;
    private static final int MAX_SCAN_PAGES = 512;
    private static final int MAX_RESPONSE_BYTES = 1024 * 1024;
    private static final String LIMIT_EXCEEDED_CODE = "tool_details_limit";
    private static final String NOT_FOUND_CODE = "tool_details_not_found";
    private final JdbcTemplate jdbc;
    private final JdbcManagedExtensionRecordStore resources;
    private final ObjectMapper json;

    private JdbcJournalPacks packs;
    private ToolPublicationObjectStore objects;

    public JdbcManagedToolDetailsStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore resources, @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.jdbc = jdbc;
        this.resources = resources;
        this.json = json;
    }

    @Autowired(required = false)
    void setJournalPacks(JdbcJournalPacks packs) { this.packs = packs; }

    @Autowired(required = false)
    void setObjectStore(@Nullable ToolPublicationObjectStore objects) { this.objects = objects; }

    @Override
    public WebShellToolDetails read(String tenant, String workspace,
            String session, String itemId) {
        var items = jdbc.query("SELECT t.prompt_id, m.attributes_json FROM ma_message m"
                        + " JOIN ma_turn t ON t.tenant_id = m.tenant_id AND t.session_id = m.session_id"
                        + " AND t.turn_id = m.turn_id WHERE m.tenant_id = ? AND m.session_id = ?"
                        + " AND m.item_id = ? AND m.item_type = 'tool_call'",
                (row, index) -> new String[] {row.getString(1), row.getString(2)}, tenant, session, itemId);
        if (items.size() != 1) {
            throw unavailable();
        }
        String prompt = items.getFirst()[0];
        JsonNode attributes = parse(items.getFirst()[1].getBytes(StandardCharsets.UTF_8));
        JsonNode importedRef = attributes.path(SessionImportModels.IMPORTED_TOOL_DETAILS_REF_ATTRIBUTE);
        if (importedRef.isObject()) {
            return ImportedToolDetailsReader.read(jdbc, objects, this, READ_LIMIT, tenant, session, importedRef);
        }
        if (workspace == null) {
            throw unavailable();
        }
        String name = attributes.path("name").asText(attributes.path("toolName").asText());
        String callId = attributes.path("toolCallId").asText(attributes.path("callId").asText());
        if (name.isEmpty() || callId.isEmpty()) {
            throw unavailable();
        }
        long before = beforeRevision(tenant, workspace, session, itemId, attributes);
        Target target = new Target(itemId, prompt, name, callId, before);
        int[] remaining = {READ_LIMIT};
        // A call commits before its result, so once the newest-first scan has
        // finished the transaction holding the call, no older one can answer it.
        for (int page = 0; page < MAX_SCAN_PAGES && !target.called; page++) {
            List<Journal> rows = readNextJournal(tenant, workspace, session, before, remaining[0]);
            if (rows.isEmpty()) {
                break;
            }
            for (Journal row : rows) {
                byte[] bytes = resolveJournalBytes(tenant, session, row, remaining[0]);
                if (bytes == null) {
                    throw limit();
                }
                if (!DigestUtils.sha256Hex(bytes).equals(row.digest())) {
                    throw new IllegalStateException("Stored tool journal is corrupt");
                }
                remaining[0] -= bytes.length;
                if (remaining[0] < 0) {
                    throw limit();
                }
                before = row.revision();
                for (String line : new String(bytes, StandardCharsets.UTF_8).split("\n")) {
                    JsonNode event = parse(line.getBytes(StandardCharsets.UTF_8)).path("managedSession");
                    JsonNode key = event.path("sessionKey");
                    JsonNode payload = event.path("payload");
                    if (!isMessageCommitted(event, key, payload, tenant, workspace, session)) {
                        continue;
                    }
                    JsonNode record = parse(message(tenant, session, payload.path("contentRef"), remaining));
                    if (!target.prompt.equals(record.path("daemonPromptId").asText())
                            || !payload.path("messageId").asText().equals(record.path("uuid").asText())) {
                        continue;
                    }
                    applyRecord(target, record);
                    if (target.called && target.answered) {
                        break;
                    }
                }
            }
        }
        if (!target.called && !target.answered) {
            throw unavailable();
        }
        return target.toDetails();
    }

    @Override
    public WebShellToolDetailsBatchResponse readBatch(String tenant, String workspace,
            String session, List<String> itemIds) {
        List<String> uniqueIds = new ArrayList<>(new LinkedHashSet<>(itemIds));
        Map<String, JsonNode> importedRefs = new LinkedHashMap<>();
        Map<String, Target> targetsById = resolveBatchTargets(tenant, workspace, session, uniqueIds, importedRefs);
        Map<String, WebShellToolDetails> importedById = new LinkedHashMap<>();
        Set<String> limitExceeded = new LinkedHashSet<>();
        int[] remaining = {BATCH_READ_LIMIT};
        if (!importedRefs.isEmpty()) {
            ImportedToolDetailsReader.readBatch(jdbc, objects, this, READ_LIMIT, remaining,
                    tenant, session, importedRefs, importedById, limitExceeded);
        }
        if (targetsById.isEmpty()) {
            return boundBatchResponse(uniqueIds, Map.of(), importedById, limitExceeded);
        }
        List<Target> active = new ArrayList<>(targetsById.values());
        long cursor = Long.MAX_VALUE;
        boolean readLimitHit = false;
        int pagesScanned = 0;
        // Walk committed journal transactions newest-first in one pass. When newer
        // targets retire, advance the cursor directly to the newest remaining target.
        for (; pagesScanned < MAX_SCAN_PAGES && !active.isEmpty(); pagesScanned++) {
            long nextBefore = Math.min(cursor, maxBefore(active));
            int rowLimit = Math.min(remaining[0], READ_LIMIT);
            List<Journal> rows = readNextJournal(tenant, workspace, session, nextBefore, rowLimit);
            if (rows.isEmpty()) {
                break;
            }
            Journal row = rows.getFirst();
            byte[] bytes = resolveJournalBytes(tenant, session, row, rowLimit);
            if (bytes == null) {
                if (row.byteLength() <= READ_LIMIT) {
                    readLimitHit = true;
                    break;
                }
                // A single journal row exceeding the per-row ceiling blocks only targets
                // whose scan window includes it; older targets can jump below this revision.
                cursor = row.revision();
                active.removeIf(target -> {
                    if (row.revision() < target.beforeRevision) {
                        limitExceeded.add(target.itemId);
                        return true;
                    }
                    return false;
                });
                continue;
            }
            if (!DigestUtils.sha256Hex(bytes).equals(row.digest())) {
                throw new IllegalStateException("Stored tool journal is corrupt");
            }
            remaining[0] -= bytes.length;
            if (remaining[0] < 0) {
                readLimitHit = true;
                break;
            }
            cursor = row.revision();
            List<Target> eligible = new ArrayList<>();
            for (Target target : active) {
                if (row.revision() < target.beforeRevision) {
                    eligible.add(target);
                }
            }
            for (String line : new String(bytes, StandardCharsets.UTF_8).split("\n")) {
                JsonNode event = parse(line.getBytes(StandardCharsets.UTF_8)).path("managedSession");
                JsonNode key = event.path("sessionKey");
                JsonNode payload = event.path("payload");
                if (!isMessageCommitted(event, key, payload, tenant, workspace, session)) {
                    continue;
                }
                String role = payload.path("role").asText();
                if (!needsRole(eligible, role)) {
                    continue;
                }
                byte[] messageBytes;
                try {
                    messageBytes = message(tenant, session, payload.path("contentRef"), remaining);
                } catch (ManagedAgentException error) {
                    if (LIMIT_EXCEEDED_CODE.equals(error.getCode())) {
                        readLimitHit = true;
                        break;
                    }
                    if (NOT_FOUND_CODE.equals(error.getCode())) {
                        continue;
                    }
                    throw error;
                }
                JsonNode record = parse(messageBytes);
                String daemonPromptId = record.path("daemonPromptId").asText();
                String messageId = payload.path("messageId").asText();
                if (!messageId.equals(record.path("uuid").asText())) {
                    continue;
                }
                boolean allEligibleComplete = true;
                for (Target target : eligible) {
                    if (target.prompt.equals(daemonPromptId)) {
                        applyRecord(target, record);
                    }
                    if (!target.called || !target.answered) {
                        allEligibleComplete = false;
                    }
                }
                if (allEligibleComplete) {
                    break;
                }
            }
            if (readLimitHit) {
                break;
            }
            active.removeIf(target -> target.called);
        }
        if (readLimitHit) {
            for (Target target : active) {
                if (!(target.called && target.answered)) {
                    limitExceeded.add(target.itemId);
                }
            }
        } else if (pagesScanned == MAX_SCAN_PAGES && !active.isEmpty()
                && hasOlderJournal(tenant, workspace, session, Math.min(cursor, maxBefore(active)))) {
            for (Target target : active) {
                if (!target.called && !target.answered) {
                    limitExceeded.add(target.itemId);
                }
            }
        }
        return boundBatchResponse(uniqueIds, targetsById, importedById, limitExceeded);
    }

    private Map<String, Target> resolveBatchTargets(String tenant, String workspace,
            String session, List<String> uniqueIds, Map<String, JsonNode> importedRefs) {
        String placeholders = String.join(",", Collections.nCopies(uniqueIds.size(), "?"));
        List<Object> params = new ArrayList<>(uniqueIds.size() + 2);
        params.add(tenant);
        params.add(session);
        params.addAll(uniqueIds);
        List<ItemMetadata> rows = jdbc.query("SELECT m.item_id, t.prompt_id, m.attributes_json FROM ma_message m"
                        + " JOIN ma_turn t ON t.tenant_id = m.tenant_id AND t.session_id = m.session_id"
                        + " AND t.turn_id = m.turn_id WHERE m.tenant_id = ? AND m.session_id = ?"
                        + " AND m.item_id IN (" + placeholders + ") AND m.item_type = 'tool_call'",
                (row, index) -> new ItemMetadata(row.getString(1), row.getString(2), row.getString(3)),
                params.toArray());
        if (rows.isEmpty()) {
            return Map.of();
        }
        Map<String, Candidate> candidates = new LinkedHashMap<>();
        for (ItemMetadata row : rows) {
            JsonNode attributes = parse(row.attributesJson().getBytes(StandardCharsets.UTF_8));
            JsonNode importedRef = attributes.path(SessionImportModels.IMPORTED_TOOL_DETAILS_REF_ATTRIBUTE);
            if (importedRef.isObject()) {
                importedRefs.put(row.itemId(), importedRef);
                continue;
            }
            if (workspace == null) {
                continue;
            }
            String name = attributes.path("name").asText(attributes.path("toolName").asText());
            String callId = attributes.path("toolCallId").asText(attributes.path("callId").asText());
            if (!name.isEmpty() && !callId.isEmpty()) {
                candidates.put(row.itemId(), new Candidate(row.itemId(), row.promptId(), name, callId,
                        attributes.path("sourceSequence").asLong(0)));
            }
        }
        if (candidates.isEmpty()) {
            return Map.of();
        }
        List<String> candidateIds = new ArrayList<>(candidates.keySet());
        String eventPlaceholders = String.join(",", Collections.nCopies(candidateIds.size(), "?"));
        List<Object> eventParams = new ArrayList<>(candidateIds.size() + 2);
        eventParams.add(tenant);
        eventParams.add(session);
        eventParams.addAll(candidateIds);
        Map<String, String> latestSourceKey = new HashMap<>();
        jdbc.query("SELECT item_id, source_key FROM (SELECT item_id, source_key,"
                        + " ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY sequence_id DESC) AS rn"
                        + " FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND item_id IN (" + eventPlaceholders + ")"
                        + " AND event_type = 'item.tool_call.updated' AND source_key IS NOT NULL"
                        + ") ranked WHERE rn = 1",
                row -> {
                    latestSourceKey.put(row.getString(1), row.getString(2));
                },
                eventParams.toArray());
        Map<String, Long> sequencesById = new LinkedHashMap<>();
        Set<Long> distinctSequences = new LinkedHashSet<>();
        for (Candidate candidate : candidates.values()) {
            Long sequence = resolveSourceSequence(candidate.sourceSequence(),
                    latestSourceKey.get(candidate.itemId()));
            if (sequence == null) {
                continue;
            }
            sequencesById.put(candidate.itemId(), sequence);
            if (sequence > 0) {
                distinctSequences.add(sequence);
            }
        }
        Map<Long, Long> revisionBySequence = resolveJournalRevisions(tenant, workspace, session, distinctSequences);
        Map<String, Target> targets = new LinkedHashMap<>();
        for (Map.Entry<String, Long> entry : sequencesById.entrySet()) {
            Candidate candidate = candidates.get(entry.getKey());
            long sequence = entry.getValue();
            long before;
            if (sequence == 0) {
                before = Long.MAX_VALUE;
            } else {
                Long revision = revisionBySequence.get(sequence);
                if (revision == null) {
                    continue;
                }
                before = Math.addExact(revision, 1);
            }
            targets.put(candidate.itemId(), new Target(candidate.itemId(), candidate.prompt(),
                    candidate.name(), candidate.callId(), before));
        }
        return targets;
    }

    private Map<Long, Long> resolveJournalRevisions(String tenant, String workspace,
            String session, Set<Long> sequences) {
        if (sequences.isEmpty()) {
            return Map.of();
        }
        String clauses = String.join(" OR ",
                Collections.nCopies(sequences.size(), "(first_sequence <= ? AND last_sequence >= ?)"));
        List<Object> params = new ArrayList<>(3 + sequences.size() * 2);
        params.add(tenant);
        params.add(workspace);
        params.add(session);
        for (Long sequence : sequences) {
            params.add(sequence);
            params.add(sequence);
        }
        List<SequenceRange> ranges = jdbc.query("SELECT journal_revision, first_sequence, last_sequence"
                        + " FROM ma_session_journal_tx WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND session_id = ? AND (" + clauses + ")",
                (row, index) -> new SequenceRange(row.getLong(1), row.getLong(2), row.getLong(3)),
                params.toArray());
        Map<Long, Long> resolved = new HashMap<>();
        for (Long sequence : sequences) {
            Long matched = null;
            int count = 0;
            for (SequenceRange range : ranges) {
                if (range.firstSequence() <= sequence && range.lastSequence() >= sequence) {
                    matched = range.revision();
                    count++;
                }
            }
            if (count == 1) {
                resolved.put(sequence, matched);
            }
        }
        return resolved;
    }

    private WebShellToolDetailsBatchResponse boundBatchResponse(List<String> uniqueIds,
            Map<String, Target> targetsById, Map<String, WebShellToolDetails> importedById,
            Set<String> limitExceeded) {
        int limitStubBytes = writeJsonBytes(WebShellToolDetailsBatchEntry.limitExceeded()).length;
        int unavailableStubBytes = writeJsonBytes(WebShellToolDetailsBatchEntry.unavailable()).length;
        int usedBytes = "{\"items\":{}}".getBytes(StandardCharsets.UTF_8).length;
        for (int index = 0; index < uniqueIds.size(); index++) {
            usedBytes += (index > 0 ? 1 : 0) + writeJsonBytes(uniqueIds.get(index)).length + 1 + limitStubBytes;
        }
        Map<String, WebShellToolDetailsBatchEntry> items = new LinkedHashMap<>(uniqueIds.size());
        for (String id : uniqueIds) {
            if (limitExceeded.contains(id)) {
                items.put(id, WebShellToolDetailsBatchEntry.limitExceeded());
                continue;
            }
            WebShellToolDetails details = importedById.get(id);
            if (details == null) {
                Target target = targetsById.get(id);
                if (target != null && (target.called || target.answered)) {
                    details = target.toDetails();
                }
            }
            if (details == null) {
                items.put(id, WebShellToolDetailsBatchEntry.unavailable());
                usedBytes += unavailableStubBytes - limitStubBytes;
                continue;
            }
            WebShellToolDetailsBatchEntry candidate = WebShellToolDetailsBatchEntry.available(details);
            int delta = writeJsonBytes(candidate).length - limitStubBytes;
            if (usedBytes + delta <= MAX_RESPONSE_BYTES) {
                items.put(id, candidate);
                usedBytes += delta;
            } else {
                items.put(id, WebShellToolDetailsBatchEntry.limitExceeded());
            }
        }
        return new WebShellToolDetailsBatchResponse(Collections.unmodifiableMap(items));
    }

    private static long maxBefore(List<Target> active) {
        long max = Long.MIN_VALUE;
        for (Target target : active) {
            if (target.beforeRevision > max) {
                max = target.beforeRevision;
            }
        }
        return max;
    }

    private boolean hasOlderJournal(String tenant, String workspace, String session, long before) {
        return !jdbc.query("SELECT 1 FROM ma_session_journal_tx WHERE tenant_id = ?"
                        + " AND workspace_id = ? AND session_id = ? AND journal_revision < ? LIMIT 1",
                (row, index) -> 1, tenant, workspace, session, before).isEmpty();
    }

    private List<Journal> readNextJournal(String tenant, String workspace,
            String session, long before, int maxBytes) {
        return jdbc.query("SELECT journal_revision, record_digest,"
                        + " CASE WHEN OCTET_LENGTH(record_bytes) <= ? THEN record_bytes END AS record_bytes,"
                        + " byte_length, record_bytes IS NULL AS is_packed"
                        + " FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND session_id = ?"
                        + " AND journal_revision < ? ORDER BY journal_revision DESC LIMIT 1",
                (row, index) -> new Journal(row.getLong(1), row.getString(2), row.getBytes(3),
                        row.getLong(4), row.getBoolean(5)),
                maxBytes, tenant, workspace, session, before);
    }

    private byte[] resolveJournalBytes(String tenant, String session, Journal row, int maxBytes) {
        byte[] bytes = row.bytes();
        if (bytes == null && row.packed() && packs != null) {
            if (row.byteLength() > maxBytes) {
                return null;
            }
            bytes = packs.resolveBytes(tenant, session, row.revision(), row.digest(),
                    row.byteLength());
        }
        return bytes;
    }

    private static boolean isMessageCommitted(JsonNode event, JsonNode key, JsonNode payload,
            String tenant, String workspace, String session) {
        return "message.committed".equals(event.path("kind").asText())
                && tenant.equals(key.path("tenantId").asText())
                && workspace.equals(key.path("workspaceId").asText())
                && session.equals(key.path("sessionId").asText())
                && List.of("assistant", "tool_result").contains(payload.path("role").asText());
    }

    private static boolean needsRole(List<Target> eligible, String role) {
        for (Target target : eligible) {
            if ("assistant".equals(role) && !target.called) {
                return true;
            }
            if ("tool_result".equals(role) && !target.answered) {
                return true;
            }
        }
        return false;
    }

    private void applyRecord(Target target, JsonNode record) {
        for (JsonNode part : record.path("message").path("parts")) {
            JsonNode call = part.path("functionCall");
            if (!target.called && target.callId.equals(call.path("id").asText())
                    && target.name.equals(call.path("name").asText()) && call.path("args").isObject()) {
                target.called = true;
                target.input = input(target.name, call.path("args"));
            }
            JsonNode response = part.path("functionResponse");
            if (!target.answered && target.callId.equals(response.path("id").asText())
                    && target.name.equals(response.path("name").asText())) {
                target.answered = true;
                JsonNode value = response.path("response");
                JsonNode result = record.path("toolCallResult");
                if ("run_shell_command".equals(target.name)
                        && target.callId.equals(result.path("callId").asText())) {
                    target.shellResult = shellResult(result.path("resultDisplay"));
                }
                String text = text(value);
                if (text == null && target.shellResult != null) {
                    text = result.path("resultDisplay").path("text").textValue();
                    target.truncated = result.path("resultDisplay").path("truncated").booleanValue();
                }
                if (text != null) {
                    target.output = ManagedToolResultProjector.boundPreview(text);
                    target.truncated = target.truncated || !target.output.equals(text);
                }
                String recordedError = value.path("error").textValue();
                if (recordedError != null) {
                    target.error = ManagedToolResultProjector.boundPreview(recordedError);
                    target.truncated = target.truncated || !target.error.equals(recordedError);
                }
                target.truncated = target.truncated || value.path("previewTruncated").asBoolean()
                        || value.path("capture").path("previewTruncated").asBoolean()
                        || value.path("outputTruncated").asBoolean();
                target.omitted = value.path("outputOmitted").asBoolean();
                for (JsonNode item : response.path("parts")) {
                    target.media = target.media || item.has("inlineData") || item.has("fileData");
                }
            }
        }
    }

    private byte[] writeJsonBytes(Object value) {
        try {
            return json.writeValueAsBytes(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Failed to serialize tool details batch response", error);
        }
    }

    WebShellShellResult shellResult(JsonNode display) {
        if (!"shell_result".equals(display.path("type").asText())
                || !display.path("version").isIntegralNumber() || !display.path("version").canConvertToInt()
                || display.path("version").intValue() != 1
                || !display.path("truncated").isBoolean()
                || !List.of("completed", "failed", "cancelled", "timed_out").contains(display.path("outcome").asText())) {
            return null;
        }
        for (String field : List.of("text", "output", "directory")) {
            if (!display.path(field).isTextual()) {
                return null;
            }
        }
        JsonNode error = display.path("error");
        if (!error.isNull() && !error.isTextual()) {
            return null;
        }
        for (String field : List.of("exitCode", "signal", "pid")) {
            JsonNode value = display.path(field);
            if (!value.isNull() && (!value.isIntegralNumber() || !value.canConvertToLong()
                    || value.longValue() < -9007199254740991L || value.longValue() > 9007199254740991L)) {
                return null;
            }
        }
        List<String> notices = shellStrings(display.path("notices"));
        List<String> files = shellStrings(display.path("outputFiles"));
        if (notices == null || files == null) {
            return null;
        }
        String directory = display.path("directory").textValue();
        int pathBytes = directory.getBytes(StandardCharsets.UTF_8).length;
        for (String file : files) {
            pathBytes += file.getBytes(StandardCharsets.UTF_8).length;
        }
        if (pathBytes > 8192) {
            return null;
        }
        int count = 2 + notices.size() + (error.isNull() ? 0 : 1);
        int bytes = 8192 / count;
        int lines = 200 / count;
        String text = ManagedToolResultProjector.boundPreview(display.path("text").textValue(), bytes, lines);
        String output = ManagedToolResultProjector.boundPreview(display.path("output").textValue(), bytes, lines);
        String boundedError = error.isNull() ? null : ManagedToolResultProjector.boundPreview(error.textValue(), bytes, lines);
        List<String> boundedNotices = notices.stream().map(value -> ManagedToolResultProjector.boundPreview(value, bytes, lines)).toList();
        boolean truncated = display.path("truncated").booleanValue() || !text.equals(display.path("text").textValue())
                || !output.equals(display.path("output").textValue())
                || !error.isNull() && !boundedError.equals(error.textValue()) || !notices.equals(boundedNotices);
        return new WebShellShellResult("shell_result", 1, text, output, directory,
                display.path("exitCode").isNull() ? null : display.path("exitCode").longValue(),
                display.path("signal").isNull() ? null : display.path("signal").longValue(),
                display.path("pid").isNull() ? null : display.path("pid").longValue(),
                boundedError, display.path("outcome").textValue(), boundedNotices, truncated, files);
    }

    private List<String> shellStrings(JsonNode values) {
        if (!values.isArray() || values.size() > 32) {
            return null;
        }
        List<String> strings = new ArrayList<>();
        for (JsonNode value : values) {
            if (!value.isTextual()) {
                return null;
            }
            strings.add(value.textValue());
        }
        return strings;
    }

    private JsonNode input(String name, JsonNode args) {
        JsonNode input = args;
        if (List.of("read_file", "run_shell_command").contains(name)) {
            var allowed = json.createObjectNode();
            var keys = "read_file".equals(name) ? List.of("file_path", "path")
                    : List.of("command", "directory", "timeout");
            for (String key : keys) {
                JsonNode value = args.path(key);
                boolean numeric = "timeout".equals(key);
                if (numeric ? value.isNumber() && Double.isFinite(value.doubleValue()) : value.isTextual()) {
                    allowed.set(key, value);
                }
            }
            input = allowed;
        }
        return fits(input) ? input : null;
    }

    boolean fits(JsonNode input) {
        var counter = new OutputStream() {
            private int bytes;

            @Override
            public void write(int value) throws IOException {
                write(new byte[] {(byte) value}, 0, 1);
            }

            @Override
            public void write(byte[] buffer, int offset, int length) throws IOException {
                bytes += length;
                if (bytes > 4096) {
                    throw new IOException("Tool input exceeds the display limit");
                }
            }
        };
        try {
            json.writeValue(counter, input);
            return true;
        } catch (IOException error) {
            return false;
        }
    }

    private static String text(JsonNode response) {
        JsonNode output = response.path("output");
        JsonNode error = response.path("error");
        if (!output.isTextual()) {
            return error.isTextual() ? error.textValue() : null;
        }
        if (!error.isTextual() || error.textValue().isEmpty()) {
            return output.textValue();
        }
        return output.textValue().isEmpty() ? error.textValue() : output.textValue() + "\n\n" + error.textValue();
    }

    private static Long resolveSourceSequence(long baseSequence, String latestKey) {
        if (latestKey == null) {
            return baseSequence;
        }
        try {
            return Math.max(baseSequence,
                    Long.parseLong(latestKey.substring(latestKey.lastIndexOf(':') + 1)));
        } catch (NumberFormatException error) {
            return null;
        }
    }

    private long beforeRevision(String tenant, String workspace, String session,
            String itemId, JsonNode attributes) {
        var keys = jdbc.query("SELECT source_key FROM ma_public_event WHERE tenant_id = ?"
                        + " AND session_id = ? AND item_id = ? AND event_type = 'item.tool_call.updated'"
                        + " AND source_key IS NOT NULL ORDER BY sequence_id DESC LIMIT 1",
                (row, index) -> row.getString(1), tenant, session, itemId);
        Long sequence = resolveSourceSequence(attributes.path("sourceSequence").asLong(0),
                keys.isEmpty() ? null : keys.getFirst());
        if (sequence == null) {
            throw unavailable();
        }
        if (sequence == 0) {
            return Long.MAX_VALUE;
        }
        var revisions = jdbc.query("SELECT journal_revision FROM ma_session_journal_tx WHERE tenant_id = ?"
                        + " AND workspace_id = ? AND session_id = ? AND first_sequence <= ? AND last_sequence >= ?",
                (row, index) -> row.getLong(1), tenant, workspace, session, sequence, sequence);
        if (revisions.size() != 1) {
            throw unavailable();
        }
        return Math.addExact(revisions.getFirst(), 1);
    }

    private byte[] message(String tenant, String session, JsonNode ref, int[] remaining) {
        String kind = ref.path("kind").asText();
        if (!List.of("managed-message", "managed-message-chunks").contains(kind)) {
            throw unavailable();
        }
        if (ref.path("byteLength").asLong() > remaining[0]) {
            throw limit();
        }
        byte[] bytes = resources.readCommittedResource(tenant, session, ref).bytes();
        remaining[0] -= bytes.length;
        if (remaining[0] < 0) {
            throw limit();
        }
        if ("managed-message".equals(kind)) {
            return bytes;
        }
        ByteArrayOutputStream joined = new ByteArrayOutputStream();
        for (JsonNode part : parse(bytes).path("parts")) {
            if (!"managed-message-part".equals(part.path("kind").asText())) {
                throw unavailable();
            }
            if (part.path("byteLength").asLong() > remaining[0]) {
                throw limit();
            }
            byte[] partBytes = resources.readCommittedResource(tenant, session, part).bytes();
            remaining[0] -= partBytes.length;
            if (remaining[0] < 0) {
                throw limit();
            }
            joined.writeBytes(partBytes);
        }
        return joined.toByteArray();
    }

    JsonNode parse(byte[] bytes) {
        try {
            return json.readTree(bytes);
        } catch (IOException error) {
            throw new IllegalStateException("Stored tool details are invalid", error);
        }
    }

    private record Journal(long revision, String digest, byte[] bytes, long byteLength, boolean packed) { }

    private record ItemMetadata(String itemId, String promptId, String attributesJson) { }

    private record Candidate(String itemId, String prompt, String name, String callId, long sourceSequence) { }

    private record SequenceRange(long revision, long firstSequence, long lastSequence) { }

    private static final class Target {
        private final String itemId;
        private final String prompt;
        private final String name;
        private final String callId;
        private final long beforeRevision;
        private boolean called;
        private boolean answered;
        private JsonNode input;
        private String output;
        private String error;
        private boolean truncated;
        private boolean omitted;
        private boolean media;
        private WebShellShellResult shellResult;

        private Target(String itemId, String prompt, String name, String callId, long beforeRevision) {
            this.itemId = itemId;
            this.prompt = prompt;
            this.name = name;
            this.callId = callId;
            this.beforeRevision = beforeRevision;
        }

        private WebShellToolDetails toDetails() {
            String inputStatus = !called ? "unavailable" : input == null ? "too_large" : "available";
            String resultStatus = !answered ? "unavailable" : omitted ? "omitted" : "available";
            return new WebShellToolDetails(input, inputStatus, output, error, truncated,
                    resultStatus, media, shellResult);
        }
    }

    static ManagedAgentException limit() {
        return new ManagedAgentException(413, LIMIT_EXCEEDED_CODE,
                "Tool details exceed the bounded history read limit.");
    }

    static ManagedAgentException unavailable() {
        return new ManagedAgentException(404, NOT_FOUND_CODE, "Tool details are unavailable.");
    }
}
