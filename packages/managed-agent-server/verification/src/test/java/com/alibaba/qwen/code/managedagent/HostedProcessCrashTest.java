package com.alibaba.qwen.code.managedagent;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import static com.alibaba.qwen.code.managedagent.HostedProcessCrashIT.outOfOrderSuffix;
import static org.assertj.core.api.Assertions.assertThat;

class HostedProcessCrashTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    @Timeout(30)
    void reorderedSuffixSkipsDeltasAnchoredAtTheCurrentCursor() throws Exception {
        var batch = (ObjectNode) JSON.readTree("""
                {"afterSequence":6,"throughSequence":7,"events":[{"id":6,"deltaSeq":2},{"id":7}]}
                """);
        assertThat(outOfOrderSuffix(batch)).isNull();
        batch.put("throughSequence", 8);
        batch.withArray("events").addObject().put("id", 8);
        var early = outOfOrderSuffix(batch);
        assertThat(early.path("afterSequence").asLong()).isEqualTo(7);
        assertThat(early.path("events")).isEqualTo(JSON.readTree("[{\"id\":8}]"));
        assertThat(batch.path("events").size()).isEqualTo(3);
        assertThat(batch.path("afterSequence").asLong()).isEqualTo(6);
    }

    @Test
    @Timeout(30)
    void reorderedSuffixUsesTheFirstEventWhenItAdvancesTheCursor() throws Exception {
        var batch = (ObjectNode) JSON.readTree("""
                {"afterSequence":6,"throughSequence":9,"events":[{"id":7},{"id":8},{"id":9}]}
                """);

        var early = outOfOrderSuffix(batch);

        assertThat(early.path("afterSequence").asLong()).isEqualTo(7);
        assertThat(early.path("events")).isEqualTo(JSON.readTree("""
                [{"id":8},{"id":9}]
                """));
    }
}
