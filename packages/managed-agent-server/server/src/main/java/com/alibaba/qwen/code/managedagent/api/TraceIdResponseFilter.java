package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.MDC;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.regex.Pattern;

/**
 * Echoes the active OpenTelemetry {@code traceId} in {@value #HEADER} after
 * {@code ServerHttpObservationFilter} ({@code HIGHEST_PRECEDENCE + 1}) has created the server span
 * and before any controller commits response headers.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 2)
public class TraceIdResponseFilter extends OncePerRequestFilter {
    public static final String HEADER = "X-Trace-Id";
    static final String ATTRIBUTE = TraceIdResponseFilter.class.getName();
    private static final String TRACE_ID_MDC_KEY = "traceId";
    private static final String ZERO_TRACE_ID = "00000000000000000000000000000000";
    private static final Pattern TRACE_ID_HEX = Pattern.compile("^[0-9a-f]{32}$");
    private final ManagedTracer tracer;

    public TraceIdResponseFilter() {
        this(ManagedTracer.NOOP);
    }

    @Autowired
    public TraceIdResponseFilter(ObjectProvider<ManagedTracer> tracer) {
        this(tracer == null ? null : tracer.getIfAvailable());
    }

    public TraceIdResponseFilter(ManagedTracer tracer) {
        this.tracer = tracer == null ? ManagedTracer.NOOP : tracer;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
            HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String traceId = resolveActiveTraceId(tracer);
        if (traceId != null) {
            request.setAttribute(ATTRIBUTE, traceId);
            response.setHeader(HEADER, traceId);
        }
        chain.doFilter(request, response);
    }

    public static String current(HttpServletRequest request) {
        if (request != null) {
            Object attribute = request.getAttribute(ATTRIBUTE);
            if (attribute instanceof String traceId && isValidTraceId(traceId)) {
                return traceId;
            }
        }
        String mdc = MDC.get(TRACE_ID_MDC_KEY);
        return isValidTraceId(mdc) ? mdc : null;
    }

    static String resolveActiveTraceId(ManagedTracer tracer) {
        if (tracer != null) {
            String active = tracer.currentContext().map(TraceContext::traceId).orElse(null);
            if (isValidTraceId(active)) {
                return active;
            }
        }
        String mdc = MDC.get(TRACE_ID_MDC_KEY);
        return isValidTraceId(mdc) ? mdc : null;
    }

    static boolean isValidTraceId(String value) {
        return StringUtils.isNotBlank(value)
                && !ZERO_TRACE_ID.equals(value)
                && TRACE_ID_HEX.matcher(value).matches();
    }
}
