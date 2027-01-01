package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.session.HostInstructionsStore;
import com.alibaba.qwen.code.managedagent.contracts.session.HostInstructionsStore.SessionInstructions;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.util.Map;

/** Reads and replaces the additional instructions that the host of a Session supplies. */
@Service
public class SessionHostInstructionsService {
    private final ManagedAgentService sessions;
    private final HostInstructionsStore store;
    private final HarnessConnector harness;
    private final RequestDigests digests;

    public SessionHostInstructionsService(ManagedAgentService sessions, HostInstructionsStore store,
            HarnessConnector harness, RequestDigests digests) {
        this.sessions = sessions;
        this.store = store;
        this.harness = harness;
        this.digests = digests;
    }

    public SessionInstructions get(String tenantId, String actorId, String sessionId) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        return store.read(tenantId, sessionId);
    }

    public SessionInstructions replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            long expectedRevision, JsonNode additionalInstructions) {
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        String text = text(additionalInstructions);
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        String digest = digests.digest(Map.of("sessionId", sessionId, "expectedRevision", expectedRevision,
                "hostInstructions", text));
        return store.replace(tenantId, actorId, sessionId, idempotencyKey, digest, expectedRevision, text,
                harness.supportsHostInstructions());
    }

    /** The text of a request field, or null when the field is absent; a JSON null is refused. */
    static String text(JsonNode value) {
        if (value == null) {
            return null;
        }
        // The encoder refuses unpaired surrogates, which JSON escapes can carry.
        if (!value.isTextual() || !StandardCharsets.UTF_8.newEncoder().canEncode(value.textValue())) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid additional instructions.");
        }
        return InstructionTexts.requireText(value.textValue());
    }

    /** The text of a new Session; an empty one is the same as none. */
    static String initial(JsonNode value) {
        String text = text(value);
        return text == null || text.isEmpty() ? null : text;
    }

    /** The parent's resource that a launch record names, or null. */
    static String resourceId(JsonNode ref) {
        if (ref == null) {
            return null;
        }
        JsonNode id = ref.get("resourceId");
        if (id == null || !id.isTextual() || id.textValue().isBlank()) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid host instructions reference.");
        }
        return id.textValue();
    }
}
