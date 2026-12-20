package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.api.ClientFilesController;
import com.alibaba.qwen.code.managedagent.api.ManagedSideQueryController;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockAsyncContext;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;

class ManagedSseEmitterTest {
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void producerCanFinishWhenTheContainerRejectsDispatch(boolean failed) throws Exception {
        StreamController controller = new StreamController();
        MvcResult result = open(controller);
        var context = (MockAsyncContext) result.getRequest().getAsyncContext();
        var dispatched = new AtomicBoolean();
        context.addDispatchHandler(() -> {
            dispatched.set(true);
            throw new IllegalStateException("AsyncContext has already completed");
        });

        if (failed) {
            controller.emitter.completeWithError(new IllegalArgumentException("producer failed"));
        } else {
            controller.emitter.complete();
        }
        assertThat(dispatched).isTrue();
    }

    @Test
    void clientFileStreamReportsItsOriginalPollingFailure() throws Exception {
        var files = mock(ClientFilesRelayService.class);
        var ready = new CountDownLatch(1);
        var failure = new IllegalStateException("client-file poll failed");
        when(files.requests("tenant", "actor", "session", 1)).thenAnswer(call -> {
            ready.await();
            throw failure;
        });
        var request = post("/api/agent/web-shell/v1/client-files/requests/stream")
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"sessionId":"session","generation":1,"connectionId":"connection"}
                        """);
        assertLiveFailure(new ClientFilesController(files), request, ready, failure);
    }

    @Test
    void sideQueryStreamReportsItsOriginalPollingFailure() throws Exception {
        var queries = mock(ManagedSideQueryService.class);
        var ready = new CountDownLatch(1);
        var failure = new IllegalStateException("side-query poll failed");
        when(queries.get("tenant", "actor", "session", "query"))
                .thenReturn(null).thenAnswer(call -> {
                    ready.await();
                    throw failure;
                });
        var request = get("/v1/agents/sessions/session/side-queries/query/events");
        assertLiveFailure(new ManagedSideQueryController(queries), request, ready, failure);
    }

    private static void assertLiveFailure(Object controller, MockHttpServletRequestBuilder request,
            CountDownLatch ready, RuntimeException failure) throws Exception {
        var mvc = MockMvcBuilders.standaloneSetup(controller)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();
        MvcResult result;
        try {
            result = mvc.perform(request.requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor")))
                    .andExpect(request().asyncStarted()).andReturn();
        } finally {
            ready.countDown();
        }
        assertThat(result.getAsyncResult(5_000)).isSameAs(failure);
    }

    @Test
    void productionStreamEmittersGuardLateCompletions() {
        var service = new ManagedEventStreamService(null, new SessionEventHub(), null,
                new ManagedAgentProperties());

        assertThat(service.emitter()).isInstanceOf(ManagedSseEmitter.class);
    }

    private static MvcResult open(StreamController controller) throws Exception {
        return MockMvcBuilders.standaloneSetup(controller).build().perform(get("/events"))
                .andExpect(request().asyncStarted()).andReturn();
    }

    @RestController
    static class StreamController {
        final ManagedSseEmitter emitter = new ManagedSseEmitter(30_000);

        @GetMapping("/events")
        public SseEmitter events() {
            return emitter;
        }
    }
}
