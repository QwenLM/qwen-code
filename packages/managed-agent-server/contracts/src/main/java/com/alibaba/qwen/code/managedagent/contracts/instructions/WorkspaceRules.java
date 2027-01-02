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
 * record and the Session resource. Only the Harness parses the frontmatter of a rule.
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
        return files.stream().sorted(Comparator.comparing(RuleFile::name)).toList();
    }

    public static String encode(List<RuleFile> files) {
        List<Map<String, String>> wire = new ArrayList<>(files.size());
        for (RuleFile file : files) {
            Map<String, String> entry = new LinkedHashMap<>();
            entry.put("name", file.name());
            entry.put("text", file.text());
            wire.add(entry);
        }
        final String encoded;
        try {
            encoded = JSON.writeValueAsString(Map.of("files", wire));
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Could not encode the Workspace rules.", error);
        }
        if (bytes(encoded) > MAX_ENCODED_BYTES) {
            throw tooLarge();
        }
        return encoded;
    }

    public static List<RuleFile> decode(String encoded) {
        try {
            List<RuleFile> files = new ArrayList<>();
            for (JsonNode file : JSON.readTree(encoded).get("files")) {
                files.add(new RuleFile(file.get("name").textValue(), file.get("text").textValue()));
            }
            return List.copyOf(files);
        } catch (JsonProcessingException | NullPointerException error) {
            throw new IllegalStateException("Malformed Workspace rules.", error);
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
