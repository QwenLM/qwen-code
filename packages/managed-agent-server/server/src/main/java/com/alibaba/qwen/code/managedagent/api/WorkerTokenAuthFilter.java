package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.personalworker.PersonalWorkerModels.AuthenticatedWorkerNode;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerNodeService;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.Map;
import java.util.Set;

/**
 * Authenticates Personal NAT Worker device routes under {@code /v1/worker/v1/**}
 * using device-scoped bearer tokens, independent of the public gateway
 * signature filter and internal Harness/Broker tokens.
 */
@Component
public class WorkerTokenAuthFilter extends OncePerRequestFilter {
    public static final String PREFIX = "/v1/worker/v1/";
    public static final String ATTRIBUTE = AuthenticatedWorkerNode.class.getName();
    private static final Set<String> UNKEYED_ROUTES =
            Set.of(
                    "/v1/worker/v1/pairing/start",
                    "/v1/worker/v1/pairing/poll",
                    "/v1/worker/v1/enroll");

    private final PersonalWorkerNodeService nodeService;
    private final ObjectMapper json;

    public WorkerTokenAuthFilter(
            PersonalWorkerNodeService nodeService,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.nodeService = nodeService;
        this.json = json;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = PublicSurface.pathWithinApplication(request);
        return !path.startsWith(PREFIX);
    }

    @Override
    protected void doFilterInternal(
            HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        if (!nodeService.enabled()) {
            writeError(
                    response,
                    HttpServletResponse.SC_SERVICE_UNAVAILABLE,
                    "personal_worker_disabled",
                    "Personal NAT Worker support is disabled on this server.");
            return;
        }
        String path = PublicSurface.pathWithinApplication(request);
        if (UNKEYED_ROUTES.contains(path)) {
            chain.doFilter(request, response);
            return;
        }
        String header = request.getHeader(HttpHeaders.AUTHORIZATION);
        String token = extractBearer(header);
        AuthenticatedWorkerNode worker = nodeService.authenticateBearerToken(token);
        if (worker == null) {
            writeError(
                    response,
                    HttpServletResponse.SC_UNAUTHORIZED,
                    "worker_token_invalid",
                    "Missing, revoked, or invalid personal worker credential.");
            return;
        }
        request.setAttribute(ATTRIBUTE, worker);
        chain.doFilter(request, response);
    }

    private static String extractBearer(String header) {
        if (header == null || header.length() < 8) {
            return null;
        }
        if (!header.regionMatches(true, 0, "Bearer ", 0, 7)) {
            return null;
        }
        return header.substring(7).trim();
    }

    private void writeError(
            HttpServletResponse response, int status, String code, String message)
            throws IOException {
        response.setStatus(status);
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        json.writeValue(
                response.getOutputStream(),
                Map.of("error", Map.of("code", code, "message", message)));
    }
}
