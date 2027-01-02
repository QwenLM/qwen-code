package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore.Locator;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import org.apache.commons.codec.digest.DigestUtils;

import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class WorkspaceGitMutationsWire {
    private static final ObjectMapper JSON = new ObjectMapper().enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);
    private static final String HASH = "[a-f0-9]{64}";
    private static final String OID = "[a-f0-9]{40}|[a-f0-9]{64}";
    private static final String REMOTE = "[A-Za-z0-9_][A-Za-z0-9_-]{0,63}";
    private static final String URL = "https://github\\.com/(?![^/]*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?"
            + "/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}";
    private static final String SAFE = "[^\\p{Cc}\\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+";
    final String operation;
    final String family;
    final String version;
    final Locator locator;
    final String requestId;
    final String target;
    final Map<String, Object> input;
    final byte[] canonical;

    WorkspaceGitMutationsWire(Map<String, Object> request) {
        require(request != null);
        var fields = new HashMap<>(request);
        operation = text(fields.get("operation"));
        family = switch (operation) {
            case "preview", "stage", "unstage", "commit" -> "preview";
            case "refs", "createBranch", "switchBranch", "addRemote", "setRemote", "removeRemote" -> "refs";
            default -> throw WorkspaceGitProtocol.invalid();
        };
        version = "preview".equals(family) ? "previewId" : "refsVersion";
        if (fields.containsKey("sessionId")) {
            locator = new Locator(text(fields.remove("sessionId")), null, null);
        } else {
            try {
                String workspace = text(fields.remove("workspaceId"));
                String cwd = text(fields.remove("cwdRelative"));
                locator = new Locator(null, workspace, cwd);
                require(cwd.equals(locator.cwdRelative()) && cwd.matches(SAFE));
            } catch (ManagedAgentException error) {
                throw WorkspaceGitProtocol.invalid();
            }
        }
        if (read()) {
            require(fields.size() == 1);
            requestId = null;
            target = null;
        } else {
            requestId = text(fields.remove("requestId"));
            target = text(fields.remove("target"));
            require(requestId.matches("[!-~]{1,128}") && target.matches(HASH)
                    && text(fields.get("expectedHead")).matches(OID) && text(fields.get(version)).matches(HASH));
            validate(fields);
        }
        input = Map.copyOf(fields);
        try {
            canonical = JSON.writeValueAsBytes(request);
        } catch (JsonProcessingException error) {
            throw WorkspaceGitProtocol.invalid();
        }
    }

    boolean read() {
        return operation.equals(family);
    }

    private void validate(Map<String, Object> fields) {
        switch (operation) {
            case "stage", "unstage" -> {
                require(fields.size() == 4);
                fields.put("files", files(fields.get("files"), false).stream().map(Map::copyOf).toList());
            }
            case "commit" -> {
                String message = text(fields.get("message"));
                require(fields.size() == 5 && message.codePointCount(0, message.length()) <= 8192
                        && !message.matches("[\\p{Z}\\s\ufeff]*"));
                fields.put("identity", Map.copyOf(identity(fields.get("identity"))));
            }
            case "createBranch", "switchBranch" -> {
                String name = text(fields.get("name"));
                require(fields.size() == 4 && name.matches("[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}") && !"HEAD".equals(name)
                        && !name.contains("..") && !name.endsWith("."));
                for (String part : name.split("/", -1)) {
                    require(!part.isEmpty() && !part.startsWith(".") && !part.endsWith(".lock"));
                }
            }
            default -> {
                require(text(fields.get("name")).matches(REMOTE));
                require("removeRemote".equals(operation) ? fields.size() == 4
                        : fields.size() == 5 && text(fields.get("url")).matches(URL));
            }
        }
    }

    void checkVersion(Map<String, Object> data) {
        require(input.get("expectedHead").equals(data.get("head")) && input.get(version).equals(data.get(version)));
        if (input.containsKey("files")) {
            var versions = new HashMap<Object, Object>();
            for (var file : rows(data.get("files"))) {
                if (Boolean.TRUE.equals(file.get("stage".equals(operation) ? "unstaged" : "staged"))) {
                    versions.put(file.get("path"), file.get("version"));
                }
            }
            for (var file : rows(input.get("files"))) {
                require(file.get("version").equals(versions.get(file.get("path"))));
            }
        } else if ("commit".equals(operation)) {
            require(!text(data.get("stagedPatch")).isEmpty());
        }
    }

    void checkPlan(WorkspaceGitMutations.Plan plan) {
        require(plan != null && plan.before() != null && plan.intended() != null
                && text(plan.isolationId()).matches("[A-Za-z0-9_.:-]{1,256}"));
        checkActual(plan.before());
        checkActual(plan.intended());
        require(input.get("expectedHead").equals(plan.before().get("head")));
        if ("switchBranch".equals(operation)) {
            require(!plan.before().get("symbolicRef").equals(plan.intended().get("symbolicRef"))
                    && DigestUtils.sha256Hex("refs/heads/" + input.get("name")).equals(plan.intended().get("symbolicRef"))
                    && plan.before().get("refs").equals(plan.intended().get("refs"))
                    && plan.before().get("config").equals(plan.intended().get("config"))
                    && plan.before().get("files").equals(plan.intended().get("files")));
            return;
        }
        Set<String> mutable = switch (operation) {
            case "stage", "unstage" -> Set.of("index");
            case "commit" -> Set.of("head", "refs");
            case "createBranch" -> Set.of("refs");
            default -> Set.of("config");
        };
        for (String field : List.of("head", "symbolicRef", "index", "files", "refs", "config")) {
            boolean same = plan.before().get(field).equals(plan.intended().get(field));
            require(mutable.contains(field) ? !same : same);
        }
    }

    static void checkActual(Map<String, Object> actual) {
        require(actual != null && actual.size() == 6 && text(actual.get("head")).matches(OID));
        for (String field : List.of("symbolicRef", "index", "files", "refs", "config")) {
            require(text(actual.get(field)).matches(HASH));
        }
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> response(String operation, Map<String, Object> reply) {
        require(reply != null && reply.size() == 2 && operation.equals(reply.get("operation"))
                && reply.get("data") instanceof Map<?, ?>);
        var data = (Map<String, Object>) reply.get("data");
        require(Integer.valueOf(1).equals(data.get("v")) && text(data.get("head")).matches(OID));
        switch (operation) {
            case "preview" -> {
                require(text(data.get("previewId")).matches(HASH));
                text(data.get("stagedPatch"));
                files(data.get("files"), true);
                if (data.containsKey("identity")) {
                    identity(data.get("identity"));
                }
                require(data.size() == (data.containsKey("identity") ? 6 : 5));
            }
            case "refs" -> {
                require(data.size() == 5 && text(data.get("refsVersion")).matches(HASH));
                var branches = rows(data.get("branches"));
                require(branches.size() <= 1000);
                for (var branch : branches) {
                    require(Set.of("name", "oid", "current", "occupied", "upstream", "ahead", "behind").containsAll(branch.keySet())
                            && refLabel(branch.get("name")) && text(branch.get("oid")).matches(OID)
                            && branch.get("current") instanceof Boolean && branch.get("occupied") instanceof Boolean
                            && (!branch.containsKey("upstream") || refLabel(branch.get("upstream"))));
                    for (String key : List.of("ahead", "behind")) {
                        if (branch.containsKey(key)) {
                            Object count = branch.get(key);
                            require(count instanceof Integer i && i >= 0 || count instanceof Long n && n >= 0 && n <= 9007199254740991L);
                        }
                    }
                }
                for (var remote : rows(data.get("remotes"))) {
                    String name = text(remote.get("name"));
                    require(name.matches("[A-Za-z0-9_][A-Za-z0-9_.-]{0,253}") && !name.contains("..") && (remote.size() == 1
                            || remote.size() == 2 && text(remote.get("url")).matches(URL)));
                }
            }
            default -> require(data.size() == 2);
        }
        return data;
    }

    private static boolean refLabel(Object value) {
        String label = text(value);
        return label.matches(SAFE) && !label.matches("[\\p{Z}\\s\ufeff]*");
    }

    private static Map<?, ?> identity(Object value) {
        require(value instanceof Map<?, ?>);
        var identity = (Map<?, ?>) value;
        String name = text(identity.get("name"));
        String email = text(identity.get("email"));
        require(identity.size() == 2 && name.codePointCount(0, name.length()) <= 128 && name.matches(SAFE)
                && !name.contains("<") && !name.contains(">")
                && !name.matches("(?s)[.\\p{Z}\ufeff\"',:;\\\\].*|.*[.\\p{Z}\ufeff\"',:;\\\\]")
                && email.length() <= 254
                && email.matches("(?i)[a-z0-9_+%-]+(?:\\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\\.[a-z0-9-]+)*"));
        return identity;
    }

    private static List<Map<?, ?>> files(Object value, boolean preview) {
        var files = rows(value);
        require(files.size() <= 256 && (preview || !files.isEmpty()));
        var seen = new HashSet<String>();
        for (var file : files) {
            String path = text(file.get("path"));
            require(WorkspaceGitProtocol.indexPath(path) && seen.add(path)
                    && text(file.get("version")).matches(HASH) && (preview ? file.size() == 4
                    && file.get("staged") instanceof Boolean && file.get("unstaged") instanceof Boolean : file.size() == 2));
        }
        return files;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<?, ?>> rows(Object value) {
        require(value instanceof List<?> list && list.stream().allMatch(Map.class::isInstance));
        return (List<Map<?, ?>>) value;
    }

    private static String text(Object value) {
        require(value instanceof String text && text.indexOf(0) < 0
                && text.codePoints().noneMatch(c -> Character.getType(c) == Character.SURROGATE));
        return (String) value;
    }

    private static void require(boolean ok) {
        if (!ok) {
            throw WorkspaceGitProtocol.invalid();
        }
    }

    static ManagedAgentException conflict() {
        return new ManagedAgentException(409, "workspace_git_conflict", "Git operation cannot be completed.");
    }

    static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "workspace_git_unavailable", "Git operation unavailable.");
    }
}
