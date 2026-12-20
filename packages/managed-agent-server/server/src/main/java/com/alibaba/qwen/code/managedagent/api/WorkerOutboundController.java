package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.EnrollResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingPollResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.PairingStartResult;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.RelayRequest;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerPollCommand;
import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.WorkerReplyCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerRelayService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Outbound device-facing surface for Personal NAT Workers ({@code /v1/worker/v1/**}). */
@RestController
@RequestMapping("/v1/worker/v1")
public class WorkerOutboundController {
    private final PersonalWorkerNodeService nodeService;
    private final PersonalWorkerRelayService relayService;

    public WorkerOutboundController(
            PersonalWorkerNodeService nodeService, PersonalWorkerRelayService relayService) {
        this.nodeService = nodeService;
        this.relayService = relayService;
    }

    @PostMapping("/pairing/start")
    public Map<String, Object> startPairing(@RequestBody(required = false) Map<String, Object> body) {
        Map<String, Object> req = body == null ? Map.of() : body;
        PairingStartResult started =
                nodeService.startPairing(
                        str(req.get("displayName")),
                        str(req.get("platform")),
                        str(req.get("clientVersion")),
                        intOrDefault(req.get("protocolVersion"), 1));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("pairingId", started.pairingId());
        out.put("deviceCode", started.deviceCode());
        out.put("userCode", started.userCode());
        out.put("verificationPath", started.verificationPath());
        out.put("pollIntervalSeconds", started.pollIntervalSeconds());
        out.put("expiresAt", started.expiresAt());
        return out;
    }

    @PostMapping("/pairing/poll")
    public Map<String, Object> pollPairing(@RequestBody(required = false) Map<String, Object> body) {
        Map<String, Object> req = body == null ? Map.of() : body;
        PairingPollResult result = nodeService.pollPairing(str(req.get("deviceCode")));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("status", result.status());
        if (result.nodeId() != null) {
            out.put("nodeId", result.nodeId());
        }
        if (result.deviceToken() != null) {
            out.put("deviceToken", result.deviceToken());
        }
        out.put("displayName", result.displayName());
        out.put("expiresAt", result.expiresAt());
        return out;
    }

    @PostMapping("/enroll")
    public Map<String, Object> enroll(@RequestBody(required = false) Map<String, Object> body) {
        Map<String, Object> req = body == null ? Map.of() : body;
        EnrollResult enrolled =
                nodeService.enrollWithToken(
                        str(req.get("enrollmentToken")),
                        str(req.get("displayName")),
                        str(req.get("platform")),
                        str(req.get("clientVersion")),
                        intOrDefault(req.get("protocolVersion"), 1));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("nodeId", enrolled.nodeId());
        out.put("deviceToken", enrolled.deviceToken());
        out.put("displayName", enrolled.displayName());
        return out;
    }

    @PostMapping("/poll")
    public Map<String, Object> poll(
            HttpServletRequest httpRequest,
            @RequestBody(required = false) Map<String, Object> body) {
        AuthenticatedWorkerNode worker = requireWorker(httpRequest);
        Map<String, Object> req = body == null ? Map.of() : body;
        WorkerPollCommand cmd =
                new WorkerPollCommand(
                        str(req.get("connectionId")),
                        str(req.get("agentBootId")),
                        str(req.get("hostBootId")),
                        intOrDefault(req.get("protocolVersion"), 1),
                        str(req.get("clientVersion")),
                        str(req.get("platform")),
                        stringList(req.get("capabilities")),
                        stringList(req.get("allowedRoots")),
                        intOrDefault(req.get("maxItems"), 4),
                        longOrDefault(req.get("waitMillis"), 20_000L));
        List<RelayRequest> claimed = relayService.poll(worker, cmd);
        List<Map<String, Object>> items = claimed.stream().map(WorkerOutboundController::toWireRequest).toList();
        return Map.of("nodeId", worker.nodeId(), "requests", items);
    }

    @PostMapping("/requests/{requestId}:reply")
    public Map<String, Object> reply(
            HttpServletRequest httpRequest,
            @PathVariable("requestId") String requestId,
            @RequestBody(required = false) Map<String, Object> body) {
        AuthenticatedWorkerNode worker = requireWorker(httpRequest);
        Map<String, Object> req = body == null ? Map.of() : body;
        WorkerReplyCommand cmd =
                new WorkerReplyCommand(
                        str(req.get("connectionId")),
                        intOrDefault(req.get("status"), 200),
                        stringMap(req.get("headers")),
                        str(req.get("body")),
                        str(req.get("errorCode")));
        boolean accepted = relayService.reply(worker, requestId, cmd);
        return Map.of("accepted", accepted, "requestId", requestId);
    }

    @PostMapping("/token:rotate")
    public Map<String, Object> rotateToken(HttpServletRequest httpRequest) {
        AuthenticatedWorkerNode worker = requireWorker(httpRequest);
        String newToken = nodeService.rotateToken(worker);
        return Map.of("nodeId", worker.nodeId(), "deviceToken", newToken);
    }

    private static AuthenticatedWorkerNode requireWorker(HttpServletRequest request) {
        Object attr = request.getAttribute(WorkerTokenAuthFilter.ATTRIBUTE);
        if (attr instanceof AuthenticatedWorkerNode worker) {
            return worker;
        }
        throw new ManagedAgentException(
                401, "worker_token_invalid", "Personal worker authentication is required.");
    }

    private static Map<String, Object> toWireRequest(RelayRequest req) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("requestId", req.requestId());
        out.put("kind", req.kind());
        out.put("method", req.method());
        out.put("path", req.path());
        out.put("headers", req.headers());
        if (req.bodyPayload() != null) {
            out.put("body", req.bodyPayload());
        }
        if (req.bindingId() != null) {
            out.put("bindingId", req.bindingId());
        }
        out.put("runtimeGeneration", req.runtimeGeneration());
        out.put("expiresAt", req.expiresAt());
        return out;
    }

    private static String str(Object value) {
        return value instanceof String s ? s : null;
    }

    private static int intOrDefault(Object value, int fallback) {
        return value instanceof Number n ? n.intValue() : fallback;
    }

    private static long longOrDefault(Object value, long fallback) {
        return value instanceof Number n ? n.longValue() : fallback;
    }

    private static List<String> stringList(Object value) {
        if (!(value instanceof List<?> raw)) {
            return List.of();
        }
        return raw.stream().filter(String.class::isInstance).map(String.class::cast).toList();
    }

    private static Map<String, String> stringMap(Object value) {
        if (!(value instanceof Map<?, ?> raw)) {
            return Map.of();
        }
        Map<String, String> result = new LinkedHashMap<>();
        raw.forEach(
                (k, v) -> {
                    if (k instanceof String ks && v instanceof String vs) {
                        result.put(ks, vs);
                    }
                });
        return result;
    }
}
