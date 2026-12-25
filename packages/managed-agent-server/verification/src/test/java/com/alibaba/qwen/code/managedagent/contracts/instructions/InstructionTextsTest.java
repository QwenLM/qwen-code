package com.alibaba.qwen.code.managedagent.contracts.instructions;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionSet;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class InstructionTextsTest {
    @Test
    void assemblyFairlyTruncatesOnACodePointBoundaryKeepingShortFilesWhole() {
        String big = "中".repeat(InstructionTexts.MAX_BYTES / 3);
        String assembled = InstructionTexts.assemble(List.of(new InstructionFile("QWEN.md", big),
                new InstructionFile("AGENTS.md", "tail")));
        assertThat(assembled.getBytes(StandardCharsets.UTF_8).length)
                .isLessThanOrEqualTo(InstructionTexts.MAX_BYTES);
        assertThat(assembled).startsWith("--- Context from: QWEN.md ---\n中")
                .contains("\n[Truncated: the instructions exceed the Hosted context limit.]\n"
                        + "--- End of Context from: QWEN.md ---")
                .endsWith("--- Context from: AGENTS.md ---\ntail\n--- End of Context from: AGENTS.md ---");
        assertThat(new String(assembled.getBytes(StandardCharsets.UTF_8), StandardCharsets.UTF_8)).isEqualTo(assembled);
    }

    @Test
    void validatesNormalizedInstructionPathsAndRejectsUnsafeSegments() {
        assertThat(InstructionTexts.validatePath("QWEN.md")).isEqualTo("QWEN.md");
        assertThat(InstructionTexts.validatePath("AGENTS.md")).isEqualTo("AGENTS.md");
        assertThat(InstructionTexts.validatePath("packages/payments/QWEN.md"))
                .isEqualTo("packages/payments/QWEN.md");
        assertThat(InstructionTexts.validatePath("a/b/c/AGENTS.md")).isEqualTo("a/b/c/AGENTS.md");

        for (String bad : List.of(
                "",
                ".",
                "./QWEN.md",
                "/QWEN.md",
                "a//QWEN.md",
                "../QWEN.md",
                "a/../QWEN.md",
                "a\\QWEN.md",
                "README.md",
                "packages/payments/README.md",
                ".git/QWEN.md",
                "packages/.git/QWEN.md",
                "node_modules/pkg/QWEN.md",
                ".qwen-child-workspaces/c1/QWEN.md",
                ".qwen-managed-worktrees/w1/QWEN.md")) {
            refused(() -> InstructionTexts.validatePath(bad), 400, "invalid_request");
        }
    }

    @Test
    void normalizeStrictSortsDedupesChecksLimitsAndDropsBlankEntries() {
        var normalized = InstructionTexts.normalizeStrict(List.of(
                new InstructionFile("packages/payments/QWEN.md", "  pay  "),
                new InstructionFile("AGENTS.md", "\nroot agents\n"),
                new InstructionFile("packages/web/AGENTS.md", "   "),
                new InstructionFile("QWEN.md", "root qwen")));
        assertThat(normalized).containsExactly(
                new InstructionFile("AGENTS.md", "root agents"),
                new InstructionFile("QWEN.md", "root qwen"),
                new InstructionFile("packages/payments/QWEN.md", "pay"));

        refused(() -> InstructionTexts.normalizeStrict(List.of(
                new InstructionFile("QWEN.md", "a"),
                new InstructionFile("QWEN.md", "b"))), 400, "invalid_request");
        refused(() -> InstructionTexts.normalizeStrict(List.of(
                new InstructionFile("QWEN.md", "a\0b"))), 400, "invalid_request");
        refused(() -> InstructionTexts.normalizeStrict(List.of(
                new InstructionFile("QWEN.md", "x".repeat(InstructionTexts.MAX_BYTES + 1)))),
                413, "instructions_too_large");

        List<InstructionFile> tooMany = new ArrayList<>();
        for (int i = 0; i <= InstructionTexts.MAX_FILES; i++) {
            tooMany.add(new InstructionFile("d" + i + "/QWEN.md", "ok"));
        }
        refused(() -> InstructionTexts.normalizeStrict(tooMany), 413, "instructions_too_large");

        List<InstructionFile> tooHeavy = new ArrayList<>();
        for (int i = 0; i < 9; i++) {
            tooHeavy.add(new InstructionFile("d" + i + "/QWEN.md", "x".repeat(InstructionTexts.MAX_BYTES)));
        }
        refused(() -> InstructionTexts.normalizeStrict(tooHeavy), 413, "instructions_too_large");
    }

    @Test
    void normalizeImportedSkipsRefusedFilesAndMarksBounds() {
        List<String> refused = new ArrayList<>();
        var result = InstructionTexts.normalizeImported(List.of(
                new InstructionFile("QWEN.md", "good"),
                new InstructionFile("packages/bad/QWEN.md", "has\0nul"),
                new InstructionFile("node_modules/pkg/QWEN.md", "skipped"),
                new InstructionFile("packages/good/AGENTS.md", "  agents  ")), false, refused::add);
        assertThat(result.truncated()).isFalse();
        assertThat(result.files()).containsExactly(
                new InstructionFile("QWEN.md", "good"),
                new InstructionFile("packages/good/AGENTS.md", "agents"));
        assertThat(refused).hasSize(2);
    }

    @Test
    void assemblesAncestorsInCliOrderAndMatchesRootByteForByte() {
        List<InstructionFile> catalog = List.of(
                new InstructionFile("AGENTS.md", "root agents"),
                new InstructionFile("QWEN.md", "root qwen"),
                new InstructionFile("packages/payments/QWEN.md", "pay qwen"),
                new InstructionFile("packages/payments/refunds/AGENTS.md", "refund agents"),
                new InstructionFile("packages/web/QWEN.md", "web qwen"));

        assertThat(InstructionTexts.assembleForDirectory(catalog, "."))
                .isEqualTo("--- Context from: QWEN.md ---\nroot qwen\n--- End of Context from: QWEN.md ---\n\n"
                        + "--- Context from: AGENTS.md ---\nroot agents\n--- End of Context from: AGENTS.md ---");

        assertThat(InstructionTexts.assembleForDirectory(catalog, "packages/payments/refunds"))
                .isEqualTo("--- Context from: QWEN.md ---\nroot qwen\n--- End of Context from: QWEN.md ---\n\n"
                        + "--- Context from: packages/payments/QWEN.md ---\npay qwen\n"
                        + "--- End of Context from: packages/payments/QWEN.md ---\n\n"
                        + "--- Context from: AGENTS.md ---\nroot agents\n--- End of Context from: AGENTS.md ---\n\n"
                        + "--- Context from: packages/payments/refunds/AGENTS.md ---\nrefund agents\n"
                        + "--- End of Context from: packages/payments/refunds/AGENTS.md ---");
    }

    @Test
    void fairlyTruncatesNestedLayersOnCodePointBoundariesKeepingShortFilesWhole() {
        List<InstructionFile> catalog = List.of(
                new InstructionFile("QWEN.md", "中".repeat(20 * 1024)),
                new InstructionFile("packages/payments/QWEN.md", "😀".repeat(12 * 1024)),
                new InstructionFile("packages/payments/AGENTS.md", "short rule"));

        String assembled = InstructionTexts.assembleForDirectory(catalog, "packages/payments");
        assertThat(assembled.getBytes(StandardCharsets.UTF_8).length).isLessThanOrEqualTo(InstructionTexts.MAX_BYTES);
        assertThat(assembled).contains("--- Context from: QWEN.md ---");
        assertThat(assembled).contains("--- Context from: packages/payments/QWEN.md ---");
        assertThat(assembled).contains(
                "--- Context from: packages/payments/AGENTS.md ---\nshort rule\n"
                        + "--- End of Context from: packages/payments/AGENTS.md ---");
        assertThat(new String(assembled.getBytes(StandardCharsets.UTF_8), StandardCharsets.UTF_8)).isEqualTo(assembled);
    }

    @Test
    void fairlyTruncatesMonotonicallySoShorterFilesNearCapStayWhole() {
        String shortA = "a".repeat(21_750);
        String shortB = "b".repeat(21_750);
        String longerC = "c".repeat(21_850);
        String assembled = InstructionTexts.assembleForDirectory(List.of(
                new InstructionFile("QWEN.md", shortA),
                new InstructionFile("a/QWEN.md", shortB),
                new InstructionFile("a/b/QWEN.md", longerC)), "a/b");
        assertThat(assembled.getBytes(StandardCharsets.UTF_8).length)
                .isLessThanOrEqualTo(InstructionTexts.MAX_BYTES);
        assertThat(assembled)
                .contains("--- Context from: QWEN.md ---\n" + shortA + "\n--- End of Context from: QWEN.md ---")
                .contains("--- Context from: a/QWEN.md ---\n" + shortB + "\n--- End of Context from: a/QWEN.md ---")
                .contains("--- Context from: a/b/QWEN.md ---\nc")
                .contains("\n[Truncated: the instructions exceed the Hosted context limit.]\n"
                        + "--- End of Context from: a/b/QWEN.md ---");

        // Many tiny files (< truncation notice length) never inflate at cap 0 or trigger tail fallback.
        List<InstructionFile> tinyAndHuge = new ArrayList<>();
        StringBuilder path = new StringBuilder();
        for (int i = 0; i < 20; i++) {
            if (!path.isEmpty()) {
                path.append('/');
            }
            path.append("d").append(i);
            tinyAndHuge.add(new InstructionFile(path + "/QWEN.md", "tiny-" + i));
        }
        tinyAndHuge.add(new InstructionFile("QWEN.md", "x".repeat(InstructionTexts.MAX_BYTES)));
        String mixed = InstructionTexts.assembleForDirectory(tinyAndHuge, path.toString());
        assertThat(mixed.getBytes(StandardCharsets.UTF_8).length).isLessThanOrEqualTo(InstructionTexts.MAX_BYTES);
        assertThat(mixed)
                .contains("--- Context from: " + path + "/QWEN.md ---\ntiny-19\n"
                        + "--- End of Context from: " + path + "/QWEN.md ---")
                .contains("\n[Truncated: the instructions exceed the Hosted context limit.]\n"
                        + "--- End of Context from: QWEN.md ---");
    }

    @Test
    void storageJsonRoundTripsCanonicalWireFormatAndChecksRevision() {
        assertThat(InstructionTexts.toStorageJson(1L, new InstructionSet(List.of(), false))).isNull();
        var set = new InstructionSet(List.of(
                new InstructionFile("QWEN.md", "root"),
                new InstructionFile("packages/a/QWEN.md", "mod")), true);
        String json = InstructionTexts.toStorageJson(3L, set);
        assertThat(json).isEqualTo(
                "{\"revision\":3,\"files\":[{\"name\":\"QWEN.md\",\"text\":\"root\"},"
                        + "{\"name\":\"packages/a/QWEN.md\",\"text\":\"mod\"}],\"truncated\":true}");
        assertThat(InstructionTexts.fromStorageJson(json, 3L)).isEqualTo(set);
        assertThat(InstructionTexts.fromStorageJson(json, 4L)).isNull();
        assertThat(InstructionTexts.fromStorageJson(
                "{\"files\":[{\"name\":\"QWEN.md\",\"text\":\"root\"}],\"truncated\":false}", 1L)).isNull();
        assertThatThrownBy(() -> InstructionTexts.toStorageJson(0L, set))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> InstructionTexts.fromStorageJson(
                "{\"revision\":\"bad\",\"files\":[],\"truncated\":false}", 1L))
                .isInstanceOf(IllegalStateException.class);
    }

    private static void refused(Runnable action, int status, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(ManagedAgentException.class, error -> {
            assertThat(error.getStatus()).isEqualTo(status);
            assertThat(error.getCode()).isEqualTo(code);
        });
    }
}
