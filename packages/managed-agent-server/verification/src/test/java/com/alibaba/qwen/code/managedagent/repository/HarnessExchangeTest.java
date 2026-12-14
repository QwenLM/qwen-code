package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

class HarnessExchangeTest {
    @Test
    void onlyAPromptPostStartsATurn() {
        assertThat(new Exchange("POST", "/session/s-1/prompt", Map.of(), null).startsTurn()).isTrue();
        assertThat(new Exchange("GET", "/session/s-1/prompt", Map.of(), null).startsTurn()).isFalse();
        assertThat(new Exchange("POST", "/session/s-1/prompt?x=1", Map.of(), null).startsTurn()).isFalse();
        assertThat(new Exchange("POST", "/session/s-1/prompts", Map.of(), null).startsTurn()).isFalse();
        assertThat(new Exchange("POST", "/session/s-1/child/prompt", Map.of(), null).startsTurn()).isFalse();
        assertThat(new Exchange("POST", "/session/s-1/cancel", Map.of(), null).startsTurn()).isFalse();
    }
}
