package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleFile;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRulesStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRulesStore.Rules;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.util.List;

/** Operator-only routes with which a host reads and replaces the {@code .qwen/rules} files of a Workspace. */
@RestController
public final class WorkspaceRulesOperatorController {
    private static final String PATH = "/internal/managed-workspaces/v1/workspaces/{workspaceId}/rules";
    private static final int BODY_LIMIT = 1280 * 1024;
    private final ManagedRulesStore store;
    private final ManagedAgentProperties properties;
    private final ServerProperties server;
    private final ObjectMapper json = new ObjectMapper()
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT);

    public WorkspaceRulesOperatorController(ManagedRulesStore store, ManagedAgentProperties properties,
            ServerProperties server) {
        this.store = store;
        this.properties = properties;
        this.server = server;
    }

    public record SyncRules(Long expectedRevision, List<RuleFile> ruleFiles) {
    }

    @GetMapping(PATH)
    public ResponseEntity<Rules> rules(HttpServletRequest request, @PathVariable String workspaceId) {
        OperatorCredential.require(request, properties, server);
        return noStore(store.rules(request.getHeader(TenantContextFilter.HEADER), workspaceId));
    }

    @PostMapping(value = PATH, consumes = "application/json")
    public ResponseEntity<Rules> syncRules(HttpServletRequest request, @PathVariable String workspaceId)
            throws IOException {
        OperatorCredential.require(request, properties, server);
        byte[] bytes = request.getInputStream().readNBytes(BODY_LIMIT + 1);
        if (bytes.length > BODY_LIMIT) {
            throw new ManagedAgentException(413, "rules_too_large",
                    "The request body exceeds " + (BODY_LIMIT / 1024) + " KiB.");
        }
        SyncRules input;
        try {
            input = json.readValue(bytes, SyncRules.class);
        } catch (IOException error) {
            input = null;
        }
        if (input == null) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid Workspace rules.");
        }
        return noStore(store.sync(request.getHeader(TenantContextFilter.HEADER), workspaceId,
                input.expectedRevision(), input.ruleFiles()));
    }

    private static ResponseEntity<Rules> noStore(Rules body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
