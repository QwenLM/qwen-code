package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletException;
import jakarta.servlet.ServletInputStream;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * Streaming request-body byte bound for public {@code /v1/worker/v1/**}
 * endpoints before Spring materializes {@code @RequestBody} JSON. Skips
 * publication upload routes which already enforce their own bounded streaming
 * limits and concurrency permits in {@link WorkerPublicationController}.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 20)
public class WorkerBodyLimitFilter extends OncePerRequestFilter {
    static final int PAIRING_OR_ENROLL_LIMIT_BYTES = 16 * 1024;
    static final int CONTROL_LIMIT_BYTES = 64 * 1024;
    static final int REPLY_ENVELOPE_OVERHEAD_BYTES = 64 * 1024;

    private final ManagedAgentSettings settings;
    private final ObjectMapper objectMapper;

    public WorkerBodyLimitFilter(
            ManagedAgentSettings settings,
            @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper) {
        this.settings = settings;
        this.objectMapper = objectMapper;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String method = request.getMethod();
        if (!"POST".equals(method) && !"PUT".equals(method)) {
            return true;
        }
        String path = PublicSurface.pathWithinApplication(request);
        if (!path.startsWith("/v1/worker/v1/")) {
            return true;
        }
        return path.startsWith("/v1/worker/v1/sessions/") && path.contains("/publications/");
    }

    @Override
    protected void doFilterInternal(
            HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String path = PublicSurface.pathWithinApplication(request);
        int limit = limitFor(path);
        if (request.getContentLengthLong() > limit) {
            refuse(response);
            return;
        }
        byte[] body = request.getInputStream().readNBytes(limit + 1);
        if (body.length > limit) {
            refuse(response);
            return;
        }
        chain.doFilter(new CachedBodyRequest(request, body), response);
    }

    private int limitFor(String path) {
        if ("/v1/worker/v1/pairings".equals(path)
                || "/v1/worker/v1/pairings/poll".equals(path)
                || "/v1/worker/v1/enroll".equals(path)) {
            return PAIRING_OR_ENROLL_LIMIT_BYTES;
        }
        if (path.startsWith("/v1/worker/v1/requests/") && path.endsWith(":reply")) {
            int maxPayload = Math.max(64 * 1024, settings.getPersonalWorker().getMaxPayloadBytes());
            return maxPayload + REPLY_ENVELOPE_OVERHEAD_BYTES;
        }
        return CONTROL_LIMIT_BYTES;
    }

    private void refuse(HttpServletResponse response) throws IOException {
        response.setStatus(HttpServletResponse.SC_REQUEST_ENTITY_TOO_LARGE);
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        objectMapper.writeValue(
                response.getOutputStream(),
                Map.of(
                        "error",
                        Map.of(
                                "code",
                                "personal_worker_payload_too_large",
                                "message",
                                "Personal worker request body exceeds the allowed byte limit.")));
    }

    private static final class CachedBodyRequest extends HttpServletRequestWrapper {
        private final byte[] body;

        CachedBodyRequest(HttpServletRequest request, byte[] body) {
            super(request);
            this.body = body;
        }

        @Override
        public ServletInputStream getInputStream() {
            ByteArrayInputStream source = new ByteArrayInputStream(body);
            return new ServletInputStream() {
                @Override
                public boolean isFinished() {
                    return source.available() == 0;
                }

                @Override
                public boolean isReady() {
                    return true;
                }

                @Override
                public void setReadListener(ReadListener readListener) {
                    throw new UnsupportedOperationException();
                }

                @Override
                public int read() {
                    return source.read();
                }

                @Override
                public int read(byte[] b, int off, int len) {
                    return source.read(b, off, len);
                }
            };
        }

        @Override
        public BufferedReader getReader() {
            return new BufferedReader(
                    new InputStreamReader(getInputStream(), StandardCharsets.UTF_8));
        }

        @Override
        public int getContentLength() {
            return body.length;
        }

        @Override
        public long getContentLengthLong() {
            return body.length;
        }
    }
}
