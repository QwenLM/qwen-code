package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;

import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

final class WorkspaceGitHttp {
    private static final String HASH = "[a-f0-9]{64}";
    private static final String OID = "[a-f0-9]{40}|" + HASH;
    private static final String JOB = "[a-f0-9]{32}";
    private static final String REMOTE = "[A-Za-z0-9_][A-Za-z0-9_-]{0,63}";
    private static final String REF_REMOTE = "[A-Za-z0-9_][A-Za-z0-9_.-]{0,253}";
    private static final String EDGE = "\"'.,:;<>\\";
    private static final String GITHUB = "https://github\\.com/(?![^/]*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/";
    private static final String URL = GITHUB + "[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}";
    private static final String BRANCH = "^(?!HEAD$)(?!.*\\.\\.)[A-Za-z0-9_](?!.*(?:/\\.|//|\\.lock(?:/|$)))(?!.*[/.]$)[A-Za-z0-9_./-]{0,199}$(?![\\s\\S])";
    private static final String CLONE_URL = "^" + GITHUB + "(?!(?:\\.|\\.\\.|\\.[gG][iI][tT])(?:\\.git)?$)[A-Za-z0-9._-]{1,100}(?:\\.git)?$(?![\\s\\S])";
    private static final String CLONE_NAME = "^(?!(?:\\.|\\.\\.|\\.[gG][iI][tT])$)(?![\"'.,:;<>\\s\\uFEFF\\p{Z}])(?![\\s\\S]*[\"'.,:;<>\\s\\uFEFF\\p{Z}](?![\\s\\S]))[^/\\\\\\p{Cc}\\p{Cs}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]+$(?![\\s\\S])";
    private static final Pattern UNSAFE = Pattern.compile("[\\p{Cc}\\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]");

    private WorkspaceGitHttp() {
    }

    static void validate(String route, String op, Map<String, Object> request) {
        var keys = new HashSet<>(Set.of("operation"));
        if (!route.equals("clone")) {
            if (request.containsKey("sessionId")) {
                keys.add("sessionId");
                new WorkspaceFileStore.Locator(text(request, "sessionId"), null, null);
            } else {
                keys.addAll(Set.of("workspaceId", "cwdRelative"));
                String cwd = text(request, "cwdRelative");
                try {
                    require(cwd.equals(new WorkspaceFileStore.Locator(null, text(request, "workspaceId"), cwd).cwdRelative()));
                } catch (ManagedAgentException failure) {
                    throw invalid();
                }
            }
        }
        if (!route.equals("inspect") && !op.equals("cloneStatus")) {
            keys.add("requestId");
            require(text(request, "requestId").matches("[!-~]{1,128}"));
        }
        if (route.equals("mutate")) {
            keys.addAll(Set.of("target", "expectedHead"));
            require(text(request, "target").matches(HASH) && text(request, "expectedHead").matches(OID));
        }
        switch (op) {
            case "preview", "refs" -> require(route.equals("inspect"));
            case "stage", "unstage", "commit" -> {
                require(route.equals("mutate") && text(request, "previewId").matches(HASH));
                keys.add("previewId");
                if (op.equals("commit")) {
                    keys.addAll(Set.of("identity", "message"));
                    identity(request.get("identity"));
                    String message = text(request, "message");
                    require(message.codePointCount(0, message.length()) <= 8192 && !message.matches("[\\s\\p{Z}\ufeff]*"));
                } else {
                    keys.add("files");
                    files(request.get("files"), false);
                }
            }
            case "createBranch", "switchBranch", "removeRemote", "addRemote", "setRemote" -> {
                require(route.equals("mutate") && text(request, "refsVersion").matches(HASH));
                keys.addAll(Set.of("name", "refsVersion"));
                String name = text(request, "name");
                if (op.endsWith("Branch")) {
                    require(name.matches(BRANCH));
                } else {
                    require(name.matches(REMOTE));
                    if (!op.equals("removeRemote")) {
                        keys.add("url");
                        require(text(request, "url").matches(URL));
                    }
                }
            }
            case "cloneStart" -> {
                keys.addAll(Set.of("name", "url"));
                String name = text(request, "name");
                require(route.equals("clone") && name.matches(CLONE_NAME) && name.codePointCount(0, name.length()) <= 128
                        && text(request, "url").matches(CLONE_URL));
            }
            case "cloneStatus", "cloneCancel", "cloneRetry" -> {
                keys.add("jobId");
                require(route.equals("clone") && text(request, "jobId").matches(JOB));
            }
            default -> throw invalid();
        }
        require(keys.equals(request.keySet()));
    }

    static Map<String, Object> result(String op, String jobId, Map<String, Object> result) {
        try {
            require(result != null && result.size() == 2 && op.equals(result.get("operation")));
            var data = object(result.get("data"));
            require(Integer.valueOf(1).equals(data.get("v")));
            if (op.startsWith("clone")) {
                String state = text(data, "state");
                require(text(data, "jobId").matches(JOB) && Set.of("queued", "running", "cancelling", "cancelled",
                        "failed", "succeeded", "blocked").contains(state));
                if (jobId != null && !op.equals("cloneRetry")) {
                    require(jobId.equals(data.get("jobId")));
                }
                int size = 3;
                if (data.containsKey("percent")) {
                    require(count(data.get("percent")) <= 100);
                    size++;
                }
                if (state.equals("succeeded")) {
                    require(text(data, "workspaceId").matches("[A-Za-z0-9._:-]{1,128}"));
                    size++;
                }
                require(data.size() == size);
            } else {
                require(text(data, "head").matches(OID));
                switch (op) {
                    case "preview" -> {
                        require(text(data, "target").matches(HASH) && text(data, "previewId").matches(HASH));
                        files(data.get("files"), true);
                        text(data, "stagedPatch");
                        if (data.containsKey("identity")) {
                            identity(data.get("identity"));
                        }
                        require(data.size() == (data.containsKey("identity") ? 7 : 6));
                    }
                    case "refs" -> refs(data);
                    default -> require(data.size() == 2);
                }
            }
            return result;
        } catch (RuntimeException error) {
            throw new ManagedAgentException(503, "workspace_git_unavailable", "Workspace Git result is unavailable.");
        }
    }

    private static void refs(Map<?, ?> data) {
        require(data.size() == 6 && text(data, "target").matches(HASH) && text(data, "refsVersion").matches(HASH));
        require(data.get("branches") instanceof List<?> branches && branches.size() <= 1000);
        for (Object item : (List<?>) data.get("branches")) {
            var row = object(item);
            String branch = text(row, "name");
            require(nonBlankWs(branch) && !UNSAFE.matcher(branch).find() && text(row, "oid").matches(OID)
                    && row.get("current") instanceof Boolean && row.get("occupied") instanceof Boolean);
            int size = 4;
            if (row.containsKey("upstream")) {
                String upstream = text(row, "upstream");
                require(nonBlankWs(upstream) && !UNSAFE.matcher(upstream).find());
                size++;
            }
            for (String key : List.of("ahead", "behind")) {
                if (row.containsKey(key)) {
                    count(row.get(key));
                    size++;
                }
            }
            require(row.size() == size);
        }
        require(data.get("remotes") instanceof List<?>);
        for (Object item : (List<?>) data.get("remotes")) {
            var row = object(item);
            String remote = text(row, "name");
            require(remote.matches(REF_REMOTE) && !remote.contains("..")
                    && (row.size() == 1 || row.size() == 2 && text(row, "url").matches(URL)));
        }
    }

    private static long count(Object value) {
        require(value instanceof Integer || value instanceof Long);
        long number = ((Number) value).longValue();
        require(number >= 0 && number <= 9007199254740991L);
        return number;
    }

    private static void identity(Object value) {
        var row = object(value);
        String name = text(row, "name");
        String email = text(row, "email");
        require(row.size() == 2 && !name.isEmpty() && name.codePointCount(0, name.length()) <= 128 && !UNSAFE.matcher(name).find()
                && !name.contains("<") && !name.contains(">")
                && !edge(name.codePointAt(0)) && !edge(name.codePointBefore(name.length()))
                && email.length() <= 254 && email.matches("(?i)[a-z0-9_+%-]+(?:\\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\\.[a-z0-9-]+)*"));
    }

    private static boolean nonBlankWs(String value) {
        return value.codePoints().anyMatch(c -> !Character.isWhitespace(c)
                && Character.getType(c) != Character.SPACE_SEPARATOR && c != 0xFEFF);
    }

    private static boolean edge(int c) {
        return EDGE.indexOf(c) >= 0 || c == '\ufeff' || Character.isWhitespace(c)
                || Character.getType(c) == Character.SPACE_SEPARATOR;
    }

    private static void files(Object value, boolean preview) {
        require(value instanceof List<?> list && list.size() <= 256 && (preview || !list.isEmpty()));
        var paths = new HashSet<String>();
        for (Object item : (List<?>) value) {
            var row = object(item);
            String path = text(row, "path");
            require(row.size() == (preview ? 4 : 2) && text(row, "version").matches(HASH) && paths.add(path)
                    && path.codePointCount(0, path.length()) <= 1024 && !path.contains("\\") && !path.contains("\uFFFD")
                    && !path.matches("(?s)[A-Za-z]:.*") && !UNSAFE.matcher(path).find());
            for (String part : path.toLowerCase(Locale.ROOT).split("/", -1)) {
                require(!Set.of("", ".", "..", ".git", ".qwen-child-workspaces").contains(part) && !part.startsWith(".qwen-managed-"));
            }
            if (preview) {
                require(row.get("staged") instanceof Boolean && row.get("unstaged") instanceof Boolean);
            }
        }
    }

    private static Map<?, ?> object(Object value) {
        if (value instanceof Map<?, ?> map) {
            return map;
        }
        throw invalid();
    }

    private static String text(Map<?, ?> map, String key) {
        if (map.get(key) instanceof String value && value.indexOf(0) < 0
                && value.codePoints().noneMatch(c -> Character.getType(c) == Character.SURROGATE)) {
            return value;
        }
        throw invalid();
    }

    private static void require(boolean condition) {
        if (!condition) {
            throw invalid();
        }
    }

    static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid Workspace Git request.");
    }
}
