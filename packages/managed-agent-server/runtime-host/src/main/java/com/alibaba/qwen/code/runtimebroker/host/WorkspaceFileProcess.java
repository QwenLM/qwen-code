package com.alibaba.qwen.code.runtimebroker.host;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectReader;
import com.fasterxml.jackson.databind.json.JsonMapper;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Bounded Workspace file exchanges using the configured local CLI. */
public final class WorkspaceFileProcess implements LocalWorkspaceFiles {
    public static final int MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
    public static final int MAX_UPLOAD_REQUEST_BYTES = 12 * 1024 * 1024;
    public static final int MAX_GITHUB_RESPONSE_BYTES = 2 * 1024 * 1024;
    private static final ObjectReader GIT_JSON = JsonMapper.builder()
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS)
            .build().readerForMapOf(Object.class);
    private static volatile Capability cachedCapability;

    private record FileIdentity(String configured, Path resolved, Object key, long size,
            FileTime created, FileTime modified) { }

    private record Capability(List<FileIdentity> identity, HostCommandRunner.Result help) { }

    public WorkspaceFileProcess() {
    }

    public static Map<String, Object> read(String node, String entry, Map<String, Object> request) {
        return exchange(node, entry, request, false);
    }

    public static Map<String, Object> upload(String node, String entry, Map<String, Object> request) {
        return exchange(node, entry, request, true);
    }

    @Override
    public Map<String, Object> readGit(String node, String entry, Map<String, Object> request) {
        if (node == null || node.isBlank() || entry == null || entry.isBlank()) {
            throw unsupported();
        }
        byte[] input = JsonCodec.encode(request);
        if (input.length > 65536) {
            throw new RuntimeBrokerException(400, "invalid_request", "Git request too large.", false);
        }
        boolean inspect = request.containsKey("inspect");
        if (inspect == request.containsKey("git")) {
            throw unsupported();
        }
        requireLocalCapability(node, entry, inspect ? "workspaceGitInspect" : "workspaceGit");
        return gitResult(HostCommandRunner.run(List.of(node, entry, "managed-runtime-bootstrap"),
                input, Duration.ofSeconds(30), MAX_GITHUB_RESPONSE_BYTES));
    }

    private static Map<String, Object> gitDocument(byte[] bytes) throws IOException {
        String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
        return GIT_JSON.readValue(text);
    }

    public static Map<String, Object> gitResult(HostCommandRunner.Result exchange) {
        byte[] stdout = exchange.stdout();
        if (exchange.exitCode() == 0 && stdout.length <= MAX_GITHUB_RESPONSE_BYTES) {
            try {
                var envelope = gitDocument(stdout);
                if (envelope != null && envelope.size() == 3 && Integer.valueOf(1).equals(envelope.get("protocolVersion"))
                        && Boolean.TRUE.equals(envelope.get("ok"))
                        && envelope.get("result") instanceof Map<?, ?> result) {
                    @SuppressWarnings("unchecked")
                    var data = (Map<String, Object>) result;
                    return BrokerValues.immutableMap(data);
                }
            } catch (IOException | IllegalArgumentException ignored) {
                // Fall through to 502 workspace_git_unavailable for malformed, non-UTF-8, or non-finite JSON replies.
            }
        }
        throw new RuntimeBrokerException(502, "workspace_git_unavailable", "Workspace Git operation failed.", true);
    }

    public static Map<String, Object> github(String node, String entry, Map<String, Object> request) {
        return github(node, entry, request, null);
    }

    private static Map<String, Object> github(String node, String entry, Map<String, Object> request, Duration timeout) {
        if (node == null || node.isBlank() || entry == null || entry.isBlank()) {
            throw unsupported();
        }
        byte[] input = JsonCodec.encode(request);
        if (input.length > 65536) {
            throw unsupported();
        }
        if (request.get("github") instanceof Map<?, ?> github && "listIdentity".equals(github.get("operation"))) {
            if (request.size() != 9 || !request.keySet().equals(java.util.Set.of("protocolVersion", "nodeId", "operation",
                    "root", "allowedRoots", "cwdRelative", "localRootIdentity", "stateDirectory", "github"))
                    || github.size() != 2 || !Long.valueOf(1).equals(BrokerValues.exactLong(github.get("protocolVersion")))) {
                throw unsupported();
            }
            requireLocalCapability(node, entry, "workspaceGitHubListIdentity");
            return listIdentity(node, entry, input);
        }
        boolean preview = request.get("github") instanceof Map<?, ?> operation
                && ("preview".equals(operation.get("operation")) || "previewChecks".equals(operation.get("operation")));
        boolean verified = request.get("github") instanceof Map<?, ?> list && "listVerified".equals(list.get("operation"));
        if (verified) {
            requireLocalCapability(node, entry, "workspaceGitHubListCache");
        } else if (preview) {
            requireLocalCapability(node, entry, "workspaceGitHubCiPreview");
        } else {
            requireLocalGitHubCapability(node, entry);
        }
        var command = List.of(node, entry, "managed-runtime-bootstrap");
        var exchange = verified ? HostCommandRunner.runGitHubList(command, input, timeout)
                : preview ? HostCommandRunner.runGitHubPreview(command, input)
                : HostCommandRunner.run(command, input, Duration.ofSeconds(30), MAX_GITHUB_RESPONSE_BYTES);
        if (exchange.exitCode() != 0 || exchange.stdout().length > MAX_GITHUB_RESPONSE_BYTES) {
            throw new RuntimeBrokerException(502, "workspace_github_unavailable",
                    "Workspace GitHub operation failed.", true);
        }
        Map<String, Object> envelope;
        try {
            envelope = JsonCodec.parseObject(exchange.stdout(), "Workspace GitHub response");
        } catch (RuntimeException error) {
            throw new RuntimeBrokerException(502, "workspace_github_unavailable",
                    "Workspace GitHub response could not be parsed.", true);
        }
        if ((!(preview || verified) || envelope.size() == 3)
                && Long.valueOf(1).equals(BrokerValues.exactLong(envelope.get("protocolVersion")))
                && Boolean.TRUE.equals(envelope.get("ok"))
                && envelope.get("result") instanceof Map<?, ?> result) {
            return JsonCodec.parseObject(JsonCodec.encode(result), "Workspace GitHub result");
        }
        throw new RuntimeBrokerException(409, "workspace_github_unavailable",
                "Workspace GitHub operation is unavailable.", false);
    }

    @Override
    public boolean supportsGitHubPreview(String node, String entry) {
        return supportsVerifiedGitHub(node, entry, "workspaceGitHubCiPreview");
    }

    @Override
    public boolean supportsGitHubListCache(String node, String entry) {
        return supportsVerifiedGitHub(node, entry, "workspaceGitHubListCache");
    }

    private static boolean supportsVerifiedGitHub(String node, String entry, String capability) {
        try {
            requireLocalCapability(node, entry, capability);
            requireLocalCapability(node, entry, "workspaceGitHubListIdentity");
            return Files.isRegularFile(Path.of(entry).toRealPath().resolveSibling("managed-workspace-github-identity.mjs"),
                    java.nio.file.LinkOption.NOFOLLOW_LINKS);
        } catch (IOException | RuntimeException unavailable) {
            return false;
        }
    }

    private static Map<String, Object> listIdentity(String node, String entry, byte[] input) {
        try {
            Path worker = Path.of(entry).toRealPath().resolveSibling("managed-workspace-github-identity.mjs");
            if (!Files.isRegularFile(worker, java.nio.file.LinkOption.NOFOLLOW_LINKS)) {
                throw unsupported();
            }
            HostCommandRunner.Result exchange;
            try {
                exchange = HostCommandRunner.runGitIdentity(List.of(node, worker.toString()), input);
            } catch (RuntimeBrokerException failure) {
                throw githubUnavailable();
            }
            if (exchange.exitCode() == 0 && exchange.stdout().length <= 65536) {
                Map<String, Object> envelope;
                try {
                    envelope = JsonCodec.parseObject(exchange.stdout(), "Workspace GitHub identity");
                } catch (RuntimeBrokerException failure) {
                    throw unsupported();
                }
                if (envelope.size() == 3 && Boolean.FALSE.equals(envelope.get("ok"))
                        && Long.valueOf(1).equals(BrokerValues.exactLong(envelope.get("protocolVersion")))
                        && "unstable".equals(envelope.get("code"))) {
                    throw new RuntimeBrokerException(503, "workspace_github_unavailable",
                            "Workspace GitHub identity changed during observation; retry.", true);
                }
                if (envelope.size() == 2 && Boolean.FALSE.equals(envelope.get("ok"))
                        && Long.valueOf(1).equals(BrokerValues.exactLong(envelope.get("protocolVersion")))) {
                    throw githubUnavailable();
                }
                if (envelope.size() == 3 && Boolean.TRUE.equals(envelope.get("ok"))
                        && Long.valueOf(1).equals(BrokerValues.exactLong(envelope.get("protocolVersion")))
                        && envelope.get("result") instanceof Map<?, ?> result && result.size() == 1
                        && result.get("github") instanceof Map<?, ?> github && github.size() == 3
                        && Long.valueOf(1).equals(BrokerValues.exactLong(github.get("protocolVersion")))
                        && "ok".equals(github.get("kind")) && github.get("key") instanceof String key
                        && key.matches("[0-9a-f]{64}")) {
                    return Map.of("github", github);
                }
            }
        } catch (IOException | IllegalArgumentException failure) {
            throw unsupported();
        }
        throw unsupported();
    }

    public static void requireGitHubCapability(HostCommandRunner.Result help) {
        requireCapabilityKey(help, "workspaceGitHub");
    }

    private static void requireLocalGitHubCapability(String node, String entry) {
        var identity = identity(node, entry);
        var cached = cachedCapability;
        if (identity != null && cached != null && identity.equals(cached.identity())) {
            requireCapabilityKey(cached.help(), "workspaceGitHub");
            return;
        }
        var help = HostCommandRunner.probe(List.of(node, entry, "managed-runtime-bootstrap", "--help"),
                Duration.ofSeconds(15));
        requireCapabilityKey(help, "workspaceGitHub");
        if (identity != null && identity.equals(identity(node, entry))) {
            cachedCapability = new Capability(identity, help);
        }
    }

    private static void requireCapabilityKey(HostCommandRunner.Result help, String key) {
        try {
            if (help.exitCode() != 0 || help.stdout().length > 65536) {
                throw unsupported();
            }
            var document = JsonCodec.parseObject(help.stdout(), "Workspace capability");
            if (!Long.valueOf(1).equals(BrokerValues.exactLong(document.get("protocolVersion")))
                    || !(document.get("capabilities") instanceof Map<?, ?> capabilities)
                    || !Long.valueOf(1).equals(BrokerValues.exactLong(capabilities.get(key)))) {
                throw unsupported();
            }
        } catch (RuntimeException error) {
            throw unsupported();
        }
    }

    private static Map<String, Object> exchange(String node, String entry, Map<String, Object> request, boolean upload) {
        if (node == null || node.isBlank() || entry == null || entry.isBlank()) {
            throw unsupported();
        }
        byte[] input = JsonCodec.encode(request);
        if (input.length > (upload ? MAX_UPLOAD_REQUEST_BYTES : 65536)) {
            throw unsupported();
        }
        requireLocalCapability(node, entry, capability(request, upload));
        List<String> command = upload
                ? List.of(node, entry, "managed-runtime-bootstrap", "--workspace-file-upload")
                : List.of(node, entry, "managed-runtime-bootstrap");
        var exchange = HostCommandRunner.run(command,
                input, Duration.ofSeconds(15));
        if (exchange.exitCode() != 0 || exchange.stdout().length > 65536) {
            throw upload ? uncertain() : unsupported();
        }
        Map<String, Object> envelope;
        try {
            envelope = JsonCodec.parseObject(exchange.stdout(), "Workspace file response");
        } catch (RuntimeException error) {
            if (upload) {
                throw uncertain();
            }
            throw unsupported();
        }
        if (Long.valueOf(1).equals(BrokerValues.exactLong(envelope.get("protocolVersion")))
                && Boolean.TRUE.equals(envelope.get("ok")) && envelope.get("result") instanceof Map<?, ?> result) {
            return JsonCodec.parseObject(JsonCodec.encode(result), "Workspace file result");
        }
        if (!upload && Long.valueOf(1).equals(BrokerValues.exactLong(envelope.get("protocolVersion")))
                && Boolean.FALSE.equals(envelope.get("ok")) && envelope.size() == 3
                && envelope.get("error") instanceof Map<?, ?> error
                && error.get("code") instanceof String code
                && ("ssh_runtime_file_unsupported_content".equals(code)
                        || "ssh_runtime_file_too_large".equals(code))) {
            throw new RuntimeBrokerException(409, code, "Workspace file cannot be read.", false);
        }
        throw upload ? uncertain()
                : new RuntimeBrokerException(409, "workspace_file_unavailable", "Workspace file cannot be read.", false);
    }

    public static String capability(Map<String, Object> request, boolean upload) {
        if (!upload) {
            return "workspaceFiles";
        }
        if (request.get("files") instanceof Map<?, ?> files
                && ("save".equals(files.get("operation")) || "save-status".equals(files.get("operation")))) {
            return "workspaceFileSave";
        }
        return "workspaceFileUpload";
    }

    @Override
    public GitSupport gitSupport(String node, String entry) {
        if (node == null || node.isBlank() || entry == null || entry.isBlank()) {
            throw unsupported();
        }
        var help = requireLocalCapability(node, entry, "workspaceGit");
        try {
            requireCapability(help, "workspaceGitInspect");
            return GitSupport.READ_AND_INSPECT;
        } catch (RuntimeBrokerException missing) {
            return GitSupport.READ;
        }
    }

    private static HostCommandRunner.Result requireLocalCapability(String node, String entry, String capability) {
        var identity = identity(node, entry);
        var cached = cachedCapability;
        if (identity != null && cached != null && identity.equals(cached.identity())) {
            requireCapability(cached.help(), capability);
            return cached.help();
        }
        var help = HostCommandRunner.probe(List.of(node, entry, "managed-runtime-bootstrap", "--help"),
                Duration.ofSeconds(15));
        requireCapability(help, capability);
        if (identity != null && identity.equals(identity(node, entry))) {
            cachedCapability = new Capability(identity, help);
        }
        return help;
    }

    private static List<FileIdentity> identity(String node, String entry) {
        try {
            var identities = new ArrayList<FileIdentity>(2);
            for (String configured : List.of(node, entry)) {
                Path path = Path.of(configured);
                if (!path.isAbsolute()) {
                    return null;
                }
                Path resolved = path.toRealPath();
                var attributes = Files.readAttributes(resolved, BasicFileAttributes.class);
                if (!attributes.isRegularFile()) {
                    return null;
                }
                identities.add(new FileIdentity(configured, resolved, attributes.fileKey(), attributes.size(),
                        attributes.creationTime(), attributes.lastModifiedTime()));
            }
            return List.copyOf(identities);
        } catch (IOException | InvalidPathException unavailable) {
            return null;
        }
    }

    public static RuntimeBrokerException unsupported() {
        return new RuntimeBrokerException(409, "workspace_files_unsupported", "Workspace file access requires an updated CLI.", false);
    }

    private static RuntimeBrokerException githubUnavailable() {
        return new RuntimeBrokerException(409, "workspace_github_unavailable", "Workspace GitHub operation is unavailable.", false);
    }

    private static RuntimeBrokerException uncertain() {
        return new RuntimeBrokerException(503, "workspace_upload_pending", "Original Workspace upload must be reconciled.", true);
    }

    public static void requireCapability(HostCommandRunner.Result help, String capability) {
        try {
            if (help.exitCode() != 0 || help.stdout().length > 65536) {
                throw unsupported();
            }
            var document = "workspaceGit".equals(capability) || "workspaceGitInspect".equals(capability)
                    ? gitDocument(help.stdout())
                    : JsonCodec.parseObject(help.stdout(), "Workspace file capability");
            if (document == null || !Long.valueOf(1).equals(BrokerValues.exactLong(document.get("protocolVersion")))
                    || !(document.get("capabilities") instanceof Map<?, ?> capabilities)
                    || !Long.valueOf(1).equals(BrokerValues.exactLong(capabilities.get(capability)))) {
                throw unsupported();
            }
        } catch (IOException | RuntimeException error) {
            throw unsupported();
        }
    }
    public Map<String, Object> readFiles(String node, String entry, Map<String, Object> request) { return read(node, entry, request); }
    public Map<String, Object> uploadFiles(String node, String entry, Map<String, Object> request) { return upload(node, entry, request); }
    public Map<String, Object> readGitHub(String node, String entry, Map<String, Object> request, Duration timeout) { return timeout == null ? github(node, entry, request) : github(node, entry, request, timeout); }
}
