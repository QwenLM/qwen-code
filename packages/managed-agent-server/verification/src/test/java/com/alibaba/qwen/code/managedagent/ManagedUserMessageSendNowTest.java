package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Command;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Snapshot;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@SpringBootTest(properties = {
        "spring.datasource.url=${qwen.queue-test.jdbc-url:jdbc:h2:mem:managed-user-message-send-now;"
                + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE}",
        "spring.datasource.driver-class-name=${qwen.queue-test.jdbc-driver:org.h2.Driver}",
        "spring.datasource.username=${qwen.queue-test.jdbc-user:sa}",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@Transactional
class ManagedUserMessageSendNowTest {
    private static final String TENANT = "tenant-send-now";
    private static final String ACTOR = "actor-send-now";

    @Autowired
    private ManagedAgentService agents;
    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;
    @Autowired
    private ObjectMapper json;
    @Autowired
    private RequestDigests digests;

    private ManagedAgentService queueAgents;
    private JdbcManagedUserMessageStore messages;
    private String session;

    @BeforeEach
    void setUp() {
        session = agents.createSession(TENANT, ACTOR, "create-" + UUID.randomUUID(),
                "qwen-code", null, "send-now", Map.of(), List.of()).sessionId();
        queueAgents = mock(ManagedAgentService.class);
        when(queueAgents.supportsUserMessageQueue()).thenReturn(true);
        when(queueAgents.supportsUserMessageSendNow()).thenReturn(true);
        when(queueAgents.requestUserMessageSendNow(TENANT, session)).thenReturn(true);
        when(queueAgents.authorizeUserMessageRead(any(), any(), any()))
                .thenAnswer(call -> agents.authorizeUserMessageRead(
                        call.getArgument(0), call.getArgument(1), call.getArgument(2)));
        when(queueAgents.userMessageInput(anyList()))
                .thenAnswer(call -> agents.userMessageInput(call.getArgument(0)));
        messages = VerificationFixtures.configure(
                new JdbcManagedUserMessageStore(jdbc, json, digests, queueAgents));
    }

    @ParameterizedTest
    @ValueSource(strings = {"ACCEPTED", "RUNNING"})
    void sendNowWakesActiveTurnOnceAndReplaysIdempotently(String turnStatus) {
        insertTurn(turnStatus);
        messages.command(TENANT, ACTOR, session, "submit-1",
                new Command("submit", null, null, List.of(new InputBlock("input_text", "steer"))));

        Command sendNow = new Command("send_now", null, null, null);
        Snapshot first = messages.command(TENANT, ACTOR, session, "send-now-1", sendNow);
        Snapshot replay = messages.command(TENANT, ACTOR, session, "send-now-1", sendNow);

        assertThat(first.messages()).hasSize(1);
        assertThat(replay).isEqualTo(first);
        verify(queueAgents, times(1)).requestUserMessageSendNow(TENANT, session);
    }

    @Test
    void sendNowDoesNotWakeATurnThatAlreadyFinished() {
        insertTurn("COMPLETED");
        messages.command(TENANT, ACTOR, session, "submit-completed",
                new Command("submit", null, null, List.of(new InputBlock("input_text", "steer"))));

        Snapshot snapshot = messages.command(TENANT, ACTOR, session, "send-now-completed",
                new Command("send_now", null, null, null));

        assertThat(snapshot.messages()).hasSize(1);
        verify(queueAgents, never()).requestUserMessageSendNow(any(), any());
    }

    @Test
    void sendNowDoesNotWakeIdleOrEmptySession() {
        messages.command(TENANT, ACTOR, session, "submit-idle",
                new Command("submit", null, null, List.of(new InputBlock("input_text", "queued"))));
        messages.command(TENANT, ACTOR, session, "send-now-idle",
                new Command("send_now", null, null, null));
        verify(queueAgents, never()).requestUserMessageSendNow(any(), any());

        insertTurn("RUNNING");
        messages.claim(TENANT, session, latestPromptId(), false);
        messages.command(TENANT, ACTOR, session, "send-now-claimed",
                new Command("send_now", null, null, null));
        verify(queueAgents, never()).requestUserMessageSendNow(any(), any());
    }

    @Test
    void sendNowRefusesUnsupportedPausedOrInvalidPayloads() {
        insertTurn("RUNNING");
        messages.command(TENANT, ACTOR, session, "submit-1",
                new Command("submit", null, null, List.of(new InputBlock("input_text", "steer"))));

        assertCode("invalid_request", () -> messages.command(TENANT, ACTOR, session, "bad-fields",
                new Command("send_now", "umsg_1", null, null)));

        when(queueAgents.supportsUserMessageSendNow()).thenReturn(false);
        assertCode("unsupported_feature", () -> messages.command(TENANT, ACTOR, session, "unsupported",
                new Command("send_now", null, null, null)));

        when(queueAgents.supportsUserMessageSendNow()).thenReturn(true);
        insertTurn("FAILED");
        assertCode("user_message_queue_paused", () -> messages.command(TENANT, ACTOR, session, "paused",
                new Command("send_now", null, null, null)));
        verify(queueAgents, never()).requestUserMessageSendNow(any(), any());
    }

    private void insertTurn(String status) {
        String id = "turn-" + UUID.randomUUID();
        String prompt = "prompt-" + UUID.randomUUID();
        long created = jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, session) + 1;
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                        + " status, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?)",
                TENANT, session, id, prompt, "sha256:" + "0".repeat(64), status, created, created);
    }

    private String latestPromptId() {
        return jdbc.queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY gmt_create DESC, turn_id DESC LIMIT 1",
                String.class, TENANT, session);
    }

    private void assertCode(String code, org.assertj.core.api.ThrowableAssert.ThrowingCallable action) {
        assertThatThrownBy(action).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
