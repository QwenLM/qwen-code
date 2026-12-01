package com.alibaba.qwen.code.managedagent.session;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.mock.web.MockAsyncContext;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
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
    void aLiveRequestReceivesTheProducerFailure() throws Exception {
        StreamController controller = new StreamController();
        MvcResult result = open(controller);
        var failure = new IllegalStateException("producer failed");

        controller.emitter.completeWithError(failure);
        assertThat(result.getAsyncResult()).isSameAs(failure);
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
