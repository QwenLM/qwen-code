package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.function.UnaryOperator;

/**
 * Commits journal transactions to the Session store in the record format the
 * Session authority writes, each carrying one Stage H record revision.
 */
public final class ExtensionRecordJournal {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String WRITER = "writer-extension";
    static final String TOKEN = "extension-writer-token-0123456789";
    public static final String OPERATION = "commitMonitorRun";
    private final JdbcManagedSessionStore store;
    private final String tenantId;
    private final String workspaceId;
    private final String sessionId;
    private long writerGeneration;
    private long journalRevision;
    private long sequence;
    private String lastCommitDigest;
    private int domainEvents;

    public ExtensionRecordJournal(JdbcManagedSessionStore store, String tenantId,
            String workspaceId, String sessionId) {
        this.store = store;
        this.tenantId = tenantId;
        this.workspaceId = workspaceId;
        this.sessionId = sessionId;
    }

    /** Acquires the writer and commits the Session's genesis. */
    public ExtensionRecordJournal open() {
        return open(60_000L);
    }

    /** Acquires the writer with an explicit lease, then commits the genesis. */
    public ExtensionRecordJournal open(long leaseMillis) {
        acquire(leaseMillis).commit(genesis(
                "{\"subtype\":\"session_execution_engine\"}\n"
                        + "{\"subtype\":\"managed_session_header_v1\"}\n",
                List.of()));
        journalRevision = 1;
        return this;
    }

    /** Acquires the writer and leaves the genesis to the test. */
    public ExtensionRecordJournal acquire() {
        return acquire(60_000L);
    }

    /** Acquires the writer with an explicit lease, leaving the genesis to the test. */
    public ExtensionRecordJournal acquire(long leaseMillis) {
        writerGeneration = store.acquireWriter(tenantId, sessionId, TOKEN,
                new AcquireWriterRequest(workspaceId, WRITER, leaseMillis))
                .writerGeneration();
        return this;
    }

    /** The genesis transaction with two record lines. */
    public CommitTransactionRequest genesis(String records,
            List<CommitResource> resources) {
        return new CommitTransactionRequest(workspaceId, WRITER,
                writerGeneration, 0, 0, "transaction-genesis",
                "session.create", "command-genesis", sha256("genesis"), 0, 0,
                0, null, null, null, 0, null, 2, base64(records),
                sha256(records), resources);
    }

    public CommitReceipt commitMonitor(String commandId, JsonNode monitor,
            long occurredAt) {
        CommitTransactionRequest request = request(commandId, monitor,
                occurredAt);
        CommitReceipt receipt = commit(request);
        committed(request);
        return receipt;
    }

    public CommitReceipt commit(CommitTransactionRequest request) {
        return store.commit(tenantId, sessionId, TOKEN, request);
    }

    /**
     * The commit request for one revision; committing the same request again
     * replays it.
     */
    public CommitTransactionRequest request(String commandId, JsonNode monitor,
            long occurredAt) {
        return request(OPERATION, commandId, bytes(monitor), occurredAt,
                event -> {}, records -> records);
    }

    /**
     * A commit request of an operation whose body bytes, event or record
     * lines a test may change, as a writer that does not follow the contract
     * would.
     */
    public CommitTransactionRequest request(String operation, String commandId,
            byte[] body, long occurredAt, Consumer<ObjectNode> editEvent,
            UnaryOperator<String> editRecords) {
        return request(operation, commandId, body, occurredAt, editEvent,
                editRecords, 0);
    }

    /**
     * A commit request that declares {@code extraEvents} more events after
     * the Stage H one, whose lines {@code editRecords} supplies.
     */
    public CommitTransactionRequest request(String operation, String commandId,
            byte[] body, long occurredAt, Consumer<ObjectNode> editEvent,
            UnaryOperator<String> editRecords, int extraEvents) {
        return request(operation, commandId, body, occurredAt, editEvent,
                editRecords, extraEvents, "monitor_run", List.of());
    }

    public CommitTransactionRequest requestDomain(String commandId, String domain,
            JsonNode body, List<CommitResource> resources, long occurredAt) {
        return request("commitMcpRecord", commandId, bytes(body), occurredAt,
                event -> {}, records -> records, 0, domain, resources);
    }

    /**
     * A Stage H commit that carries an input and its generated wake after
     * the record's event, as the authority bundles them. Its content and
     * admission refs name {@code input}, which the transaction holds.
     */
    public CommitTransactionRequest requestDomainWithInput(String commandId,
            String domain, JsonNode body, List<CommitResource> resources,
            String inputId, CommitResource input) {
        return requestDomainWithInput(commandId, domain, body, resources,
                inputId, input, "session_message");
    }

    public CommitTransactionRequest requestDomainWithInput(String commandId,
            String domain, JsonNode body, List<CommitResource> resources,
            String inputId, CommitResource input, String source) {
        return requestDomainWithInputs(commandId, domain, body, resources,
                List.of(inputId), input, source);
    }

    /**
     * The same commit carrying one input and wake per id, as a writer that
     * does not follow the contract might bundle more than one. A repeated
     * id still gets its own event and turn.
     */
    public CommitTransactionRequest requestDomainWithInputs(String commandId,
            String domain, JsonNode body, List<CommitResource> resources,
            List<String> inputIds, CommitResource input) {
        return requestDomainWithInputs(commandId, domain, body, resources,
                inputIds, input, "session_message");
    }

    public CommitTransactionRequest requestDomainWithInputs(String commandId,
            String domain, JsonNode body, List<CommitResource> resources,
            List<String> inputIds, CommitResource input, String source) {
        ObjectNode ref = JSON.createObjectNode()
                .put("resourceId", input.resourceId())
                .put("kind", input.kind())
                .put("schemaVersion", input.schemaVersion())
                .put("byteLength", input.byteLength())
                .put("digest", input.digest());
        StringBuilder lines = new StringBuilder();
        long accepted = sequence + 2;
        for (int index = 0; index < inputIds.size(); index++) {
            String inputId = inputIds.get(index);
            String turn = inputIds.indexOf(inputId) == index ? inputId
                    : inputId + ":" + index;
            ObjectNode inputEvent = event(accepted, turn + ":accepted",
                    "input.accepted");
            inputEvent.putObject("payload").put("inputId", inputId)
                    .put("turnId", turn).put("source", source)
                    .<ObjectNode>set("contentRef", ref.deepCopy())
                    .putNull("deadline")
                    .set("admissionRef", ref.deepCopy());
            ObjectNode wake = event(accepted + 1, turn + ":wake",
                    "wake.requested");
            ObjectNode payload = wake.putObject("payload")
                    .put("wakeId", turn + ":wake").put("reason", "input");
            payload.putObject("subject").put("type", "turn")
                    .put("turnId", turn);
            payload.put("sourceEventId", turn + ":accepted")
                    .put("requiredSequence", accepted);
            lines.append(line(sessionId, "managed_session_event_v1",
                    inputEvent)).append(line(sessionId,
                            "managed_session_event_v1", wake));
            accepted += 2;
        }
        List<CommitResource> closure = new ArrayList<>(resources);
        closure.add(input);
        return request("commitMcpRecord", commandId, bytes(body), 1_000,
                event -> {}, records -> {
                    int cut = records.indexOf('\n') + 1;
                    return records.substring(0, cut) + lines
                            + records.substring(cut);
                }, 2 * inputIds.size(), domain, closure);
    }

    private ObjectNode event(long at, String eventId, String kind) {
        ObjectNode event = JSON.createObjectNode().put("v", 1)
                .put("sequence", at).put("eventId", eventId);
        event.putObject("sessionKey").put("tenantId", tenantId)
                .put("workspaceId", workspaceId).put("sessionId", sessionId);
        event.put("kind", kind).put("occurredAt", 1_000);
        return event;
    }

    /**
     * An ordinary body-less domain commit, open to the same edits as a
     * Stage H one, as a writer that does not follow the contract would.
     */
    public CommitTransactionRequest requestOrdinary(String commandId, String domain,
            JsonNode body, Consumer<ObjectNode> editEvent,
            UnaryOperator<String> editRecords, int extraEvents) {
        return request("commitDomainRecord", commandId, bytes(body), 1_000,
                editEvent, editRecords, extraEvents, domain, List.of());
    }

    public CommitTransactionRequest request(String operation, String commandId,
            byte[] body, long occurredAt, Consumer<ObjectNode> editEvent,
            UnaryOperator<String> editRecords, int extraEvents, String domain,
            List<CommitResource> resources) {
        if ("monitor_run".equals(domain) && resources.isEmpty()) {
            try {
                JsonNode maybeMonitor;
                try (var parser = JSON.getFactory().createParser(body)) {
                    maybeMonitor = parser.readValueAsTree();
                    if (parser.nextToken() != null) {
                        maybeMonitor = null;
                    }
                }
                if (maybeMonitor != null && maybeMonitor.isObject()) {
                    ObjectNode rewritten = maybeMonitor.deepCopy();
                    List<CommitResource> gathered = new ArrayList<>();
                    for (String field : List.of("commandRef", "startReceiptRef",
                            "outputRef", "lastObservationRef")) {
                        JsonNode ref = rewritten.get(field);
                        if (ref != null && ref.isObject() && !ref.isNull()) {
                            byte[] placeholder = new byte[(int) ref.required("byteLength").longValue()];
                            String digest = sha256(placeholder);
                            rewritten.putObject(field)
                                    .put("resourceId", ref.required("resourceId").textValue())
                                    .put("kind", ref.required("kind").textValue())
                                    .put("schemaVersion", ref.required("schemaVersion").intValue())
                                    .put("byteLength", placeholder.length)
                                    .put("digest", digest);
                            gathered.add(new CommitResource(
                                    ref.required("resourceId").textValue(),
                                    ref.required("kind").textValue(),
                                    ref.required("schemaVersion").intValue(),
                                    placeholder.length, digest,
                                    Base64.getEncoder().encodeToString(placeholder)));
                        }
                    }
                    if (!gathered.isEmpty()) {
                        return request(operation, commandId, bytes(rewritten),
                                occurredAt, editEvent, editRecords, extraEvents,
                                domain, gathered);
                    }
                }
            } catch (Exception notAMonitor) {
                // Not a JSON monitor body: the generic request path handles it.
            }
        }
        String resourceId = resourceId(body);
        ObjectNode recordRef = JSON.createObjectNode()
                .put("resourceId", resourceId)
                .put("kind", "managed-" + domain)
                .put("schemaVersion", 1)
                .put("byteLength", body.length)
                .put("digest", sha256(body));
        long next = sequence + 1;
        ObjectNode event = JSON.createObjectNode().put("v", 1)
                .put("sequence", next)
                .put("eventId", domain + ":" + (domainEvents + 1));
        event.putObject("sessionKey").put("tenantId", tenantId)
                .put("workspaceId", workspaceId).put("sessionId", sessionId);
        event.put("kind", "domain.committed").put("occurredAt", occurredAt);
        event.putObject("payload").put("domain", domain)
                .put("version", 1).put("operationId", commandId)
                .set("recordRef", recordRef);
        editEvent.accept(event);
        String records = editRecords.apply(line(sessionId,
                "managed_session_event_v1", event) + line(sessionId,
                        "managed_session_commit_v1",
                        JSON.createObjectNode().put("commandId", commandId)));
        String transactionId = "transaction-" + operation + "-" + commandId;
        List<CommitResource> closure = new ArrayList<>(resources);
        closure.add(new CommitResource(resourceId, "managed-" + domain, 1,
                body.length, sha256(body), Base64.getEncoder().encodeToString(body)));
        return new CommitTransactionRequest(workspaceId, WRITER,
                writerGeneration, journalRevision, sequence, transactionId,
                operation, commandId, sha256(commandId), next,
                next + extraEvents, 1 + extraEvents,
                sha256("events-" + commandId), lastCommitDigest,
                sha256(transactionId), 0, null, 2 + extraEvents,
                base64(records),
                sha256(records), closure);
    }

    /** Advances past a request the store committed. */
    public void committed(CommitTransactionRequest request) {
        journalRevision++;
        sequence = request.lastSequence();
        lastCommitDigest = request.commitDigest();
        domainEvents++;
    }

    public long committedSequence() {
        return sequence;
    }

    /** The resource that holds a body; equal bodies share one. */
    public static String resourceId(byte[] body) {
        return UUID.nameUUIDFromBytes(body).toString();
    }

    public static byte[] bytes(JsonNode node) {
        try {
            return JSON.writeValueAsBytes(node);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }

    /** One record line in the envelope the authority writes; shared by
     * every test that composes a line, so helpers cannot drift apart. */
    public static String line(String sessionId, String subtype, JsonNode body) {
        ObjectNode record = JSON.createObjectNode()
                .put("uuid", UUID.randomUUID().toString())
                .putNull("parentUuid")
                .put("sessionId", sessionId)
                .put("timestamp", "2026-09-27T00:00:00.000Z")
                .put("type", "system")
                .put("subtype", subtype)
                .put("cwd", "/workspace")
                .put("version", "test");
        record.set("managedSession", body);
        return new String(bytes(record), StandardCharsets.UTF_8) + "\n";
    }

    private static String base64(String value) {
        return Base64.getEncoder().encodeToString(
                value.getBytes(StandardCharsets.UTF_8));
    }

    public static String sha256(String value) {
        return sha256(value.getBytes(StandardCharsets.UTF_8));
    }

    public static String sha256(byte[] value) {
        try {
            return HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(value));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }
}
