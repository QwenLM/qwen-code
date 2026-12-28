package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.ShellEnvironmentStore;
import com.alibaba.qwen.code.managedagent.contracts.session.ShellEnvironmentStore.SessionEnvironment;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.runtimebroker.ManagedShellEnvironment;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.stereotype.Service;

import java.util.Map;

/** Reads and replaces the host-supplied Shell environment of a Session. */
@Service
public class SessionShellEnvironmentService {
    private final ManagedAgentService sessions;
    private final ShellEnvironmentStore store;
    private final HarnessConnector harness;
    private final RequestDigests digests;

    public SessionShellEnvironmentService(ManagedAgentService sessions, ShellEnvironmentStore store,
            HarnessConnector harness, RequestDigests digests) {
        this.sessions = sessions;
        this.store = store;
        this.harness = harness;
        this.digests = digests;
    }

    public SessionEnvironment get(String tenantId, String actorId, String sessionId) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        return store.read(tenantId, sessionId);
    }

    public SessionEnvironment replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            long expectedRevision, JsonNode environment) {
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        Map<String, String> values = parse(environment, false);
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        String digest = digests.digest(Map.of("sessionId", sessionId, "expectedRevision", expectedRevision,
                "environment", values));
        return store.replace(tenantId, actorId, sessionId, idempotencyKey, digest, expectedRevision, values,
                harness.supportsShellEnvironment());
    }

    /** The values of a request; {@code removals} says whether null may remove a variable. */
    static Map<String, String> parse(JsonNode environment, boolean removals) {
        environment.fieldNames().forEachRemaining(name -> {
            if (!ManagedShellEnvironment.isKey(name)) {
                throw new ManagedAgentException(400, "shell_environment_key_not_allowed",
                        "The Shell environment has a name that no host may set.");
            }
        });
        Map<String, String> values;
        try {
            values = ManagedShellEnvironment.parse(environment);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_shell_environment", error.getMessage());
        }
        if (!removals && values.containsValue(null)) {
            throw new ManagedAgentException(400, "invalid_shell_environment",
                    "Leave a Shell variable out to clear it; null is accepted for one Turn only.");
        }
        return values;
    }

    /** The values of an optional request field; an empty object changes nothing. */
    static Map<String, String> optional(JsonNode environment, boolean removals) {
        Map<String, String> values = environment == null ? Map.of() : parse(environment, removals);
        return values.isEmpty() ? null : values;
    }
}
