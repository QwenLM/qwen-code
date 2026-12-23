package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore.UserInstructions;
import com.alibaba.qwen.code.managedagent.persistence.ManagedInstructionStore.WorkspaceInstructions;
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

/**
 * Operator-only instruction routes: the tenant's default user instructions
 * and the sync of a Workspace's repository files after they change.
 */
@RestController
public final class InstructionOperatorController {
    private static final String BASE = "/internal/managed-workspaces/v1";
    private static final int DEFAULT_USER_BODY_LIMIT = 160 * 1024;
    private static final int WORKSPACE_SYNC_BODY_LIMIT = 640 * 1024;
    private final ManagedInstructionStore store;
    private final ManagedAgentProperties properties;
    private final ServerProperties server;
    private final ObjectMapper json = new ObjectMapper()
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT);

    public InstructionOperatorController(ManagedInstructionStore store, ManagedAgentProperties properties,
            ServerProperties server) {
        this.store = store;
        this.properties = properties;
        this.server = server;
    }

    public record SetDefault(Long expectedRevision, String text) {
    }

    public record SyncWorkspace(Long expectedRevision, List<InstructionTexts.InstructionFile> instructionFiles) {
    }

    @GetMapping(BASE + "/default-user-instructions")
    public ResponseEntity<UserInstructions> defaultUser(HttpServletRequest request) {
        OperatorCredential.require(request, properties, server);
        return noStore(store.defaultUser(tenant(request)));
    }

    @PostMapping(value = BASE + "/default-user-instructions", consumes = "application/json")
    public ResponseEntity<UserInstructions> setDefaultUser(HttpServletRequest request) throws IOException {
        OperatorCredential.require(request, properties, server);
        SetDefault input = read(request, SetDefault.class, DEFAULT_USER_BODY_LIMIT);
        if (input.text() == null) {
            throw invalid();
        }
        return noStore(store.setDefaultUser(tenant(request), input.expectedRevision(), input.text()));
    }

    @GetMapping(BASE + "/workspaces/{workspaceId}/instructions")
    public ResponseEntity<WorkspaceInstructions> workspace(HttpServletRequest request,
            @PathVariable String workspaceId) {
        OperatorCredential.require(request, properties, server);
        return noStore(store.operatorWorkspace(tenant(request), workspaceId));
    }

    @PostMapping(value = BASE + "/workspaces/{workspaceId}/instructions", consumes = "application/json")
    public ResponseEntity<WorkspaceInstructions> syncWorkspace(HttpServletRequest request,
            @PathVariable String workspaceId) throws IOException {
        OperatorCredential.require(request, properties, server);
        SyncWorkspace input = read(request, SyncWorkspace.class, WORKSPACE_SYNC_BODY_LIMIT);
        return noStore(store.syncWorkspace(tenant(request), workspaceId, input.expectedRevision(),
                input.instructionFiles()));
    }

    private <T> T read(HttpServletRequest request, Class<T> type, int limit) throws IOException {
        byte[] bytes = request.getInputStream().readNBytes(limit + 1);
        if (bytes.length > limit) {
            throw new ManagedAgentException(413, "instructions_too_large",
                    "The request body exceeds " + (limit / 1024) + " KiB.");
        }
        try {
            T value = json.readValue(bytes, type);
            if (value == null) {
                throw invalid();
            }
            return value;
        } catch (IOException error) {
            throw invalid();
        }
    }

    private static String tenant(HttpServletRequest request) {
        return request.getHeader(TenantContextFilter.HEADER);
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid instructions.");
    }

    private static <T> ResponseEntity<T> noStore(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
