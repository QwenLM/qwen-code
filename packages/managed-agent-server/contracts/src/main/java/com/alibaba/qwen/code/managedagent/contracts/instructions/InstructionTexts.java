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
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

/** Validation, storage projection, and assembly of the instruction text the Managed store pins into Sessions. */
public final class InstructionTexts {
    public static final int MAX_BYTES = 64 * 1024;
    public static final int MAX_FILES = 64;
    public static final int MAX_TOTAL_BYTES = 512 * 1024;
    public static final List<String> FILE_NAMES = List.of("QWEN.md", "AGENTS.md");
    public static final String WORKSPACE_KIND = "managed-workspace-instructions";
    public static final String USER_KIND = "managed-user-instructions";
    public static final String HOST_KIND = "managed-host-instructions";
    private static final String TRUNCATED = "\n[Truncated: the instructions exceed the Hosted context limit.]";
    private static final Set<String> SKIPPED_SEGMENTS = Set.of(".git", "node_modules", ".qwen-child-workspaces");
    private static final ObjectMapper JSON = new ObjectMapper();

    private InstructionTexts() {
    }

    /** One repository instruction file, named by its normalized path relative to the Workspace root. */
    public record InstructionFile(String name, String text) {
    }

    /** Imported Workspace instruction files and whether collection stopped at a bound. */
    public record InstructionSet(List<InstructionFile> files, boolean truncated) {
        public InstructionSet {
            files = files == null ? List.of() : List.copyOf(files);
        }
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

    /** Validates that {@code path} is a normalized relative path ending in {@code QWEN.md} or {@code AGENTS.md}. */
    public static String validatePath(String path) {
        if (path == null) {
            throw invalid();
        }
        final String normalized;
        try {
            normalized = WorkspaceRelativePath.normalize(path);
        } catch (WorkspaceException error) {
            throw invalid();
        }
        if (!normalized.equals(path) || WorkspaceRelativePath.ROOT.equals(normalized)) {
            throw invalid();
        }
        String[] segments = normalized.split("/", -1);
        if (!FILE_NAMES.contains(segments[segments.length - 1])) {
            throw invalid();
        }
        for (int i = 0; i < segments.length - 1; i++) {
            String segment = segments[i];
            if (SKIPPED_SEGMENTS.contains(segment) || segment.startsWith(".qwen-managed-")) {
                throw invalid();
            }
        }
        return normalized;
    }

    /**
     * Validates operator-supplied files strictly (rejecting invalid paths, duplicates, NULs,
     * or count/size overflows), strips blank entries, and returns them sorted by path.
     */
    public static List<InstructionFile> normalizeStrict(List<InstructionFile> files) {
        if (files == null) {
            throw invalid();
        }
        if (files.size() > MAX_FILES) {
            throw tooLarge();
        }
        Set<String> seen = new HashSet<>();
        List<InstructionFile> cleaned = new ArrayList<>(files.size());
        int totalBytes = 0;
        for (InstructionFile file : files) {
            if (file == null || file.name() == null || file.text() == null || file.text().indexOf('\0') >= 0) {
                throw invalid();
            }
            String path = validatePath(file.name());
            if (!seen.add(path)) {
                throw invalid();
            }
            int length = bytes(file.text());
            if (length > MAX_BYTES) {
                throw tooLarge();
            }
            totalBytes += length;
            if (totalBytes > MAX_TOTAL_BYTES) {
                throw tooLarge();
            }
            String stripped = file.text().strip();
            if (!stripped.isEmpty()) {
                cleaned.add(new InstructionFile(path, stripped));
            }
        }
        cleaned.sort(Comparator.comparing(InstructionFile::name));
        return List.copyOf(cleaned);
    }

    /**
     * Normalizes files collected from a Workspace filesystem, skipping individual files
     * whose path or content the store refuses and marking truncation at the count or total-byte bound.
     */
    public static InstructionSet normalizeImported(List<InstructionFile> files, boolean truncated,
            Consumer<String> onRefused) {
        if (files == null) {
            return new InstructionSet(List.of(), truncated);
        }
        Set<String> seen = new HashSet<>();
        List<InstructionFile> cleaned = new ArrayList<>();
        int totalBytes = 0;
        boolean capped = truncated;
        for (InstructionFile file : files) {
            if (file == null || file.name() == null || file.text() == null) {
                notify(onRefused, "missing_fields");
                continue;
            }
            final String path;
            try {
                path = validatePath(file.name());
            } catch (ManagedAgentException refused) {
                notify(onRefused, "invalid_path:" + file.name());
                continue;
            }
            if (!seen.add(path)) {
                notify(onRefused, "duplicate_path:" + path);
                continue;
            }
            if (file.text().indexOf('\0') >= 0) {
                notify(onRefused, "nul_character:" + path);
                continue;
            }
            int length = bytes(file.text());
            if (length > MAX_BYTES) {
                notify(onRefused, "file_too_large:" + path);
                continue;
            }
            if (cleaned.size() >= MAX_FILES || totalBytes + length > MAX_TOTAL_BYTES) {
                capped = true;
                break;
            }
            totalBytes += length;
            String stripped = file.text().strip();
            if (!stripped.isEmpty()) {
                cleaned.add(new InstructionFile(path, stripped));
            }
        }
        cleaned.sort(Comparator.comparing(InstructionFile::name));
        return new InstructionSet(cleaned, capped);
    }

    /** Validates and assembles root-level files in the Hosted section shape within {@link #MAX_BYTES}. */
    public static String assemble(List<InstructionFile> files) {
        return assembleForDirectory(normalizeStrict(files), WorkspaceRelativePath.ROOT);
    }

    /**
     * Selects files on the path from the Workspace root down to {@code logicalDirectory}
     * in CLI order (all {@code QWEN.md} root-to-leaf, then all {@code AGENTS.md} root-to-leaf),
     * formatting each section and applying fair truncation if the combined text exceeds {@link #MAX_BYTES}.
     */
    public static String assembleForDirectory(List<InstructionFile> files, String logicalDirectory) {
        if (files == null || files.isEmpty()) {
            return "";
        }
        String directory = logicalDirectory == null || logicalDirectory.isBlank()
                ? WorkspaceRelativePath.ROOT : WorkspaceRelativePath.normalize(logicalDirectory);
        Map<String, String> byPath = new HashMap<>(files.size() * 2);
        for (InstructionFile file : files) {
            if (file != null && file.name() != null && file.text() != null) {
                byPath.putIfAbsent(file.name(), file.text());
            }
        }
        List<String> ancestors = ancestorDirectories(directory);
        List<InstructionFile> selected = new ArrayList<>();
        for (String fileName : FILE_NAMES) {
            for (String ancestor : ancestors) {
                String path = WorkspaceRelativePath.ROOT.equals(ancestor) ? fileName : ancestor + "/" + fileName;
                String text = byPath.get(path);
                if (text != null) {
                    String stripped = text.strip();
                    if (!stripped.isEmpty()) {
                        selected.add(new InstructionFile(path, stripped));
                    }
                }
            }
        }
        if (selected.isEmpty()) {
            return "";
        }
        String rendered = renderSections(selected);
        if (bytes(rendered) <= MAX_BYTES) {
            return rendered;
        }
        return fairTruncate(selected, rendered);
    }

    /**
     * Projects an imported file set bound to {@code revision} into canonical JSON
     * for {@code ma_workspace.instructions_files}.
     */
    public static String toStorageJson(long revision, InstructionSet set) {
        if (revision < 1) {
            throw new IllegalArgumentException("Instruction revision must be positive.");
        }
        if (set == null || (set.files().isEmpty() && !set.truncated())) {
            return null;
        }
        List<Map<String, Object>> wireFiles = new ArrayList<>(set.files().size());
        for (InstructionFile file : set.files()) {
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("name", file.name());
            item.put("text", file.text());
            wireFiles.add(item);
        }
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("revision", revision);
        payload.put("files", wireFiles);
        payload.put("truncated", set.truncated());
        try {
            return JSON.writeValueAsString(payload);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Could not encode Workspace instruction files.", error);
        }
    }

    /**
     * Decodes {@code ma_workspace.instructions_files} only when it matches {@code expectedRevision}.
     * Returns {@code null} when absent or written for an older revision (for example after a rolling-upgrade
     * or rollback write from a build that does not update {@code instructions_files}).
     */
    public static InstructionSet fromStorageJson(String raw, long expectedRevision) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            JsonNode root = JSON.readTree(raw);
            if (!root.isObject() || !root.has("files") || !root.get("files").isArray()) {
                throw new IllegalStateException("Malformed Workspace instruction files payload.");
            }
            JsonNode revisionNode = root.get("revision");
            if (revisionNode == null) {
                return null;
            }
            if (!revisionNode.isIntegralNumber() || !revisionNode.canConvertToLong()) {
                throw new IllegalStateException("Malformed Workspace instruction files revision.");
            }
            if (revisionNode.longValue() != expectedRevision) {
                return null;
            }
            List<InstructionFile> files = new ArrayList<>();
            for (JsonNode entry : root.get("files")) {
                if (!entry.isObject() || !entry.path("name").isTextual() || !entry.path("text").isTextual()) {
                    throw new IllegalStateException("Malformed Workspace instruction file entry.");
                }
                files.add(new InstructionFile(entry.get("name").asText(), entry.get("text").asText()));
            }
            boolean truncated = root.path("truncated").asBoolean(false);
            return new InstructionSet(files, truncated);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Malformed Workspace instruction files JSON.", error);
        }
    }

    private static List<String> ancestorDirectories(String normalizedDirectory) {
        List<String> ancestors = new ArrayList<>();
        ancestors.add(WorkspaceRelativePath.ROOT);
        if (WorkspaceRelativePath.ROOT.equals(normalizedDirectory)) {
            return ancestors;
        }
        String[] segments = normalizedDirectory.split("/");
        StringBuilder current = new StringBuilder();
        for (String segment : segments) {
            if (!current.isEmpty()) {
                current.append('/');
            }
            current.append(segment);
            ancestors.add(current.toString());
        }
        return ancestors;
    }

    private static String renderSections(List<InstructionFile> files) {
        StringBuilder out = new StringBuilder();
        for (InstructionFile file : files) {
            if (!out.isEmpty()) {
                out.append("\n\n");
            }
            out.append("--- Context from: ").append(file.name()).append(" ---\n")
                    .append(file.text())
                    .append("\n--- End of Context from: ").append(file.name()).append(" ---");
        }
        return out.toString();
    }

    private static String fairTruncate(List<InstructionFile> selected, String rendered) {
        int[][] bodies = new int[selected.size()][];
        int maxCodePoints = 0;
        for (int i = 0; i < selected.size(); i++) {
            String text = selected.get(i).text();
            String body = text.endsWith(TRUNCATED)
                    ? text.substring(0, text.length() - TRUNCATED.length()) : text;
            bodies[i] = body.codePoints().toArray();
            if (bodies[i].length > maxCodePoints) {
                maxCodePoints = bodies[i].length;
            }
        }
        if (bytes(renderCapped(selected, bodies, 0)) > MAX_BYTES) {
            return truncate(rendered);
        }
        int low = 0;
        int high = maxCodePoints;
        while (low < high) {
            int mid = (low + high + 1) >>> 1;
            if (bytes(renderCapped(selected, bodies, mid)) <= MAX_BYTES) {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        return renderCapped(selected, bodies, low);
    }

    private static String renderCapped(List<InstructionFile> selected, int[][] bodies, int cap) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < selected.size(); i++) {
            InstructionFile file = selected.get(i);
            String body = file.text();
            if (bodies[i].length > cap) {
                // Only apply truncation when it actually shortens the file so total bytes stay monotonic in cap.
                String candidate = new String(bodies[i], 0, cap) + TRUNCATED;
                if (bytes(candidate) < bytes(body)) {
                    body = candidate;
                }
            }
            if (!out.isEmpty()) {
                out.append("\n\n");
            }
            out.append("--- Context from: ").append(file.name()).append(" ---\n")
                    .append(body)
                    .append("\n--- End of Context from: ").append(file.name()).append(" ---");
        }
        return out.toString();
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

    private static void notify(Consumer<String> onRefused, String reason) {
        if (onRefused != null) {
            onRefused.accept(reason);
        }
    }

    private static int bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8).length;
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid instructions.");
    }

    private static ManagedAgentException tooLarge() {
        return new ManagedAgentException(413, "instructions_too_large", "Instructions exceed the size limit.");
    }
}
