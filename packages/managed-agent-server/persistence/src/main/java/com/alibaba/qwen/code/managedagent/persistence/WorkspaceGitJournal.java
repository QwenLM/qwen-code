package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.function.BiPredicate;

/** Internal only: callers authorize before admission (including replay) and supply verified observations. */
public final class WorkspaceGitJournal {
    public record Entry(String tenant, String actor, String operationId, long generation,
                        String state, Map<String, Object> data, String operation) {
        public boolean cloneJob() {
            return isJob(operation);
        }

        @Override
        public String toString() {
            return "Git operation " + operationId + " generation " + generation + " " + state;
        }
    }

    private record Row(Entry entry, String target, String digest, long id) {}

    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private static final String SELECT = "SELECT tenant_id, actor_id, operation_id, generation, state, data_json,"
            + " operation_kind, target_key, request_digest, id FROM ma_workspace_git_journal WHERE ";
    private static final String PENDING = "state IN ('pending','queued','running','cancelling')";
    private static final String NOW = ManagedSchemaTime.SQL_NOW;
    private static final Set<String> START = Set.of("executionId", "hostId", "bootId");
    private static final Set<String> WRITE = Set.of("stage", "unstage", "commit", "createBranch", "switchBranch",
            "addRemote", "setRemote", "removeRemote");
    private static final Set<String> SNAPSHOT = Set.of("head", "symbolicRef", "index", "files", "refs", "config");
    private static final String HASH = "[a-f0-9]{64}";
    private static final String OID = "[a-f0-9]{40}|[a-f0-9]{64}";
    private static final String ID = "[a-zA-Z0-9_.:-]{1,256}";
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final BiPredicate<Entry, Map<String, Object>> stopVerifier;
    private long scanAfter;
    private long scanThrough;

    /** The verifier authenticates local isolation-domain exit, reboot or pre-dispatch rejection, without I/O. */
    public WorkspaceGitJournal(JdbcTemplate jdbc, PlatformTransactionManager manager,
            BiPredicate<Entry, Map<String, Object>> stopVerifier) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.stopVerifier = Objects.requireNonNull(stopVerifier);
    }

    public Entry admit(String tenant, String actor, String requestId, String operation, String target,
            String digest, Map<String, Object> intent, Runnable reserve) {
        require(tenant.matches("\\S{1,36}") && actor.matches("\\S{1,36}") && requestId.matches("[!-~]{1,128}")
                && target.matches(ID) && digest.matches(HASH));
        boolean retry = "cloneRetry".equals(operation);
        boolean cancel = "cloneCancel".equals(operation);
        boolean write = WRITE.contains(operation);
        String initial = write ? "pending" : cancel ? "succeeded" : "queued";
        validateIntent(operation, intent);
        String source = retry || cancel ? field(intent, "sourceJobId", "[a-f0-9]{32}") : null;
        require(source == null || source.equals(target));
        String data = encode(Map.of("intent", intent, "evidence", Map.of()));
        String id = UUID.randomUUID().toString().replace("-", "");
        return transaction.execute(status -> {
            try {
                jdbc.update("INSERT INTO ma_workspace_git_journal (tenant_id, actor_id, request_id, operation_id,"
                                + " operation_kind, target_key, request_digest, retry_of, generation, state, data_json,"
                                + " gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, " + NOW + ", " + NOW + ")",
                        tenant, actor, requestId, id, operation, target, digest, retry ? source : null, initial, data);
            } catch (DuplicateKeyException duplicate) {
                var rows = rows("tenant_id = ? AND actor_id = ? AND request_id = ?", tenant, actor, requestId);
                require(rows.size() == 1);
                Row row = rows.getFirst();
                require(operation.equals(row.entry().operation()) && target.equals(row.target()) && digest.equals(row.digest()));
                return row.entry();
            }
            if (source != null) {
                Row job = find(tenant, actor, source, true);
                require(job.entry().cloneJob());
                if (retry) {
                    require(Set.of("failed", "cancelled").contains(job.entry().state()));
                    var previous = object(job.entry().data().get("intent"));
                    require(!previous.get("receiptKey").equals(intent.get("receiptKey"))
                            && !previous.get("registrationId").equals(intent.get("registrationId")));
                }
            }
            reserve.run();
            return get(tenant, actor, id);
        });
    }

    public Entry get(String tenant, String actor, String operationId) {
        return find(tenant, actor, operationId, false).entry();
    }

    public synchronized List<Entry> pending(int limit) {
        require(limit > 0 && limit <= 256);
        // A fixed high-water mark lets every replica wrap even under continuous admission.
        if (scanAfter == 0) {
            scanThrough = jdbc.queryForObject("SELECT COALESCE(MAX(id), 0) FROM ma_workspace_git_journal", Long.class);
        }
        var page = rows(PENDING + " AND id > ? AND id <= ? ORDER BY id LIMIT ?", scanAfter, scanThrough, limit);
        scanAfter = page.size() < limit || page.getLast().id() == scanThrough ? 0 : page.getLast().id();
        return page.stream().map(Row::entry).toList();
    }

    private Row find(String tenant, String actor, String id, boolean lock) {
        var rows = rows("tenant_id = ? AND actor_id = ? AND operation_id = ?" + (lock ? " FOR UPDATE" : ""), tenant, actor, id);
        if (rows.isEmpty() || !tenant.equals(rows.getFirst().entry().tenant()) || !actor.equals(rows.getFirst().entry().actor())
                || !id.equals(rows.getFirst().entry().operationId())) {
            throw new ManagedAgentException(404, "workspace_git_not_found", "Git operation not found.");
        }
        return rows.getFirst();
    }

    private List<Row> rows(String where, Object... args) {
        return jdbc.query(SELECT + where, (rs, index) -> new Row(new Entry(rs.getString(1), rs.getString(2),
                rs.getString(3), rs.getLong(4), rs.getString(5), decode(rs.getString(6)), rs.getString(7)),
                rs.getString(8), rs.getString(9), rs.getLong(10)), args);
    }

    public Entry move(Entry expected, String state, Map<String, Object> evidence, Runnable effect) {
        return transaction.execute(status -> {
            Row row = find(expected.tenant(), expected.actor(), expected.operationId(), true);
            Entry current = row.entry();
            require(current.equals(expected));
            boolean job = current.cloneJob();
            String from = current.state();
            boolean claim = ("pending".equals(from) || "queued".equals(from)) && "running".equals(state);
            var data = new HashMap<>(current.data());
            var facts = new HashMap<>(object(data.get("evidence")));
            var changes = new HashMap<>(decode(encode(evidence)));
            if (claim) {
                require(changes.keySet().equals(START));
                START.forEach(key -> field(changes, key, ID));
            } else if (job && "queued".equals(from) && "cancelled".equals(state)) {
                require(changes.isEmpty());
            } else {
                require("running".equals(from) || "cancelling".equals(from));
                if ("blocked".equals(state)) {
                    if (!changes.isEmpty()) {
                        checkProof(current, object(changes.get("proof")));
                        require(changes.keySet().equals(Set.of("proof", "actual")) && !job);
                        snapshot(changes.get("actual"));
                    }
                    data.put("error", "reconciliation_required");
                } else if (job && "running".equals(from) && "cancelling".equals(state)) {
                    require(changes.isEmpty());
                } else if (from.equals(state)) {
                    progress(job, facts, changes);
                    if (changes.containsKey("before")) {
                        require(object(changes.get("before")).get("head").equals(object(data.get("intent")).get("expectedHead")));
                    }
                } else {
                    settle(current, job, state, facts, changes, data);
                }
            }
            facts.putAll(changes);
            data.put("evidence", facts);
            String encoded = encode(data);
            require(!encoded.equals(encode(current.data())) || !state.equals(from));
            long generation = current.generation() + (claim ? 1 : 0);
            require(jdbc.update("UPDATE ma_workspace_git_journal SET state = ?, generation = ?, data_json = ?,"
                            + " gmt_modified = " + NOW + " WHERE operation_id = ? AND generation = ? AND state = ?",
                    state, generation, encoded, current.operationId(), current.generation(), from) == 1);
            effect.run();
            return new Entry(current.tenant(), current.actor(), current.operationId(), generation, state,
                    decode(encoded), current.operation());
        });
    }

    private static void progress(boolean job, Map<String, Object> facts, Map<String, Object> changes) {
        if (changes.keySet().equals(Set.of("isolationId"))) {
            require(!facts.containsKey("isolationId"));
            field(changes, "isolationId", ID);
        } else if (job) {
            require(changes.keySet().equals(Set.of("percent")) && changes.get("percent") instanceof Integer percent
                    && percent >= 0 && percent <= 100 && percent > (int) facts.getOrDefault("percent", -1));
        } else {
            require(changes.keySet().equals(Set.of("before", "intended")) && !facts.containsKey("before"));
            snapshot(changes.get("before"));
            snapshot(changes.get("intended"));
        }
    }

    private static void snapshot(Object value) {
        var snapshot = object(value);
        require(snapshot.keySet().equals(SNAPSHOT));
        for (String key : SNAPSHOT) {
            field(snapshot, key, "head".equals(key) ? OID : HASH);
        }
    }

    private void settle(Entry current, boolean job, String state, Map<String, Object> facts,
            Map<String, Object> changes, Map<String, Object> data) {
        boolean success = "succeeded".equals(state);
        boolean cancelling = "cancelling".equals(current.state());
        require(cancelling ? "cancelled".equals(state) : success || "failed".equals(state));
        var proof = object(changes.get("proof"));
        checkProof(current, proof);
        if ("notDispatched".equals(proof.get("kind"))) {
            require(!success && changes.keySet().equals(Set.of("proof")) && !facts.containsKey("isolationId"));
        } else if (job) {
            require(changes.keySet().equals(Set.of("proof", "published")) && Boolean.valueOf(success).equals(changes.get("published")));
        } else {
            require(changes.keySet().equals(Set.of("proof", "actual")));
            Object actual = changes.get("actual");
            snapshot(actual);
            require(actual.equals(facts.get("intended")) == success && actual.equals(facts.get("before")) != success
                    && facts.containsKey("before"));
        }
        if (success) {
            data.put("result", job ? Map.of("workspaceId", "workspace-" + object(current.data().get("intent")).get("receiptKey"))
                    : Map.of("head", object(changes.get("actual")).get("head")));
        } else {
            data.put("error", state);
        }
    }

    public void verifyStop(Entry entry, Map<String, Object> proof) {
        Entry current = get(entry.tenant(), entry.actor(), entry.operationId());
        require(current.equals(entry));
        checkProof(current, decode(encode(proof)));
    }

    private void checkProof(Entry current, Map<String, Object> proof) {
        require(Set.of("running", "cancelling").contains(current.state()));
        var facts = object(current.data().get("evidence"));
        require(current.operationId().equals(proof.get("operationId"))
                && proof.get("generation") instanceof Integer generation && generation == current.generation()
                && facts.get("executionId").equals(proof.get("executionId"))
                && facts.get("hostId").equals(proof.get("hostId")) && facts.get("bootId").equals(proof.get("bootId")));
        String kind = field(proof, "kind", "exited|reboot|notDispatched");
        if ("exited".equals(kind)) {
            require(proof.size() == 7 && field(proof, "isolationId", ID).equals(facts.get("isolationId")));
        } else if ("reboot".equals(kind)) {
            require(proof.size() == 7 && !field(proof, "observedBootId", ID).equals(facts.get("bootId")));
        } else {
            require(proof.size() == 6 && !facts.containsKey("isolationId"));
        }
        require(stopVerifier.test(current, proof));
    }

    private static boolean isJob(String operation) {
        return "cloneStart".equals(operation) || "cloneRetry".equals(operation);
    }

    private static void validateIntent(String operation, Map<String, Object> intent) {
        if ("cloneCancel".equals(operation)) {
            require(intent.keySet().equals(Set.of("sourceJobId")));
        } else if (isJob(operation)) {
            require(intent.size() == ("cloneStart".equals(operation) ? 5 : 6));
            field(intent, "name", "[^\\p{Cntrl}]{1,128}");
            field(intent, "url", "https://github\\.com/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/[A-Za-z0-9_.-]+");
            field(intent, "receiptKey", ID);
            field(intent, "registrationId", ID);
            physicalRef(intent.get("parentId"));
        } else {
            require(WRITE.contains(operation));
            for (String key : List.of("physicalId", "commonId", "worktreeId")) {
                physicalRef(intent.get(key));
            }
            field(intent, "expectedHead", OID);
            var locator = object(intent.get("locator"));
            if (locator.size() == 1) {
                field(locator, "sessionId", ID);
            } else {
                require(locator.size() == 2);
                field(locator, "workspaceId", ID);
                field(locator, "cwdRelative", "[^\\p{Cntrl}]{0,4096}");
            }
            boolean files = "stage".equals(operation) || "unstage".equals(operation);
            field(intent, files || "commit".equals(operation) ? "previewId" : "refsVersion", HASH);
            require(intent.size() == (files ? 7 : 6));
            if (files) {
                require(intent.get("files") instanceof List<?> list && !list.isEmpty() && list.size() <= 256);
                for (Object item : (List<?>) intent.get("files")) {
                    var file = object(item);
                    require(file.size() == 2);
                    field(file, "path", "[^\\p{Cntrl}]{1,4096}");
                    field(file, "version", HASH);
                }
            }
        }
    }

    private static void physicalRef(Object value) {
        require(value instanceof String text && text.length() <= ManagedIdentityRefs.PHYSICAL_REF_BYTES);
        try {
            var parts = ManagedIdentityRef.decode(((String) value).getBytes(StandardCharsets.UTF_8));
            require(parts.size() == 5 && !parts.contains(null) && parts.get(1).matches(HASH));
            String device = parts.get(2);
            require("local-storage/2".equals(parts.getFirst()) && device.matches("[0-9a-f]{32}")
                    || "local-storage/1".equals(parts.getFirst()) && unsigned(device));
            require(unsigned(parts.get(3)));
            Instant birth = Instant.parse(parts.get(4));
            require(birth.isAfter(Instant.EPOCH) && birth.toString().equals(parts.get(4)));
        } catch (IllegalArgumentException | DateTimeParseException invalid) {
            throw conflict();
        }
    }

    private static boolean unsigned(String value) {
        return Long.toUnsignedString(Long.parseUnsignedLong(value)).equals(value);
    }

    private static String field(Map<?, ?> values, String key, String pattern) {
        require(values.get(key) instanceof String text && text.matches(pattern));
        return (String) values.get(key);
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> object(Object value) {
        require(value instanceof Map<?, ?>);
        return (Map<String, Object>) value;
    }

    private static String encode(Map<String, Object> value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (IOException failure) {
            throw conflict();
        }
    }

    private static Map<String, Object> decode(String encoded) {
        try {
            return JSON.readValue(encoded, new TypeReference<>() { });
        } catch (IOException failure) {
            throw conflict();
        }
    }

    private static void require(boolean condition) {
        if (!condition) {
            throw conflict();
        }
    }

    private static ManagedAgentException conflict() {
        return new ManagedAgentException(409, "workspace_git_conflict", "Git operation cannot be advanced.");
    }
}
