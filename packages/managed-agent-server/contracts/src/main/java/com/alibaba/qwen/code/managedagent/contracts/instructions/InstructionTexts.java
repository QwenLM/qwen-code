package com.alibaba.qwen.code.managedagent.contracts.instructions;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;

import java.nio.charset.StandardCharsets;
import java.util.List;

/** Validation and assembly of the instruction text the Managed store pins into Sessions. */
public final class InstructionTexts {
    public static final int MAX_BYTES = 64 * 1024;
    public static final List<String> FILE_NAMES = List.of("QWEN.md", "AGENTS.md");
    public static final String WORKSPACE_KIND = "managed-workspace-instructions";
    public static final String USER_KIND = "managed-user-instructions";
    private static final String TRUNCATED = "\n[Truncated: the instructions exceed the Hosted context limit.]";

    private InstructionTexts() {
    }

    /** One repository instruction file, named as {@link #FILE_NAMES} lists it. */
    public record InstructionFile(String name, String text) {
    }

    /** Text a caller sets directly: injected as-is, so it must fit whole. */
    public static String requireText(String text) {
        if (text == null || text.indexOf('\0') >= 0) {
            throw invalid();
        }
        if (bytes(text) > MAX_BYTES) {
            throw tooLarge();
        }
        return text;
    }

    /**
     * Joins the files in the section shape the Hosted Harness always used,
     * skipping blank ones, and truncates the result to {@link #MAX_BYTES}.
     */
    public static String assemble(List<InstructionFile> files) {
        if (files == null) {
            throw invalid();
        }
        StringBuilder out = new StringBuilder();
        int next = 0;
        for (InstructionFile file : files) {
            int index = file == null || file.name() == null ? -1 : FILE_NAMES.indexOf(file.name());
            if (index < next || file.text() == null || file.text().indexOf('\0') >= 0) {
                throw invalid();
            }
            if (bytes(file.text()) > MAX_BYTES) {
                throw tooLarge();
            }
            next = index + 1;
            String text = file.text().strip();
            if (text.isEmpty()) {
                continue;
            }
            if (!out.isEmpty()) {
                out.append("\n\n");
            }
            out.append("--- Context from: ").append(file.name()).append(" ---\n").append(text)
                    .append("\n--- End of Context from: ").append(file.name()).append(" ---");
        }
        return truncate(out.toString());
    }

    private static String truncate(String text) {
        if (bytes(text) <= MAX_BYTES) {
            return text;
        }
        int budget = MAX_BYTES - bytes(TRUNCATED);
        int used = 0;
        int end = 0;
        while (end < text.length()) {
            int codePoint = text.codePointAt(end);
            int size = codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
            if (used + size > budget) {
                break;
            }
            used += size;
            end += Character.charCount(codePoint);
        }
        return text.substring(0, end) + TRUNCATED;
    }

    private static int bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8).length;
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid instructions.");
    }

    private static ManagedAgentException tooLarge() {
        return new ManagedAgentException(413, "instructions_too_large", "Instructions exceed 64 KiB.");
    }
}
