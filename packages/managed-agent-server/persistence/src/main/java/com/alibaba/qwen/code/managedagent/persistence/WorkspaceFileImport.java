package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionSet;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.ReadRule;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleSet;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import java.util.function.UnaryOperator;

/** Reads the files of one Workspace import from the file worker, page by page. */
final class WorkspaceFileImport {
    private static final int MAX_INSTRUCTION_CALLS = 12;
    // Enough for a full set of rules: two pages in a row hold more than one page of 56 KiB.
    private static final int MAX_RULE_CALLS = 40;
    private static final long MAX_NANOS = TimeUnit.SECONDS.toNanos(30);

    private final Map<String, Object> request = new LinkedHashMap<>(
            Map.of("protocolVersion", 1, "operation", "instructions"));
    private final UnaryOperator<Map<String, Object>> worker;
    private final ObjectMapper mapper;
    private final LongSupplier nanoClock;
    private final int maxCalls;
    private final long deadline;
    private int calls;
    private boolean last;
    private boolean truncated;

    private WorkspaceFileImport(String mode, int maxCalls, UnaryOperator<Map<String, Object>> worker,
            ObjectMapper mapper, LongSupplier nanoClock) {
        request.put(mode, true);
        this.maxCalls = maxCalls;
        this.worker = worker;
        this.mapper = mapper;
        this.nanoClock = nanoClock;
        this.deadline = nanoClock.getAsLong() + MAX_NANOS;
    }

    static InstructionSet instructions(UnaryOperator<Map<String, Object>> worker, ObjectMapper mapper,
            LongSupplier nanoClock) {
        var pages = new WorkspaceFileImport("recursive", MAX_INSTRUCTION_CALLS, worker, mapper, nanoClock);
        List<InstructionFile> collected = new ArrayList<>();
        int totalBytes = 0;
        while (!pages.last) {
            for (InstructionFile file : pages.next("files", InstructionFile[].class)) {
                totalBytes += file.text() == null ? 0 : file.text().getBytes(StandardCharsets.UTF_8).length;
                if (collected.size() >= InstructionTexts.MAX_FILES || totalBytes > InstructionTexts.MAX_TOTAL_BYTES) {
                    return new InstructionSet(collected, true);
                }
                collected.add(file);
            }
        }
        return new InstructionSet(collected, pages.truncated);
    }

    /** Null if the worker is too old to read rules: it then answers the instruction files of the root. */
    static RuleSet rules(UnaryOperator<Map<String, Object>> worker, ObjectMapper mapper, LongSupplier nanoClock) {
        var pages = new WorkspaceFileImport("rules", MAX_RULE_CALLS, worker, mapper, nanoClock);
        List<ReadRule> collected = new ArrayList<>();
        while (!pages.last) {
            ReadRule[] page = pages.next("rules", ReadRule[].class);
            if (page == null) {
                return null;
            }
            collected.addAll(List.of(page));
        }
        return WorkspaceRules.select(collected, pages.truncated);
    }

    private <T> T[] next(String key, Class<T[]> type) {
        if (!(worker.apply(request).get("files") instanceof Map<?, ?> page)
                || !Integer.valueOf(1).equals(mapper.convertValue(page.get("protocolVersion"), Integer.class))) {
            throw new IllegalArgumentException("Unexpected answer of the file worker.");
        }
        truncated |= Boolean.TRUE.equals(page.get("truncated"));
        calls++;
        Object next = page.get("next");
        if (next == null) {
            last = true;
        } else if (!(next instanceof String cursor) || cursor.isEmpty()
                || (request.get("after") instanceof String after && cursor.compareTo(after) <= 0)) {
            throw new IllegalArgumentException("Unexpected cursor of the file worker.");
        } else if (calls >= maxCalls || nanoClock.getAsLong() >= deadline) {
            truncated = true;
            last = true;
        } else {
            request.put("after", cursor);
        }
        return mapper.convertValue(page.get(key), type);
    }
}
