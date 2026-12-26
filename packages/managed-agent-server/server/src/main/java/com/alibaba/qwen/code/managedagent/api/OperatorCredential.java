package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.web.ServerProperties;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/** The loopback operator credential every operator-only internal route requires. */
final class OperatorCredential {
    private OperatorCredential() {
    }

    static void require(HttpServletRequest request, ManagedAgentProperties properties, ServerProperties server) {
        if (!loopbackRequest(request, properties, server)) {
            throw denied();
        }
        String token = properties.getRuntimeBroker().getToken();
        String authorization = request.getHeader("Authorization");
        if (token == null || token.isBlank() || authorization == null || authorization.length() > 4096
                || !MessageDigest.isEqual(("Bearer " + token).getBytes(StandardCharsets.UTF_8),
                        authorization.getBytes(StandardCharsets.UTF_8))) {
            throw denied();
        }
    }

    /**
     * Static ops-console assets may load into a browser on the internal loopback
     * listener before the operator enters the bearer token for API calls.
     */
    static void requireLoopback(HttpServletRequest request, ManagedAgentProperties properties,
            ServerProperties server) {
        if (!loopbackRequest(request, properties, server)) {
            throw denied();
        }
    }

    private static boolean loopbackRequest(HttpServletRequest request, ManagedAgentProperties properties,
            ServerProperties server) {
        var internal = properties.getInternalServer();
        boolean loopbackListener = internal.getPort() > 0
                ? request.getLocalPort() == internal.getPort() && loopback(internal.getAddress())
                : server.getAddress() != null && server.getAddress().isLoopbackAddress();
        return loopbackListener && loopback(request.getLocalAddr()) && loopback(request.getRemoteAddr());
    }

    private static RuntimeBrokerException denied() {
        return new RuntimeBrokerException(403, "operator_credential_required",
                "Operator operations require a loopback operator credential.", false);
    }

    private static boolean loopback(String address) {
        return "127.0.0.1".equals(address) || "::1".equals(address) || "0:0:0:0:0:0:0:1".equals(address);
    }
}
