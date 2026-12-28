package com.alibaba.qwen.code.runtimebroker.host;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.times;

class WorkspaceFileProcessTest {
    @TempDir
    Path temp;

    @Test
    void inspectRequiresItsOwnCapability() throws Exception {
        Path entry = temp.resolve("inspect.mjs");
        var process = new WorkspaceFileProcess();
        Map<String, Object> request = Map.of("inspect", Map.of("protocolVersion", 1, "operation", "changes",
                "baseCommit", "a".repeat(40), "scopeVersion", "b".repeat(64)));
        String worker = """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceGit:1}}));
                else {
                  let input = ''; for await (const bytes of process.stdin) input += bytes;
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{qwenVersion:'test',inspect:JSON.parse(input).inspect}}));
                }
                """;
        Files.writeString(entry, worker);
        assertThatThrownBy(() -> process.readGit("node", entry.toString(), request)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        Files.writeString(entry, worker.replace("workspaceGit", "workspaceGitInspect"));
        assertThat(process.readGit("node", entry.toString(), request)).containsEntry("inspect", request.get("inspect"));
        var both = new java.util.HashMap<>(request);
        both.put("git", Map.of("operation", "status"));
        assertThatThrownBy(() -> process.readGit("node", entry.toString(), both)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        assertThatThrownBy(() -> process.readGit("node", entry.toString(), Map.of("operation", "probe")))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
    }

    @Test
    void inspectLimitIncludesUtf8EnvelopeAndLineFeed() {
        String prefix = "{\"protocolVersion\":1,\"ok\":true,\"result\":{\"qwenVersion\":\"test\",\"inspect\":{"
                + "\"protocolVersion\":1,\"operation\":\"patch\",\"data\":{\"v\":1,\"patch\":\"文";
        String suffix = "\"}}}}";
        int padding = 2097152 - (prefix + suffix + "\n").getBytes(StandardCharsets.UTF_8).length;
        String body = prefix + "x".repeat(padding);
        var exact = new HostCommandRunner.Result(0, (body + suffix + "\n").getBytes(StandardCharsets.UTF_8));
        assertThat(WorkspaceFileProcess.gitResult(exact)).containsKey("inspect");
        var over = new HostCommandRunner.Result(0, (body + "x" + suffix + "\n").getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> WorkspaceFileProcess.gitResult(over)).isInstanceOf(RuntimeBrokerException.class);
    }

    @Test
    void githubListChildUsesProvidedTimeout() {
        var quick = HostCommandRunner.runGitHubList(List.of(nodePath(), "-e", "process.stdout.write('{}')"),
                new byte[0], Duration.ofSeconds(5));
        assertThat(quick.exitCode()).isZero();
        long start = System.nanoTime();
        assertThatThrownBy(() -> HostCommandRunner.runGitHubList(List.of(nodePath(), "-e", "setTimeout(() => {}, 5000)"),
                new byte[0], Duration.ofMillis(300))).isInstanceOf(RuntimeBrokerException.class);
        assertThat(Duration.ofNanos(System.nanoTime() - start).toMillis()).isLessThan(3_000L);
    }

    @Test
    void boundsLocalGitAndRejectsLegacyWorkers() throws Exception {
        Path entry = temp.resolve("git.mjs");
        var process = new WorkspaceFileProcess();
        Map<String, Object> request = Map.of("git", Map.of("protocolVersion", 1, "operation", "status"));
        Files.writeString(entry, "console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceGitHub:1}}));");
        assertThatThrownBy(() -> process.readGit("node", entry.toString(), request)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        Files.writeString(entry, """
                if(process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceGit:1}}));
                else { for await(const bytes of process.stdin) {} console.log('x'.repeat(2097152)); }
                """);
        assertThatThrownBy(() -> process.readGit("node", entry.toString(), request)).isInstanceOf(RuntimeBrokerException.class);
        try (var runner = mockStatic(HostCommandRunner.class)) {
            runner.when(() -> HostCommandRunner.probe(any(), any())).thenReturn(new HostCommandRunner.Result(0,
                    JsonCodec.encode(Map.of("protocolVersion", 1, "capabilities", Map.of("workspaceGit", 1)))));
            runner.when(() -> HostCommandRunner.run(List.of("node", "entry", "managed-runtime-bootstrap"), JsonCodec.encode(request),
                    Duration.ofSeconds(30), 2097152)).thenThrow(new RuntimeBrokerException(503, "timeout", "Timed out", true));
            assertThatThrownBy(() -> process.readGit("node", "entry", request)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                    error -> assertThat(error.getCode()).isEqualTo("timeout"));
        }
    }

    @Test
    void discoveryRequiresReadAndChecksInspectInTheSameHelpReply() {
        var process = new WorkspaceFileProcess();
        try (var runner = mockStatic(HostCommandRunner.class)) {
            runner.when(() -> HostCommandRunner.probe(List.of("node", "entry", "managed-runtime-bootstrap", "--help"),
                    Duration.ofSeconds(15))).thenReturn(
                    gitHelp("\"workspaceGitInspect\":1"), gitHelp("\"workspaceGit\":1,\"workspaceGitInspect\":2"),
                    gitHelp("\"workspaceGit\":1,\"workspaceGitInspect\":1"), gitHelp("\"workspaceGit\":1,\"workspaceGit\":1"));
            assertThatThrownBy(() -> process.gitSupport("node", "entry")).isInstanceOfSatisfying(RuntimeBrokerException.class,
                    error -> {
                        assertThat(error.getCode()).isEqualTo("workspace_files_unsupported");
                        assertThat(error.getStatusCode()).isEqualTo(409);
                        assertThat(error.isRetryable()).isFalse();
                    });
            assertThat(process.gitSupport("node", "entry")).isEqualTo(WorkspaceFileProcess.GitSupport.READ);
            assertThat(process.gitSupport("node", "entry")).isEqualTo(WorkspaceFileProcess.GitSupport.READ_AND_INSPECT);
            assertThatThrownBy(() -> process.gitSupport("node", "entry")).isInstanceOfSatisfying(RuntimeBrokerException.class,
                    error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
            runner.verify(() -> HostCommandRunner.probe(any(), any()), times(4));
            runner.verifyNoMoreInteractions();
        }
    }

    private static HostCommandRunner.Result gitHelp(String fields) {
        return new HostCommandRunner.Result(0, ("{\"protocolVersion\":1,\"capabilities\":{" + fields + "}}")
                .getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void refusesLegacyHelpWithoutEverExecutingTheRequestedOperation() throws Exception {
        Path entry = temp.resolve("legacy.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) console.log('Usage: qwen');
                else { fs.writeFileSync(new URL('./unexpected', import.meta.url), 'executed'); console.log('{}'); }
                """);
        assertThatThrownBy(() -> WorkspaceFileProcess.read(System.getProperty("node.executable", "node"),
                entry.toString(), Map.of("files", Map.of("operation", "read"))))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        assertThat(temp.resolve("unexpected")).doesNotExist();
        Files.writeString(entry, """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                else { for await (const bytes of process.stdin) {} console.log('not json'); }
                """);
        assertThatThrownBy(() -> WorkspaceFileProcess.read(System.getProperty("node.executable", "node"),
                entry.toString(), Map.of("files", Map.of("operation", "read"))))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
    }

    @Test
    void acceptsOnlyTheVersionedHandshakeBeforeSendingJsonOnStdin() throws Exception {
        Path entry = temp.resolve("new ' cli.mjs");
        Files.writeString(entry, """
                if (process.argv.includes('--help')) {
                  for await (const bytes of process.stdin) process.exit(9);
                  console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                } else {
                  let input=''; for await (const bytes of process.stdin) input+=bytes;
                  const request=JSON.parse(input);
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{files:request.files}}));
                }
                """);
        var files = Map.of("protocolVersion", 1, "operation", "query", "directory", ".");
        var result = WorkspaceFileProcess.read(System.getProperty("node.executable", "node"), entry.toString(), Map.of("files", files));
        assertThat(result.get("files")).isEqualTo(JsonCodec.parseObject(JsonCodec.encode(files), "files"));
        try (var entries = Files.list(temp)) {
            assertThat(entries).hasSize(1);
        }
    }

    @Test
    void uploadRequiresIndependentCapabilityAndUsesItsBoundedIngressFlag() throws Exception {
        Path entry = temp.resolve("upload.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                else { fs.writeFileSync(new URL('./unexpected', import.meta.url), 'executed'); }
                """);
        var request = Map.<String, Object>of("files", Map.of("operation", "upload", "data", "a".repeat(100000)));
        assertThatThrownBy(() -> WorkspaceFileProcess.upload(System.getProperty("node.executable", "node"), entry.toString(), request))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        assertThat(temp.resolve("unexpected")).doesNotExist();
        Files.writeString(entry, """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1,workspaceFileUpload:1}}));
                else {
                  if (!process.argv.includes('--workspace-file-upload')) process.exit(8);
                  let input=''; for await (const bytes of process.stdin) input+=bytes;
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{received:input.length}}));
                }
                """);
        assertThat(((Number) WorkspaceFileProcess.upload(System.getProperty("node.executable", "node"), entry.toString(), request).get("received")).intValue())
                .isEqualTo(JsonCodec.encode(request).length);
    }

    @Test
    void uploadCapabilityCannotAuthorizeSaveOrItsStatusEvenFromCache() throws Exception {
        Path entry = temp.resolve("upload-only.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFileUpload:1}}));
                else {
                  let input=''; for await (const bytes of process.stdin) input+=bytes;
                  const operation=JSON.parse(input).files.operation;
                  fs.appendFileSync(new URL('./dispatched', import.meta.url), operation);
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{}}));
                }
                """);
        String node = nodePath();
        WorkspaceFileProcess.upload(node, entry.toString(), Map.of("files", Map.of("operation", "upload")));
        for (String operation : List.of("save", "save-status")) {
            assertThatThrownBy(() -> WorkspaceFileProcess.upload(node, entry.toString(), Map.of("files", Map.of("operation", operation))))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        }
        assertThat(temp.resolve("dispatched")).hasContent("upload");
    }

    @Test
    void outputFailuresAfterUploadInvocationAreUnknownAndCannotReleaseStorageAsUnsupported() throws Exception {
        Path entry = temp.resolve("unknown.mjs");
        for (String output : List.of("console.log('not json')", "process.exit(7)", "console.log('{}')")) {
            Files.writeString(entry, """
                    import fs from 'node:fs';
                    if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFileUpload:1}}));
                    else {
                      for await (const bytes of process.stdin) {}
                      fs.writeFileSync(new URL('./invoked', import.meta.url), 'effect');
                    """ + output + "\n}\n");
            assertThatThrownBy(() -> WorkspaceFileProcess.upload(System.getProperty("node.executable", "node"),
                    entry.toString(), Map.of("files", Map.of("operation", "upload"))))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getCode()).isEqualTo("workspace_upload_pending");
                        assertThat(error.getStatusCode()).isEqualTo(503);
                    });
            assertThat(temp.resolve("invoked")).hasContent("effect");
        }
    }

    @Test
    void commandDeadlineAlsoBoundsAChildThatNeverReadsTheUploadPipe() {
        long start = System.nanoTime();
        assertThatThrownBy(() -> HostCommandRunner.run(List.of(System.getProperty("node.executable", "node"),
                "-e", "process.stdin.pause(); setTimeout(() => {}, 60000)"), new byte[1024 * 1024], Duration.ofMillis(150)))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(5));
    }

    @Test
    void reusesSuccessfulHelpAcrossReadsAndUploadsButStillRunsEachOperation() throws Exception {
        Path entry = temp.resolve("cached.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) {
                  fs.appendFileSync(new URL('./probes', import.meta.url), 'p');
                  console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1,workspaceFileUpload:1}}));
                } else {
                  for await (const bytes of process.stdin) {}
                  fs.appendFileSync(new URL('./operations', import.meta.url), 'o');
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{}}));
                }
                """);
        String node = nodePath();
        WorkspaceFileProcess.read(node, entry.toString(), Map.of());
        WorkspaceFileProcess.upload(node, entry.toString(), Map.of());
        WorkspaceFileProcess.upload(node, entry.toString(), Map.of());
        assertThat(temp.resolve("probes")).hasContent("p");
        assertThat(temp.resolve("operations")).hasContent("ooo");
    }

    @Test
    void invalidatesReplacedCliAndDoesNotInferUploadSupportFromReadSupport() throws Exception {
        Path entry = temp.resolve("replace.mjs");
        Files.writeString(entry, """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                else { for await (const bytes of process.stdin) {} console.log(JSON.stringify({protocolVersion:1,ok:true,result:{}})); }
                """);
        String node = nodePath();
        WorkspaceFileProcess.read(node, entry.toString(), Map.of());
        assertThatThrownBy(() -> WorkspaceFileProcess.upload(node, entry.toString(), Map.of()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        FileTime modified = Files.getLastModifiedTime(entry);
        Path replacement = temp.resolve("replacement.mjs");
        Files.writeString(replacement, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) console.log('legacy help');
                else fs.writeFileSync(new URL('./unexpected', import.meta.url), 'executed');
                """);
        Files.setLastModifiedTime(replacement, modified);
        Files.move(replacement, entry, StandardCopyOption.REPLACE_EXISTING);
        assertThatThrownBy(() -> WorkspaceFileProcess.read(node, entry.toString(), Map.of()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        assertThat(temp.resolve("unexpected")).doesNotExist();
    }

    @Test
    void reprobesChangedNodeAndRelativePathsAndRetriesFailedHandshakes() throws Exception {
        Path node = Files.writeString(temp.resolve("node"), "node-version-one");
        Path entry = Files.writeString(temp.resolve("entry"), "entry");
        var help = new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceFiles", 1))));
        var result = new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        var probes = new java.util.concurrent.atomic.AtomicInteger();
        try (var runner = mockStatic(HostCommandRunner.class)) {
            runner.when(() -> HostCommandRunner.run(any(), any(), any())).thenReturn(result);
            runner.when(() -> HostCommandRunner.probe(any(), any())).thenAnswer(call ->
                    probes.incrementAndGet() == 1 ? new HostCommandRunner.Result(1, new byte[0]) : help);
            assertThatThrownBy(() -> WorkspaceFileProcess.read(node.toString(), entry.toString(), Map.of()))
                    .isInstanceOf(RuntimeBrokerException.class);
            WorkspaceFileProcess.read(node.toString(), entry.toString(), Map.of());
            WorkspaceFileProcess.read(node.toString(), entry.toString(), Map.of());
            assertThat(probes.get()).isEqualTo(2);
            Files.writeString(node, "node-version-two-updated");
            WorkspaceFileProcess.read(node.toString(), entry.toString(), Map.of());
            assertThat(probes.get()).isEqualTo(3);
            WorkspaceFileProcess.read("node", entry.toString(), Map.of());
            WorkspaceFileProcess.read("node", entry.toString(), Map.of());
            assertThat(probes.get()).isEqualTo(5);
            runner.verify(() -> HostCommandRunner.run(any(), any(), any()), times(5));
        }
    }

    @Test
    void propagatesTerminalEditorReadCodesAndKeepsOtherReadFailuresUnavailable() throws Exception {
        Path entry = temp.resolve("read-codes.mjs");
        Files.writeString(entry, """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                else {
                  let input=''; for await (const bytes of process.stdin) input+=bytes;
                  const path=JSON.parse(input).files.path;
                  const code=path === 'large' ? 'ssh_runtime_file_too_large'
                    : path === 'binary' ? 'ssh_runtime_file_unsupported_content'
                    : 'ssh_runtime_state_unavailable';
                  console.log(JSON.stringify({protocolVersion:1,ok:false,error:{code,message:'x',retryable:false}}));
                }
                """);
        String node = System.getProperty("node.executable", "node");
        for (var expected : Map.of("large", "ssh_runtime_file_too_large", "binary", "ssh_runtime_file_unsupported_content", "other", "workspace_file_unavailable").entrySet()) {
            var request = Map.<String, Object>of("files", Map.of("operation", "read-editor", "path", expected.getKey()));
            assertThatThrownBy(() -> WorkspaceFileProcess.read(node, entry.toString(), request))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getCode()).isEqualTo(expected.getValue());
                        assertThat(error.getStatusCode()).isEqualTo(409);
                    });
        }
    }

    @Test
    void previewRechecksItsOwnCapabilityBeforeDispatch() throws Exception {
        String node = nodePath();
        Path entry = temp.resolve("cli.js");
        Files.createFile(temp.resolve("managed-workspace-github-identity.mjs"));
        var process = new WorkspaceFileProcess();
        var request = Map.<String, Object>of("github", Map.of("protocolVersion", 1, "operation", "preview"));
        String script = """
                if (process.argv.includes('--help')) {
                  console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceGitHub:1,workspaceGitHubListIdentity:1}}));
                } else {
                  require('fs').readFileSync(0);
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{qwenVersion:'test',github:{protocolVersion:1,kind:'preview'}}}));
                }
                """;
        Files.writeString(entry, script);
        assertThat(process.supportsGitHubPreview(node, entry.toString())).isFalse();
        Files.writeString(entry, script.replace("workspaceGitHub:1", "workspaceGitHubCiPreview:1"));
        assertThat(process.supportsGitHubPreview(node, entry.toString())).isTrue();
        assertThat(WorkspaceFileProcess.github(node, entry.toString(), request)).containsKey("github");
        var list = Map.<String, Object>of("github", Map.of("protocolVersion", 1, "operation", "listVerified"));
        assertThat(process.supportsGitHubListCache(node, entry.toString())).isFalse();
        assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), list))
                .isInstanceOf(RuntimeBrokerException.class);
        Files.writeString(entry, script.replace("workspaceGitHub:1", "workspaceGitHubListCache:1"));
        assertThat(process.supportsGitHubListCache(node, entry.toString())).isTrue();
        assertThat(WorkspaceFileProcess.github(node, entry.toString(), list)).containsKey("github");
        Files.writeString(entry, script);
        assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), request))
                .isInstanceOf(RuntimeBrokerException.class);
    }

    @Test
    void conflictingGitCapabilitiesDoNotAuthorizeDispatch() {
        String help = """
                {"protocolVersion":1,"capabilities":{"workspaceGit":0,"workspaceGit":1}}
                """;
        var probe = new HostCommandRunner.Result(0, help.getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> WorkspaceFileProcess.requireCapability(probe, "workspaceGit"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
    }

    @Test
    void gitRequiresOneStrictJsonObjectWithUniqueKeys() {
        String valid = """
                {"protocolVersion":1,"ok":true,"result":{"git":{"operation":"log"}}}
                """;
        assertThat(WorkspaceFileProcess.gitResult(new HostCommandRunner.Result(0, valid.getBytes(StandardCharsets.UTF_8))))
                .containsEntry("git", Map.of("operation", "log"));
        for (String bad : List.of(valid.replace('"', '\''), valid.stripTrailing() + " {}", valid.replace("}}}", "}},}"),
                valid.replace("true", "false,\"ok\":true"), valid.replace("\"log\"", "\"diff\",\"operation\":\"log\""),
                valid.replace("\"log\"", "Infinity"))) {
            assertThatThrownBy(() -> WorkspaceFileProcess.gitResult(new HostCommandRunner.Result(0, bad.getBytes(StandardCharsets.UTF_8))))
                    .as(bad).isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getStatusCode()).isEqualTo(502);
                        assertThat(error.getCode()).isEqualTo("workspace_git_unavailable");
                        assertThat(error.isRetryable()).isTrue();
                    });
        }
    }

    @Test
    void gitRejectsMalformedUtf8() {
        byte[] prefix = "{\"protocolVersion\":1,\"ok\":true,\"result\":{\"a\":\""
                .getBytes(StandardCharsets.UTF_8);
        byte[] suffix = "\"}}".getBytes(StandardCharsets.UTF_8);
        byte[] badUtf8 = new byte[prefix.length + 1 + suffix.length];
        System.arraycopy(prefix, 0, badUtf8, 0, prefix.length);
        badUtf8[prefix.length] = (byte) 0xFF;
        System.arraycopy(suffix, 0, badUtf8, prefix.length + 1, suffix.length);
        assertThatThrownBy(() -> WorkspaceFileProcess.gitResult(new HostCommandRunner.Result(0, badUtf8)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(502);
                    assertThat(error.getCode()).isEqualTo("workspace_git_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                });
    }

    @Test
    void listIdentityNeedsDedicatedCapabilityAndOnlyDispatchesTheCredentialFreeProbe() throws Exception {
        String node = nodePath();
        Path entry = temp.resolve("cli.js");
        Path worker = temp.resolve("managed-workspace-github-identity.mjs");
        var request = Map.<String, Object>of("protocolVersion", 1, "operation", "probe", "nodeId", "local-files",
                "stateDirectory", "/state", "root", "/workspace", "allowedRoots", List.of("/workspace"),
                "localRootIdentity", Map.of("device", "1", "inode", "2"), "cwdRelative", ".",
                "github", Map.of("protocolVersion", 1, "operation", "listIdentity"));
        String help = "console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceGitHub:1}}))";
        Files.writeString(entry, help);
        Files.writeString(worker, """
                import fs from 'node:fs';
                const input=JSON.parse(fs.readFileSync(0,'utf8'));
                fs.appendFileSync(new URL('./called',import.meta.url),input.github.operation);
                if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) process.exit(1);
                console.log(JSON.stringify({protocolVersion:1,ok:true,result:{github:{protocolVersion:1,kind:'ok',key:'a'.repeat(64)}}}));
                """);
        assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), request))
                .isInstanceOf(RuntimeBrokerException.class);
        Files.writeString(entry, help.replace("workspaceGitHub", "workspaceGitHubListIdentity"));
        var invalid = new java.util.HashMap<>(request);
        invalid.put("github", Map.of("protocolVersion", 1, "operation", "listIdentity", "auth", Map.of()));
        assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), invalid))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(temp.resolve("called")).doesNotExist();
        assertThat(WorkspaceFileProcess.github(node, entry.toString(), request).get("github"))
                .isEqualTo(Map.of("protocolVersion", 1, "kind", "ok", "key", "a".repeat(64)));
        assertThat(Files.readString(temp.resolve("called"))).isEqualTo("listIdentity");
        for (String script : List.of("console.log('{')",
                "console.log(JSON.stringify({protocolVersion:1,ok:true,result:{github:{}}}))",
                "console.log(JSON.stringify({protocolVersion:1,ok:true,result:{github:{protocolVersion:1,kind:'ok',key:'xyz'}}}))")) {
            Files.writeString(worker, script);
            assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), request))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getCode()).isEqualTo("workspace_files_unsupported");
                        assertThat(error.getStatusCode()).isEqualTo(409);
                    });
        }
        Files.writeString(worker, "console.log('{\"protocolVersion\":1,\"ok\":false,\"code\":\"unstable\"}')");
        assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), request))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_github_unavailable");
                    assertThat(error.getStatusCode()).isEqualTo(503);
                    assertThat(error.isRetryable()).isTrue();
                });
        Files.writeString(worker, "console.log('{\"protocolVersion\":1,\"ok\":false,\"code\":\"unknown\"}')");
        assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), request))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_files_unsupported");
                    assertThat(error.getStatusCode()).isEqualTo(409);
                });
        Files.writeString(worker, "console.log('{\"protocolVersion\":1,\"ok\":false}')");
        assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), request))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_github_unavailable");
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.isRetryable()).isFalse();
                });
        Files.delete(worker);
        assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), request))
                .isInstanceOf(RuntimeBrokerException.class);
    }

    @Test

    void listIdentityMapsRunnerFailureToLocalWorkspaceGithubUnavailable() throws Exception {
        String node = nodePath();
        Path entry = temp.resolve("cli.js");
        Path worker = temp.resolve("managed-workspace-github-identity.mjs");
        Files.writeString(entry, "");
        Files.writeString(worker, "");
        var request = Map.<String, Object>of("protocolVersion", 1, "operation", "probe", "nodeId", "local-files",
                "stateDirectory", "/state", "root", "/workspace", "allowedRoots", List.of("/workspace"),
                "localRootIdentity", Map.of("device", "1", "inode", "2"), "cwdRelative", ".",
                "github", Map.of("protocolVersion", 1, "operation", "listIdentity"));
        var help = new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceGitHubListIdentity", 1))));
        try (var runner = mockStatic(HostCommandRunner.class)) {
            runner.when(() -> HostCommandRunner.probe(any(), any())).thenReturn(help);
            runner.when(() -> HostCommandRunner.runGitIdentity(any(), any())).thenThrow(
                    new RuntimeBrokerException(503, "ssh_runtime_unavailable",
                            "SSH Runtime connection is unavailable.", true));
            assertThatThrownBy(() -> WorkspaceFileProcess.github(node, entry.toString(), request))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getCode()).isEqualTo("workspace_github_unavailable");
                        assertThat(error.getCode()).isNotEqualTo("ssh_runtime_unavailable");
                        assertThat(error.getStatusCode()).isEqualTo(409);
                        assertThat(error.isRetryable()).isFalse();
                    });
        }
    }

    @Test
    void onlyPreviewInheritsTokenModeNetworkSettingsAndNeitherInheritsCredentials() throws Exception {
        var child = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", System.getProperty("java.class.path"), EnvironmentProbe.class.getName(), nodePath());
        child.environment().keySet().removeIf(key -> !"PATH".equalsIgnoreCase(key)
                && !"HOME".equalsIgnoreCase(key) && !"SystemRoot".equalsIgnoreCase(key));
        for (String key : EnvironmentProbe.NETWORK) {
            child.environment().put(key, "synthetic-" + key);
        }
        for (String key : EnvironmentProbe.EXCLUDED) {
            child.environment().put(key, "synthetic");
        }
        var process = child.inheritIO().start();
        assertThat(process.waitFor()).isZero();
    }

    public static class EnvironmentProbe {
        static final List<String> NETWORK = java.io.File.separatorChar == '\\'
                ? List.of("Ssl_Cert_File", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
                        "HTTP_PROXY", "Https_Proxy", "NO_PROXY")
                : List.of("SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
                        "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy");
        static final List<String> EXCLUDED = List.of("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GH_HOST",
                "GH_CONFIG_DIR", "ALL_PROXY", "GIT_CONFIG_GLOBAL", "UNRELATED");

        public static void main(String[] args) {
            var command = List.of(args[0], "-p", "JSON.stringify(process.env)");
            var preview = HostCommandRunner.runGitHubPreview(command, new byte[0]);
            var identity = HostCommandRunner.runGitIdentity(command, new byte[0]);
            assertThat(preview.exitCode()).isZero();
            assertThat(identity.exitCode()).isZero();
            var remote = JsonCodec.parseObject(preview.stdout(), "preview");
            var local = JsonCodec.parseObject(identity.stdout(), "identity");
            for (String key : NETWORK) {
                assertThat(remote.get(key)).as(key).isEqualTo(System.getenv(key));
                assertThat(local).doesNotContainKey(key);
            }
            for (String key : EXCLUDED) {
                assertThat(remote).doesNotContainKey(key);
                assertThat(local).doesNotContainKey(key);
            }
        }
    }

    @Test
    void gitIdentityUsesTheSameGitHomeAndPathAsLiveRequests() {
        var command = List.of(nodePath(), "-p", "JSON.stringify([process.env.HOME, process.env.PATH])");
        byte[] input = {'\n'};
        var live = HostCommandRunner.run(command, input, Duration.ofSeconds(5));
        var identity = HostCommandRunner.runGitIdentity(command, input);
        assertThat(live.exitCode()).isZero();
        assertThat(identity.exitCode()).isZero();
        assertThat(identity.stdout()).isEqualTo(live.stdout());
        var keysRun = HostCommandRunner.runGitIdentity(
                List.of(nodePath(), "-p", "Object.keys(process.env).sort().join(',')"), input);
        assertThat(keysRun.exitCode()).isZero();
        var allowedKeys = Set.of("path", "home", "systemroot");
        for (String key : new String(keysRun.stdout(), StandardCharsets.UTF_8).trim().split(",")) {
            // CoreFoundation adds this key even to a child started with an empty environment.
            if (System.getProperty("os.name").startsWith("Mac") && key.equals("__CF_USER_TEXT_ENCODING")) {
                continue;
            }
            assertThat(allowedKeys.contains(key.toLowerCase(Locale.ROOT))).as("env key %s", key).isTrue();
        }
    }

    @Test
    void gitIdentityTimeoutStopsWorkerAndBothGitProcesses() throws Exception {
        Path git = Files.writeString(temp.resolve("git.cjs"), "setTimeout(() => {}, 30000)");
        Path worker = Files.writeString(temp.resolve("worker.cjs"), """
                const {spawn} = require('node:child_process');
                const git = () => spawn(process.execPath, [process.argv[2]]).pid;
                require('node:fs').writeFileSync(process.argv[3], [process.pid, git(), git()].join('\\n'));
                """);
        Path pids = temp.resolve("pids");
        var command = List.of(nodePath(), worker.toString(), git.toString(), pids.toString());
        assertThatThrownBy(() -> HostCommandRunner.runGitIdentity(command, new byte[0]))
                .isInstanceOf(RuntimeBrokerException.class);
        var processes = Files.readAllLines(pids).stream().map(Long::parseLong)
                .flatMap(pid -> ProcessHandle.of(pid).stream()).toList();
        try {
            for (int i = 0; i < 50 && processes.stream().anyMatch(ProcessHandle::isAlive); i++) {
                Thread.sleep(20);
            }
            assertThat(processes).filteredOn(ProcessHandle::isAlive).isEmpty();
        } finally {
            processes.forEach(ProcessHandle::destroyForcibly);
        }
    }

    private static String nodePath() {
        var result = HostCommandRunner.run(List.of(System.getProperty("node.executable", "node"),
                "-p", "process.execPath"), new byte[]{'\n'}, Duration.ofSeconds(5));
        assertThat(result.exitCode()).isZero();
        return new String(result.stdout(), java.nio.charset.StandardCharsets.UTF_8).strip();
    }
}
