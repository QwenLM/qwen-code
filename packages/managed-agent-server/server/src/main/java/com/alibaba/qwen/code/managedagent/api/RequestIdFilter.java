package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpController;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.MDC;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.UUID;
import java.util.regex.Pattern;

@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class RequestIdFilter extends OncePerRequestFilter {
    public static final String HEADER = "X-Request-Id";
    private static final String MDC_KEY = "requestId";
    private static final String TRACE_ID_MDC_KEY = "traceId";
    private static final String ATTRIBUTE = RequestIdFilter.class.getName();
    // Header-safe and log-safe: visible ASCII only, up to the contract's 128.
    private static final Pattern SAFE = Pattern.compile("[\\x21-\\x7E]{1,128}");
    private final ManagedTracer tracer;

    public RequestIdFilter() {
        this(ManagedTracer.NOOP);
    }

    @Autowired
    public RequestIdFilter(ObjectProvider<ManagedTracer> tracer) {
        this(tracer == null ? null : tracer.getIfAvailable());
    }

    public RequestIdFilter(ManagedTracer tracer) {
        this.tracer = tracer == null ? ManagedTracer.NOOP : tracer;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
            HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String supplied = request.getHeader(HEADER);
        use(request, response, supplied != null
                && SAFE.matcher(supplied).matches() ? supplied
                : UUID.randomUUID().toString());
        ManagedTracer.Scope traceScope = null;
        boolean putTraceId = false;
        try {
            TraceContext inbound = TraceContext.parse(
                    request.getHeader(TraceContext.TRACEPARENT),
                    request.getHeader(TraceContext.TRACESTATE));
            if (inbound != null) {
                // Skip Runtime Broker paths: RuntimeBrokerHttpProtocol extracts the
                // inbound header itself and picks SpanKind.SERVER when no upstream
                // HTTP observation span is active.
                if (tracer.isEnabled() && tracer.currentContext().isEmpty()
                        && !isRuntimeBrokerRequest(request)) {
                    traceScope = tracer.makeCurrent(inbound);
                }
                if (MDC.get(TRACE_ID_MDC_KEY) == null) {
                    MDC.put(TRACE_ID_MDC_KEY, inbound.traceId());
                    putTraceId = true;
                }
            }
            chain.doFilter(request, response);
        } finally {
            if (traceScope != null) {
                traceScope.close();
            }
            MDC.remove(MDC_KEY);
            if (putTraceId) {
                MDC.remove(TRACE_ID_MDC_KEY);
            }
        }
    }

    private static boolean isRuntimeBrokerRequest(HttpServletRequest request) {
        String path = PublicSurface.pathWithinApplication(request);
        return path.equals(RuntimeBrokerHttpController.ROUTE_PREFIX)
                || path.startsWith(RuntimeBrokerHttpController.ROUTE_PREFIX + "/");
    }

    // The contract allows any string up to 128 characters, so an id that is
    // unsafe to echo is ignored rather than rejected.
    public static void useClientId(HttpServletRequest request,
            HttpServletResponse response, String requestId) {
        if (requestId != null && SAFE.matcher(requestId).matches()) {
            use(request, response, requestId);
        }
    }

    public static String current(HttpServletRequest request) {
        return (String) request.getAttribute(ATTRIBUTE);
    }

    private static void use(HttpServletRequest request,
            HttpServletResponse response, String requestId) {
        request.setAttribute(ATTRIBUTE, requestId);
        response.setHeader(HEADER, requestId);
        MDC.put(MDC_KEY, requestId);
    }
}
