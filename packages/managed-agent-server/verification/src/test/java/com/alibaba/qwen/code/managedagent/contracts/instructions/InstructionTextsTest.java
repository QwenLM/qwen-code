package com.alibaba.qwen.code.managedagent.contracts.instructions;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionFile;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class InstructionTextsTest {
    @Test
    void assemblyTruncatesOnACodePointBoundary() {
        String big = "中".repeat(InstructionTexts.MAX_BYTES / 3);
        String assembled = InstructionTexts.assemble(List.of(new InstructionFile("QWEN.md", big),
                new InstructionFile("AGENTS.md", "tail")));
        assertThat(assembled.getBytes(java.nio.charset.StandardCharsets.UTF_8).length)
                .isLessThanOrEqualTo(InstructionTexts.MAX_BYTES);
        assertThat(assembled).startsWith("--- Context from: QWEN.md ---\n中")
                .endsWith("\n[Truncated: the instructions exceed the Hosted context limit.]").doesNotContain("tail");
    }
}
