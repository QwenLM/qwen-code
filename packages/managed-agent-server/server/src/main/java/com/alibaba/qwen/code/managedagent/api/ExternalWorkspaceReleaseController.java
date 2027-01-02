package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.lang.Nullable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Lets the host of an external Worker take back the slot of a Workspace that nobody uses. */
@RestController
public class ExternalWorkspaceReleaseController {
    private static final int BODY_LIMIT = 16384;
    // Leaves time to answer before the 60-second timeout of a front door.
    private static final long BUDGET_SECONDS = 50;

    private final RuntimeBrokerService broker;
    private final ManagedAgentProperties properties;
    private final ServerProperties server;
    private final ObjectMapper json = new ObjectMapper()
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

    public ExternalWorkspaceReleaseController(@Nullable RuntimeBrokerService broker, ManagedAgentProperties properties,
            ServerProperties server) {
        this.broker = broker;
        this.properties = properties;
        this.server = server;
    }

    public record Request(String workspaceId, String provisionRequestId, String requestId) {
    }

    @PostMapping(value = "/internal/managed-workspaces/v1/workspace:release-external", consumes = "application/json")
    public ResponseEntity<Map<String, Object>> release(HttpServletRequest request, HttpServletResponse response)
            throws IOException {
        response.setHeader("Cache-Control", "no-store");
        OperatorCredential.require(request, properties, server);
        byte[] bytes = request.getInputStream().readNBytes(BODY_LIMIT + 1);
        if (bytes.length > BODY_LIMIT) {
            throw new RuntimeBrokerException(413, "payload_too_large", "Release payload exceeds the limit.", false);
        }
        Request input;
        try {
            input = json.readValue(bytes, Request.class);
            if (input == null || input.workspaceId() == null || !input.workspaceId().matches("[A-Za-z0-9._-]{1,128}")
                    || input.provisionRequestId() == null
                    || !input.provisionRequestId().matches("[\\x21-\\x7e]{1,128}")
                    || input.requestId() != null && !input.requestId().matches("[\\x21-\\x7e]{1,128}")) {
                throw new IllegalArgumentException();
            }
        } catch (IOException | IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_workspace_release",
                    "Invalid external Workspace release.", false);
        }
        RequestIdFilter.useClientId(request, response, input.requestId());
        if (broker == null) {
            throw unconfirmed();
        }
        try {
            broker.releaseIdleWorkspace(request.getHeader(TenantContextFilter.HEADER), input.workspaceId(),
                    input.provisionRequestId()).toCompletableFuture().get(BUDGET_SECONDS, TimeUnit.SECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw unconfirmed();
        } catch (TimeoutException timeout) {
            throw unconfirmed();
        } catch (ExecutionException failure) {
            Throwable cause = failure.getCause();
            while (cause instanceof CompletionException && cause.getCause() != null) {
                cause = cause.getCause();
            }
            throw cause instanceof RuntimeBrokerException refusal ? refusal : unconfirmed();
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("released", true));
    }

    private static RuntimeBrokerException unconfirmed() {
        return new RuntimeBrokerException(503, "runtime_binding_unavailable",
                "The release is not confirmed yet. Repeat the same request.", true);
    }
}
