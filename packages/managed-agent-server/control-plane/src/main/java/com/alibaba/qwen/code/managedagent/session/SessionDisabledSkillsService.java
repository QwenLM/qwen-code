package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.DisabledSkillsStore;
import com.alibaba.qwen.code.managedagent.contracts.session.DisabledSkillsStore.SessionDisabledSkills;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;

/** Reads and replaces the list of Skills that the host of a Session disabled. */
@Service
public class SessionDisabledSkillsService {
    private static final int MAX_NAMES = 128;
    private static final int MAX_NAME_BYTES = 128;
    private static final int MAX_TOTAL_BYTES = 8192;
    private final ManagedAgentService sessions;
    private final DisabledSkillsStore store;
    private final HarnessConnector harness;
    private final RequestDigests digests;

    public SessionDisabledSkillsService(ManagedAgentService sessions, DisabledSkillsStore store,
            HarnessConnector harness, RequestDigests digests) {
        this.sessions = sessions;
        this.store = store;
        this.harness = harness;
        this.digests = digests;
    }

    public SessionDisabledSkills get(String tenantId, String actorId, String sessionId) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        return store.read(tenantId, sessionId);
    }

    public SessionDisabledSkills replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            long expectedRevision, JsonNode disabledSkills) {
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        List<String> names = names(disabledSkills);
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        String digest = digests.digest(Map.of("sessionId", sessionId, "expectedRevision", expectedRevision,
                "disabledSkills", names));
        return store.replace(tenantId, actorId, sessionId, idempotencyKey, digest, expectedRevision, names,
                harness.supportsDisabledSkills());
    }

    /** The sorted names of a request field, or null when the field is absent; a JSON null is refused. */
    static List<String> names(JsonNode value) {
        if (value == null) {
            return null;
        }
        if (!value.isArray() || value.size() > MAX_NAMES) {
            throw invalid();
        }
        TreeSet<String> names = new TreeSet<>();
        int total = 0;
        for (JsonNode item : value) {
            if (!item.isTextual() || !AgentDefinitionExtensions.isSkillName(item.textValue())) {
                throw invalid();
            }
            int bytes = item.textValue().getBytes(StandardCharsets.UTF_8).length;
            if (names.add(item.textValue())) {
                total += bytes;
            }
            if (bytes > MAX_NAME_BYTES || total > MAX_TOTAL_BYTES) {
                throw invalid();
            }
        }
        return List.copyOf(names);
    }

    /** The names for a new Session; an empty list is the same as none. */
    static List<String> initial(JsonNode value) {
        List<String> names = names(value);
        return names == null || names.isEmpty() ? null : names;
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid list of disabled Skills.");
    }
}
