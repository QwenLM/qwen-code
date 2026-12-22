package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class AgentStoreRowsTest {
    @Test
    void publicIdsSortByCreationTime() throws Exception {
        String first = AgentStoreRows.publicId("evt");
        Thread.sleep(2);
        String second = AgentStoreRows.publicId("evt");

        assertThat(first).matches("evt_[0-9a-f]{32}").isLessThan(second);
        assertThat(AgentStoreRows.publicId("evt")).isNotEqualTo(AgentStoreRows.publicId("evt"));
    }
}
