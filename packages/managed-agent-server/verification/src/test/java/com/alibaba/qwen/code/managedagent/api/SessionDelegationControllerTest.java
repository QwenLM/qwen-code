package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels.Answer;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels.Dispatch;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.session.SessionDelegationService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** The wire contract of the dispatch route that the Hosted Harness calls (#22906). */
class SessionDelegationControllerTest {
    private static final Dispatch REQUEST = new Dispatch("workspace-a", "harness-a", 3, "run-1");
    private final SessionDelegationService service = mock(SessionDelegationService.class);
    private final ObjectMapper mapper = new ObjectMapper();
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new SessionDelegationController(service))
            .setCustomArgumentResolvers(new TenantContextArgumentResolver())
            .setControllerAdvice(new ApiExceptionHandler())
            .addFilters(new TenantContextFilter(mapper)).build();

    @Test
    void answersWithTheTarget() throws Exception {
        when(service.dispatch("tenant", "session", "writer", REQUEST))
                .thenReturn(new Answer("dispatched", "target", "turn", null, null));
        dispatch(mapper.writeValueAsString(REQUEST)).andExpect(status().isOk())
                .andExpect(content().json("{\"state\":\"dispatched\",\"targetSessionId\":\"target\","
                        + "\"targetTurnId\":\"turn\"}"));
    }

    @Test
    void aRefusalIsAnAnswerAndARetryableFailureIsNot() throws Exception {
        when(service.dispatch("tenant", "session", "writer", REQUEST))
                .thenReturn(new Answer("refused", null, null, "delegation_target_unavailable", "Not available."))
                .thenThrow(new ManagedAgentException(503, "delegation_harness_unavailable", "Later."));
        String body = mapper.writeValueAsString(REQUEST);
        dispatch(body).andExpect(status().isOk()).andExpect(jsonPath("$.state").value("refused"))
                .andExpect(jsonPath("$.code").value("delegation_target_unavailable"))
                .andExpect(jsonPath("$.message").value("Not available."));
        dispatch(body).andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error.code").value("delegation_harness_unavailable"));
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "{\"workspaceId\":\"workspace-a\",\"writerId\":\"harness-a\",\"writerGeneration\":3}",
        "{\"workspaceId\":\"workspace-a\",\"writerGeneration\":3,\"childRunId\":\"run-1\"}",
        "{\"writerId\":\"harness-a\",\"writerGeneration\":3,\"childRunId\":\"run-1\"}",
        "{\"workspaceId\":\"workspace-a\",\"writerId\":\"harness-a\",\"writerGeneration\":0,\"childRunId\":\"run-1\"}"
    })
    void refusesAnIncompleteRequestBeforeTheServiceRuns(String body) throws Exception {
        dispatch(body).andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
        verifyNoInteractions(service);
    }

    private ResultActions dispatch(String body) throws Exception {
        return mvc.perform(post("/internal/managed-session-store/v1/sessions/session/delegations:dispatch")
                .header("X-Qwen-Tenant-Id", "tenant").header("X-Qwen-Managed-Writer-Token", "writer")
                .contentType(MediaType.APPLICATION_JSON).content(body));
    }
}
