package com.alibaba.qwen.code.managedagent.contracts.instructions;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Validation and encoding of the {@code .qwen/rules} files of a Workspace. The encoded form is both the stored
 * record and, for the files alone, the Session resource. Only the Harness parses the frontmatter of a rule.
 */
public final class WorkspaceRules {
    public static final String KIND = "managed-workspace-rules";
    public static final int MAX_FILES = 128;
    public static final int MAX_FILE_BYTES = 64 * 1024;
    public static final int MAX_TOTAL_BYTES = 512 * 1024;
    public static final int MAX_NAME_BYTES = 255;
    public static final int MAX_ENCODED_BYTES = 1024 * 1024;
    private static final String DIRECTORY = ".qwen/rules/";
    private static final ObjectMapper JSON = new ObjectMapper();

    private WorkspaceRules() {
    }

    /** One rule file, named by its normalized path relative to the Workspace root. */
    public record RuleFile(String name, String text) {
    }

    /** A rule file that an import left out. */
    public record SkippedRule(String name, String reason) {
    }

    /** One answer of the file worker for a rule file: its text, or the reason why the worker left it out. */
    public record ReadRule(String name, String text, String skipped) {
    }

    /** The files of a Workspace; {@code truncated} if an import stopped before it saw every file. */
    public record RuleSet(List<RuleFile> files, List<SkippedRule> skipped, boolean truncated) {
        public RuleSet {
            files = List.copyOf(files);
            skipped = List.copyOf(skipped);
        }
    }

    /** Validates the whole set, refusing it on the first invalid file, and returns it sorted by name. */
    public static List<RuleFile> normalize(List<RuleFile> files) {
        if (files == null) {
            throw invalid();
        }
        if (files.size() > MAX_FILES) {
            throw tooLarge();
        }
        Set<String> names = new HashSet<>();
        int total = 0;
        for (RuleFile file : files) {
            if (file == null || !validName(file.name()) || !names.add(file.name())
                    || file.text() == null || file.text().indexOf('\0') >= 0 || !wellFormed(file.text())) {
                throw invalid();
            }
            int length = bytes(file.text());
            total += length;
            if (bytes(file.name()) > MAX_NAME_BYTES || length > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) {
                throw tooLarge();
            }
        }
        List<RuleFile> sorted = files.stream().sorted(Comparator.comparing(RuleFile::name)).toList();
        if (bytes(encode(sorted)) > MAX_ENCODED_BYTES) {
            throw tooLarge();
        }
        return sorted;
    }

    /**
     * What an import stores: in name order, every file within the limits. Once a limit of the whole set is reached,
     * the remaining files are left out too, so that the result does not depend on their sizes.
     */
    public static RuleSet select(List<ReadRule> read, boolean truncated) {
        List<RuleFile> files = new ArrayList<>();
        List<SkippedRule> skipped = new ArrayList<>();
        Set<String> names = new HashSet<>();
        int total = 0;
        int encoded = bytes(encode(files));
        boolean full = false;
        for (ReadRule rule : read.stream().filter(each -> validName(each.name()))
                .sorted(Comparator.comparing(ReadRule::name)).toList()) {
            if (!names.add(rule.name())) {
                continue;
            }
            String reason = refusal(rule);
            if (reason == null) {
                RuleFile file = new RuleFile(rule.name(), rule.text());
                total += bytes(rule.text());
                encoded += bytes(json(wire(file))) + 1;
                full |= files.size() == MAX_FILES || total > MAX_TOTAL_BYTES || encoded > MAX_ENCODED_BYTES;
                if (full) {
                    reason = "limit_reached";
                } else {
                    files.add(file);
                }
            }
            if (reason != null) {
                skipped.add(new SkippedRule(rule.name(), reason));
            }
        }
        return new RuleSet(files, skipped, truncated);
    }

    private static String refusal(ReadRule rule) {
        if (bytes(rule.name()) > MAX_NAME_BYTES) {
            return "name_too_long";
        }
        if (rule.skipped() != null) {
            return rule.skipped();
        }
        if (rule.text() == null || rule.text().indexOf('\0') >= 0 || !wellFormed(rule.text())) {
            return "invalid_text";
        }
        return bytes(rule.text()) > MAX_FILE_BYTES ? "file_too_large" : null;
    }

    public static String encode(List<RuleFile> files) {
        return encode(new RuleSet(files, List.of(), false));
    }

    public static String encode(RuleSet rules) {
        Map<String, Object> wire = new LinkedHashMap<>();
        wire.put("files", rules.files().stream().map(WorkspaceRules::wire).toList());
        if (!rules.skipped().isEmpty()) {
            wire.put("skipped", rules.skipped().stream().map(each -> pair("name", each.name(), "reason", each.reason()))
                    .toList());
        }
        if (rules.truncated()) {
            wire.put("truncated", true);
        }
        return json(wire);
    }

    public static RuleSet decode(String encoded) {
        try {
            JsonNode stored = JSON.readTree(encoded);
            List<RuleFile> files = new ArrayList<>();
            for (JsonNode file : stored.get("files")) {
                files.add(new RuleFile(file.get("name").textValue(), file.get("text").textValue()));
            }
            List<SkippedRule> skipped = new ArrayList<>();
            for (JsonNode file : stored.path("skipped")) {
                skipped.add(new SkippedRule(file.get("name").textValue(), file.get("reason").textValue()));
            }
            return new RuleSet(files, skipped, stored.path("truncated").asBoolean());
        } catch (JsonProcessingException | NullPointerException error) {
            throw new IllegalStateException("Malformed Workspace rules.", error);
        }
    }

    private static Map<String, String> wire(RuleFile file) {
        return pair("name", file.name(), "text", file.text());
    }

    private static Map<String, String> pair(String firstKey, String first, String secondKey, String second) {
        Map<String, String> entry = new LinkedHashMap<>();
        entry.put(firstKey, first);
        entry.put(secondKey, second);
        return entry;
    }

    private static String json(Object value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Could not encode the Workspace rules.", error);
        }
    }

    private static boolean validName(String name) {
        try {
            return name != null && name.startsWith(DIRECTORY) && name.endsWith(".md")
                    && name.equals(WorkspaceRelativePath.normalize(name));
        } catch (WorkspaceException error) {
            return false;
        }
    }

    private static boolean wellFormed(String text) {
        return StandardCharsets.UTF_8.newEncoder().canEncode(text);
    }

    private static int bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8).length;
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid Workspace rules.");
    }

    private static ManagedAgentException tooLarge() {
        return new ManagedAgentException(413, "rules_too_large", "The Workspace rules exceed the size limit.");
    }
}
