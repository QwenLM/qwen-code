package com.alibaba.qwen.code.runtimebroker.provisioning.ssh;

import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.host.HostCommandRunner;
import com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ForkJoinPool;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@DisabledOnOs(OS.WINDOWS)
class SshConnectionManagerTest {
    @TempDir
    Path controlDirectory;
    private static final SshRuntimeNode NODE = new SshRuntimeNode("linux", "Linux", "worker-linux", "/opt/node",
            "/opt/qwen's cli/cli.js", "/var/tmp/qwen", List.of("/workspace"), 34561);

    @Test
    void gitProbeTransportFailureIsRetryableAndStopsBeforeDispatch() {
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            if (input.length == 0) {
                return success();
            }
            assertTrue(command.getLast().endsWith(" --help"));
            return new HostCommandRunner.Result(255, new byte[0]);
        })) {
            var failure = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, Map.of("git", Map.of("protocolVersion", 1, "operation", "status"))));
            assertEquals(502, failure.getStatusCode());
            assertEquals("workspace_git_unavailable", failure.getCode());
            assertTrue(failure.isRetryable());
        }
    }

    @Test
    void gitRequiresItsOwnHandshakeAndBoundsTheRemoteExchange() {
        var enabled = new AtomicBoolean();
        var calls = new AtomicInteger();
        var runner = new SshConnectionManager.CommandRunner() {
            public HostCommandRunner.Result run(List<String> command, byte[] input, Duration timeout) {
                if (input.length == 0) {
                    return success();
                }
                assertTrue(command.getLast().endsWith(" --help"));
                return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1,
                        "capabilities", Map.of(enabled.get() ? "workspaceGit" : "workspaceGitHub", 1))));
            }

            public HostCommandRunner.Result run(List<String> command, byte[] input, Duration timeout, int limit) {
                assertEquals(Duration.ofSeconds(30), timeout);
                assertEquals(2097152, limit);
                assertTrue(command.getLast().endsWith(" managed-runtime-bootstrap"));
                assertFalse(JsonCodec.parseObject(input, "git").containsKey("auth"));
                if (calls.incrementAndGet() == 1) {
                    return new HostCommandRunner.Result(0, new byte[limit + 1]);
                }
                return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1,
                        "ok", true, "result", Map.of("qwenVersion", "test", "git", Map.of("protocolVersion", 1)))));
            }
        };
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            Map<String, Object> request = Map.of("git", Map.of("protocolVersion", 1, "operation", "status"));
            assertThrows(IllegalArgumentException.class, () -> manager.bootstrap(NODE,
                    Map.of("git", Map.of("protocolVersion", 1, "operation", "diffFile", "path", "a".repeat(65536)))));
            var unsupported = assertThrows(RuntimeBrokerException.class, () -> manager.bootstrap(NODE, request));
            assertEquals("workspace_files_unsupported", unsupported.getCode());
            assertEquals(409, unsupported.getStatusCode());
            assertFalse(unsupported.isRetryable());
            assertEquals(0, calls.get());
            Map<String, Object> discovery = Map.of("git", Map.of("protocolVersion", 1, "operation", "capabilities"));
            var discoveryRefused = assertThrows(RuntimeBrokerException.class, () -> manager.bootstrap(NODE, discovery));
            assertEquals("workspace_files_unsupported", discoveryRefused.getCode());
            assertEquals(409, discoveryRefused.getStatusCode());
            assertFalse(discoveryRefused.isRetryable());
            enabled.set(true);
            assertEquals(Map.of("workspaceGit", 1), manager.bootstrap(NODE, discovery));
            assertEquals(0, calls.get());
            assertEquals("workspace_git_unavailable", assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, request)).getCode());
            assertEquals("test", manager.bootstrap(NODE, request).get("qwenVersion"));
            var withExtra = manager.bootstrap(NODE, Map.of("git", Map.of(
                    "protocolVersion", 1, "operation", "capabilities", "extra", true)));
            assertEquals("test", withExtra.get("qwenVersion"));
            assertEquals(3, calls.get());
        }
    }

    @Test
    void adoptsPersistedForwardsAndRetiresTheOriginalPortWithoutResolvingItAgain() {
        var commands = new ArrayList<List<String>>();
        var runner = survivingMaster(commands);
        var first = new RuntimeLease("a", URI.create("http://127.0.0.1:41234"), "a", "a", 1);
        var peer = new RuntimeLease("b", URI.create("http://127.0.0.1:41235"), "b", "b", 1);
        URI original;
        URI peerOriginal;
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            manager.register(first, NODE);
            manager.register(peer, NODE);
            original = manager.resolveEndpoint(first);
            peerOriginal = manager.resolveEndpoint(peer);
        }
        try (var adopted = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            adopted.register(first, NODE);
            adopted.register(peer, NODE);
            adopted.forget(first);
            assertEquals(peerOriginal, adopted.resolveEndpoint(peer));
            assertEquals(2, commands.stream().filter(command -> command.contains("forward")).count());
            assertEquals(1, commands.stream().filter(command -> command.contains("-N")).count());
            var cancel = commands.stream().filter(command -> command.contains("cancel")).toList();
            assertEquals(1, cancel.size());
            assertTrue(cancel.getFirst().contains("127.0.0.1:" + original.getPort() + ":127.0.0.1:41234"));
            assertThrows(RuntimeBrokerException.class, () -> adopted.resolveEndpoint(first));
        }
    }

    @Test
    void persistsIntentBeforeForwardingAndReconcilesALostReplyAfterAdoption() throws Exception {
        var commands = new ArrayList<List<String>>();
        var delegate = survivingMaster(commands);
        var loseReply = new AtomicBoolean(true);
        var oldPort = new AtomicReference<String>();
        SshConnectionManager.CommandRunner runner = (command, input, timeout) -> {
            var result = delegate.run(command, input, timeout);
            if (command.contains("forward") && loseReply.getAndSet(false)) {
                oldPort.set(command.get(command.indexOf("-L") + 1));
                try {
                    assertTrue(Files.readString(inventory()).contains("\"ready\":false"));
                } catch (java.io.IOException failure) {
                    throw new AssertionError(failure);
                }
                throw new RuntimeBrokerException(503, "ssh_runtime_unavailable", "Reply lost", true);
            }
            return result;
        };
        var lease = new RuntimeLease("a", URI.create("http://127.0.0.1:41234"), "a", "a", 1);
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            manager.register(lease, NODE);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(lease));
        }
        try (var adopted = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            adopted.register(lease, NODE);
            adopted.resolveEndpoint(lease);
            var forwards = commands.stream().filter(command -> command.contains("forward") || command.contains("cancel")).toList();
            assertEquals(List.of("forward", "cancel", "forward"), forwards.stream()
                    .map(command -> command.get(command.indexOf("-O") + 1)).toList());
            assertTrue(forwards.get(1).contains(oldPort.get()));
            assertTrue(Files.readString(inventory()).contains("\"ready\":true"));
            adopted.forget(lease);
            assertTrue(Files.readString(inventory()).contains("\"forwards\":[]"));
        }
    }

    @Test
    void corruptInventoryRefusesLiveMasterAdoptionWithoutCreatingMoreListeners() throws Exception {
        var commands = new ArrayList<List<String>>();
        var runner = survivingMaster(commands);
        var lease = new RuntimeLease("a", URI.create("http://127.0.0.1:41234"), "a", "a", 1);
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            manager.register(lease, NODE);
            manager.resolveEndpoint(lease);
        }
        Files.writeString(inventory(), "{}");
        try (var adopted = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            adopted.register(lease, NODE);
            assertEquals("ssh_runtime_identity_conflict", assertThrows(RuntimeBrokerException.class,
                    () -> adopted.resolveEndpoint(lease)).getCode());
            assertEquals(1, commands.stream().filter(command -> command.contains("forward")).count());
        }
    }

    private Path inventory() throws java.io.IOException {
        try (var files = Files.list(controlDirectory)) {
            return files.filter(file -> file.getFileName().toString().endsWith(".forwards.json")).findFirst().orElseThrow();
        }
    }

    private static SshConnectionManager.CommandRunner survivingMaster(List<List<String>> commands) {
        return (command, input, timeout) -> {
            commands.add(command);
            if (command.contains("-N")) {
                try {
                    Files.createFile(Path.of(command.get(command.indexOf("-S") + 1)),
                            PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
                } catch (java.io.IOException failure) {
                    throw new AssertionError(failure);
                }
            }
            return command.contains("exit") ? new HostCommandRunner.Result(255, new byte[0]) : success();
        };
    }

    @Test
    void admitsOneControllerAndRejectsConfigurationDriftBeforeTouchingSsh() {
        Path shared = controlDirectory.resolve("stable");
        URI endpoint = URI.create("http://127.0.0.1:8080");
        SshConnectionManager.CommandRunner runner = (command, input, timeout) -> input.length == 0 ? success()
                : new HostCommandRunner.Result(0,
                        JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        try (var first = new SshConnectionManager(endpoint, shared, runner)) {
            first.bootstrap(NODE, Map.of("operation", "probe"));
            var busy = assertThrows(RuntimeBrokerException.class, () -> new SshConnectionManager(endpoint, shared, runner));
            assertEquals("ssh_runtime_controller_busy", busy.getCode());
        }
        var calls = new AtomicInteger();
        for (var changed : List.of(
                new SshRuntimeNode(NODE.nodeId(), NODE.displayName(), "another-host", NODE.nodeExecutable(),
                        NODE.qwenEntry(), NODE.stateDirectory(), NODE.allowedRoots(), NODE.publicationPort()),
                new SshRuntimeNode(NODE.nodeId(), NODE.displayName(), NODE.sshHost(), NODE.nodeExecutable(),
                        NODE.qwenEntry(), "/another-state-directory", NODE.allowedRoots(), NODE.publicationPort()))) {
            try (var restarted = new SshConnectionManager(endpoint, shared, (command, input, timeout) -> {
                calls.incrementAndGet();
                return success();
            })) {
                assertThrows(RuntimeBrokerException.class, () -> restarted.bootstrap(changed, Map.of("operation", "probe")));
                assertEquals(0, calls.get(), "Configuration drift must not touch an unknown master");
            }
        }
    }

    @Test
    void closeRetainsControllerOwnershipUntilTheInFlightBootstrapFinishes() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        Path shared = controlDirectory.resolve("closing");
        URI endpoint = URI.create("http://127.0.0.1:8080");
        SshConnectionManager.CommandRunner runner = (command, input, timeout) -> {
            if (input.length == 0) {
                return success();
            }
            entered.countDown();
            try {
                if (!release.await(3, TimeUnit.SECONDS)) {
                    throw new AssertionError("Bootstrap was not released");
                }
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new AssertionError(error);
            }
            return new HostCommandRunner.Result(0,
                    JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        };
        try (var manager = new SshConnectionManager(endpoint, shared, runner);
                var executor = Executors.newFixedThreadPool(2)) {
            var bootstrap = executor.submit(() -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            assertTrue(entered.await(1, TimeUnit.SECONDS));
            var closing = executor.submit(manager::close);
            try {
                assertThrows(TimeoutException.class, () -> closing.get(100, TimeUnit.MILLISECONDS));
                var busy = assertThrows(RuntimeBrokerException.class,
                        () -> new SshConnectionManager(endpoint, shared, runner));
                assertEquals("ssh_runtime_controller_busy", busy.getCode());
            } finally {
                release.countDown();
            }
            bootstrap.get(1, TimeUnit.SECONDS);
            closing.get(1, TimeUnit.SECONDS);
        }
        try (var restarted = new SshConnectionManager(endpoint, shared, runner)) {
            assertEquals(Map.of(), restarted.bootstrap(NODE, Map.of("operation", "probe")));
        }
    }

    @Test
    void aDetachedControlProcessCannotKeepAJavaStdoutPipeOpen() {
        var result = HostCommandRunner.run(List.of("/bin/sh", "-c", "sleep 2 &"),
                new byte[0], Duration.ofSeconds(5));
        assertEquals(0, result.exitCode());
        assertEquals(0, result.stdout().length);
    }

    @Test
    void writesStdinWhenTheCommonPoolHasOnlyOneFreeWorker() throws Exception {
        Process probe = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-Djava.util.concurrent.ForkJoinPool.common.parallelism=2", "-cp", System.getProperty("java.class.path"),
                StdinProbe.class.getName()).redirectErrorStream(true).start();
        try {
            assertTrue(probe.waitFor(5, TimeUnit.SECONDS));
            assertEquals(0, probe.exitValue(), new String(probe.getInputStream().readAllBytes(), StandardCharsets.UTF_8));
        } finally {
            if (probe.isAlive()) {
                probe.destroyForcibly();
            }
        }
    }

    public static final class StdinProbe {
        public static void main(String[] arguments) throws Exception {
            var entered = new CountDownLatch(1);
            var release = new CountDownLatch(1);
            var blocker = ForkJoinPool.commonPool().submit(() -> {
                entered.countDown();
                try {
                    release.await();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            });
            try {
                if (!entered.await(1, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("Common pool blocker did not start");
                }
                byte[] input = "workspace upload".getBytes(StandardCharsets.UTF_8);
                var result = HostCommandRunner.run(List.of("/bin/cat"), input, Duration.ofSeconds(2));
                if (result.exitCode() != 0 || !Arrays.equals(input, result.stdout())) {
                    throw new IllegalStateException("Command did not receive its stdin");
                }
            } finally {
                release.countDown();
                blocker.get(1, TimeUnit.SECONDS);
            }
        }
    }

    @Test
    void keepsCredentialsInStdinAndQuotesOnlyTrustedRemoteEntryPaths() {
        var commands = new ArrayList<List<String>>();
        var payload = new AtomicReference<byte[]>();
        try (var manager = manager(URI.create("http://127.0.0.1:8080/tool-publications"),
                (command, input, timeout) -> {
                    commands.add(command);
                    if (input.length == 0) {
                        return success();
                    }
                    payload.set(input);
                    return new HostCommandRunner.Result(0,
                            JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of("platform", "linux"))));
                })) {
            var request = Map.<String, Object>of("protocolVersion", 1, "operation", "probe", "nodeId", NODE.nodeId(),
                    "stateDirectory", NODE.stateDirectory(), "token", "secret-credential");
            assertEquals("linux", manager.bootstrap(NODE, request).get("platform"));
            assertEquals("secret-credential", JsonCodec.parseObject(payload.get(), "payload").get("token"));
            var ssh = commands.getLast();
            assertTrue(ssh.contains("StrictHostKeyChecking=yes"));
            assertTrue(ssh.contains("BatchMode=yes"));
            assertTrue(ssh.contains("ForwardAgent=no"));
            assertFalse(String.join(" ", ssh).contains("secret-credential"));
            assertEquals("'/opt/node' '/opt/qwen'\\''s cli/cli.js' managed-runtime-bootstrap", ssh.getLast());
            assertTrue(commands.getFirst().contains("127.0.0.1:34561:127.0.0.1:8080"));
            assertEquals(URI.create("http://127.0.0.1:34561/tool-publications"), manager.publicationEndpoint(NODE));
        }
        assertTrue(commands.getLast().contains("exit"));
        assertFalse(commands.getLast().contains("stop"), "Broker close only closes its own SSH connection");
    }

    @Test
    void reconnectsTunnelsWithoutChangingLeaseIdentityOrLaunchingAWorker() {
        var commands = new ArrayList<List<String>>();
        var broken = new AtomicBoolean();
        var remote = URI.create("http://127.0.0.1:41234/");
        var lease = new RuntimeLease("runtime", remote, "token", "lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> {
                    commands.add(command);
                    return command.contains("check") && broken.getAndSet(false)
                            ? new HostCommandRunner.Result(255, new byte[0]) : success();
                })) {
            manager.register(lease, NODE);
            URI first = manager.resolveEndpoint(lease);
            assertEquals("127.0.0.1", first.getHost());
            assertEquals(first, manager.resolveEndpoint(lease));
            assertEquals(1, commands.stream().filter(command -> command.contains("forward")).count());
            broken.set(true);
            manager.resolveEndpoint(lease);
            assertEquals(2, commands.stream().filter(command -> command.contains("forward")).count());
            assertEquals(2, commands.stream().filter(command -> command.contains("-N")).count());
            assertEquals(remote, lease.getEndpoint());
            assertTrue(commands.stream().noneMatch(command -> command.stream()
                    .anyMatch(argument -> argument.contains("managed-runtime-bootstrap"))));
        }
    }

    @Test
    void routesTwoNodesWithTheSameRemotePortIndependently() {
        var commands = new ArrayList<List<String>>();
        var second = new SshRuntimeNode("mac", "Mac", "worker-mac", "/opt/node", "/opt/qwen.js",
                "/var/tmp/qwen", List.of("/workspace"), 34562);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> {
                    commands.add(command);
                    return success();
                })) {
            var firstLease = new RuntimeLease("runtime-a", URI.create("http://127.0.0.1:41234"), "a", "a", 1);
            var secondLease = new RuntimeLease("runtime-b", URI.create("http://127.0.0.1:41234"), "b", "b", 1);
            manager.register(firstLease, NODE);
            manager.register(secondLease, second);
            manager.resolveEndpoint(firstLease);
            manager.resolveEndpoint(secondLease);
            assertEquals(List.of("worker-linux", "worker-mac"), commands.stream()
                    .filter(command -> command.contains("forward")).map(List::getLast).toList());
            assertThrows(RuntimeBrokerException.class, () -> manager.register(firstLease, second));
        }
    }

    @Test
    void refusesEveryUnknownLeaseAndDirectsOnlyExplicitlyRegisteredLocalLeases() {
        var lease = new RuntimeLease("unknown", URI.create("http://127.0.0.1:41234"), "token", "lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> { throw new AssertionError("No SSH command expected"); })) {
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(lease));
            manager.registerDirect(lease);
            assertEquals(lease.getEndpoint(), manager.resolveEndpoint(lease));
            assertThrows(RuntimeBrokerException.class, () -> manager.register(lease, NODE));
        }
    }

    @Test
    void aBlockedBootstrapDoesNotBlockRuntimeTrafficOnTheSameNode() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var lease = new RuntimeLease("runtime", URI.create("http://127.0.0.1:41234"), "token", "lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            if (input.length == 0) {
                return success();
            }
            entered.countDown();
            try {
                if (!release.await(3, TimeUnit.SECONDS)) {
                    throw new AssertionError("Bootstrap was not released");
                }
            } catch (InterruptedException failure) {
                Thread.currentThread().interrupt();
                throw new AssertionError(failure);
            }
            return new HostCommandRunner.Result(0,
                    JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        }); var executor = Executors.newFixedThreadPool(2)) {
            manager.register(lease, NODE);
            URI forwarded = manager.resolveEndpoint(lease);
            var bootstrap = executor.submit(() -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            assertTrue(entered.await(1, TimeUnit.SECONDS));
            try {
                assertEquals(forwarded, executor.submit(() -> manager.resolveEndpoint(lease)).get(1, TimeUnit.SECONDS));
            } finally {
                release.countDown();
            }
            bootstrap.get(1, TimeUnit.SECONDS);
        }
    }

    @Test
    void forgetCancelsOnlyTheLastRouteUsingAForwardAndRemovesDirectLeases() {
        var commands = new ArrayList<List<String>>();
        var endpoint = URI.create("http://127.0.0.1:41234");
        var first = new RuntimeLease("first", endpoint, "first-token", "first-lease", 1);
        var second = new RuntimeLease("second", endpoint, "second-token", "second-lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            commands.add(command);
            return success();
        })) {
            manager.register(first, NODE);
            manager.register(second, NODE);
            URI forwarded = manager.resolveEndpoint(first);
            assertEquals(forwarded, manager.resolveEndpoint(second));
            manager.forget(first);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(first));
            assertEquals(forwarded, manager.resolveEndpoint(second));
            assertEquals(0, commands.stream().filter(command -> command.contains("cancel")).count());
            manager.forget(second);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(second));
            var cancellation = commands.stream().filter(command -> command.contains("cancel")).toList();
            assertEquals(1, cancellation.size());
            assertTrue(cancellation.getFirst().contains("127.0.0.1:" + forwarded.getPort() + ":127.0.0.1:41234"));
            manager.forget(second);
            assertEquals(1, commands.stream().filter(command -> command.contains("cancel")).count());
            manager.registerDirect(first);
            manager.forget(first);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(first));
        }
    }

    @Test
    void failedCancellationRetainsTheForwardUntilItsListenerIsGone() throws Exception {
        var listener = new AtomicReference<java.net.ServerSocket>();
        var commands = new ArrayList<List<String>>();
        var lease = new RuntimeLease("runtime", URI.create("http://127.0.0.1:41234"), "token", "lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            commands.add(command);
            if (command.contains("forward")) {
                String forward = command.get(command.indexOf("-L") + 1);
                try {
                    listener.set(new java.net.ServerSocket(Integer.parseInt(forward.split(":")[1]), 1,
                            java.net.InetAddress.getByName("127.0.0.1")));
                } catch (java.io.IOException failure) {
                    throw new AssertionError(failure);
                }
            }
            return command.contains("cancel") ? new HostCommandRunner.Result(255, new byte[0]) : success();
        })) {
            manager.register(lease, NODE);
            URI forwarded = manager.resolveEndpoint(lease);
            try (var bound = listener.get()) {
                assertThrows(RuntimeBrokerException.class, () -> manager.forget(lease));
                assertEquals(forwarded, manager.resolveEndpoint(lease));
            }
            manager.forget(lease);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(lease));
            assertEquals(2, commands.stream().filter(command -> command.contains("cancel")).count());
        }
    }

    @Test
    void anUnresponsiveNodeDoesNotHoldTheConnectionLockForAnotherNode() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var second = new SshRuntimeNode("mac", "Mac", "worker-mac", "/opt/node", "/opt/qwen.js",
                "/var/tmp/qwen", List.of("/workspace"), 34562);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> {
                    if (command.contains("-N") && command.contains(NODE.sshHost())) {
                        entered.countDown();
                        try {
                            if (!release.await(3, TimeUnit.SECONDS)) {
                                throw new AssertionError("Second node was blocked behind first node");
                            }
                        } catch (InterruptedException error) {
                            Thread.currentThread().interrupt();
                            throw new AssertionError(error);
                        }
                    }
                    return input.length == 0 ? success() : new HostCommandRunner.Result(0,
                            JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
                }); var executor = Executors.newFixedThreadPool(2)) {
            var slow = executor.submit(() -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            assertTrue(entered.await(1, TimeUnit.SECONDS));
            try {
                executor.submit(() -> manager.bootstrap(second, Map.of("operation", "probe"))).get(1, TimeUnit.SECONDS);
            } finally {
                release.countDown();
            }
            slow.get(1, TimeUnit.SECONDS);
        }
    }

    @Test
    void boundsBootstrapOutputAndPreservesOnlyKnownSanitizedErrors() {
        for (byte[] output : List.of(new byte[65537], "not json".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                JsonCodec.encode(Map.of("protocolVersion", 2, "ok", true, "result", Map.of())))) {
            try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                    (command, input, timeout) -> input.length == 0 ? success()
                            : new HostCommandRunner.Result(0, output))) {
                assertThrows(RuntimeBrokerException.class, () -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            }
        }
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> input.length == 0 ? success()
                        : new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1, "ok", false,
                                "error", Map.of("code", "ssh_runtime_directory_conflict", "message", "secret", "retryable", false)))))) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            assertEquals("ssh_runtime_directory_conflict", failure.getCode());
            assertFalse(failure.isRetryable());
            assertFalse(failure.getMessage().contains("secret"));
        }
    }

    @Test
    void distinguishesFailuresAfterDispatchFromPreDispatchFailures() {
        var request = Map.<String, Object>of("protocolVersion", 1, "operation", "probe");
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> input.length == 0 ? success()
                        : new HostCommandRunner.Result(255, new byte[0]))) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, request));
            assertEquals("ssh_runtime_outcome_unknown", failure.getCode());
        }
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> {
                    if (input.length == 0) {
                        return success();
                    }
                    throw new RuntimeBrokerException(503, "ssh_runtime_unavailable", "timeout", true);
                })) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, request));
            assertEquals("ssh_runtime_outcome_unknown", failure.getCode());
        }
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> input.length == 0 ? success()
                        : new HostCommandRunner.Result(0, "not json".getBytes(java.nio.charset.StandardCharsets.UTF_8)))) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, request));
            assertEquals("ssh_runtime_outcome_unknown", failure.getCode());
        }
        // Pre-dispatch failures keep their own code: the remote side never saw
        // the request.
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> {
                    throw new RuntimeBrokerException(503, "ssh_runtime_unavailable", "control failed", true);
                })) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, request));
            assertEquals("ssh_runtime_unavailable", failure.getCode());
        }
    }

    @Test
    void resolveEndpointEmitsAdapterBoundarySpanForNewForwardReuseDirectAndConflict() {
        SpanRecorder recorder = new SpanRecorder();
        var forwardedLease = new RuntimeLease("runtime-1", URI.create("http://127.0.0.1:41234"), "token-1", "lease-1", 1);
        var directLease = new RuntimeLease("runtime-2", URI.create("http://127.0.0.1:41235"), "token-2", "lease-2", 1);
        var unknownLease = new RuntimeLease("runtime-3", URI.create("http://127.0.0.1:41236"), "token-3", "lease-3", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> success())) {
            manager.configureTracer(recorder.tracer);
            manager.register(forwardedLease, NODE);
            manager.registerDirect(directLease);

            String parentSpanId = recorder.tracer.spanBuilder("managed_agent.runtime.worker_call").call(span -> {
                manager.resolveEndpoint(forwardedLease);
                manager.resolveEndpoint(forwardedLease);
                manager.resolveEndpoint(directLease);
                assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(unknownLease));
                return span.traceContext().orElseThrow().spanId();
            });

            List<SpanData> sshSpans = recorder.spans("managed_agent.runtime.ssh.resolve_endpoint");
            assertEquals(4, sshSpans.size());
            for (SpanData span : sshSpans) {
                assertEquals(parentSpanId, span.getParentSpanId());
                span.getAttributes().forEach((key, value) -> {
                    assertFalse(String.valueOf(value).contains(NODE.sshHost()));
                    assertFalse(String.valueOf(value).contains("127.0.0.1"));
                    assertFalse(String.valueOf(value).contains("token-"));
                });
            }

            SpanData firstForward = sshSpans.get(0);
            assertEquals("forwarded", SpanRecorder.attribute(firstForward, "managed_agent.runtime.ssh.route_kind"));
            assertEquals(Boolean.FALSE, SpanRecorder.booleanAttribute(firstForward, "managed_agent.runtime.ssh.forward_reused"));
            assertTrue(SpanRecorder.longAttribute(firstForward, "managed_agent.runtime.ssh.connection_ms") >= 0L);
            assertTrue(SpanRecorder.longAttribute(firstForward, "managed_agent.runtime.ssh.forward_ms") >= 0L);

            SpanData reusedForward = sshSpans.get(1);
            assertEquals("forwarded", SpanRecorder.attribute(reusedForward, "managed_agent.runtime.ssh.route_kind"));
            assertEquals(Boolean.TRUE, SpanRecorder.booleanAttribute(reusedForward, "managed_agent.runtime.ssh.forward_reused"));
            assertTrue(SpanRecorder.longAttribute(reusedForward, "managed_agent.runtime.ssh.connection_ms") >= 0L);
            assertEquals(null, SpanRecorder.longAttribute(reusedForward, "managed_agent.runtime.ssh.forward_ms"));

            SpanData direct = sshSpans.get(2);
            assertEquals("direct", SpanRecorder.attribute(direct, "managed_agent.runtime.ssh.route_kind"));
            assertEquals(null, SpanRecorder.booleanAttribute(direct, "managed_agent.runtime.ssh.forward_reused"));
            assertEquals(null, SpanRecorder.longAttribute(direct, "managed_agent.runtime.ssh.connection_ms"));
            assertEquals(null, SpanRecorder.longAttribute(direct, "managed_agent.runtime.ssh.forward_ms"));

            SpanData conflict = sshSpans.get(3);
            assertEquals(StatusCode.ERROR, conflict.getStatus().getStatusCode());
            assertEquals("", conflict.getStatus().getDescription());
            assertEquals("RuntimeBrokerException", SpanRecorder.attribute(conflict, "error.type"));
            assertEquals(null, SpanRecorder.attribute(conflict, "managed_agent.runtime.ssh.route_kind"));
        }
    }

    @Test
    void inPlaceRemoteCliRollbackOnLiveConnectionStillRejectsReadAsUnsupported() {
        AtomicInteger helpCalls = new AtomicInteger();
        AtomicInteger fileDispatches = new AtomicInteger();
        AtomicBoolean filesSupported = new AtomicBoolean(true);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            if (command.contains("-N") || command.contains("check") || command.contains("exit")) {
                return success();
            }
            String remote = command.getLast();
            if (remote.endsWith(" --help")) {
                helpCalls.incrementAndGet();
                String output = filesSupported.get()
                        ? "{\"protocolVersion\":1,\"capabilities\":{\"workspaceFiles\":1}}"
                        : "Usage: qwen [options]";
                return new HostCommandRunner.Result(0, output.getBytes(StandardCharsets.UTF_8));
            }
            fileDispatches.incrementAndGet();
            if (!filesSupported.get()) {
                return new HostCommandRunner.Result(0, "Usage: qwen [options]".getBytes(StandardCharsets.UTF_8));
            }
            return new HostCommandRunner.Result(0,
                    JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of("ok", true))));
        })) {
            Map<String, Object> queryRequest = Map.of("operation", "probe", "files", Map.of("operation", "query"));
            Map<String, Object> readRequest = Map.of("operation", "probe", "files", Map.of("operation", "read"));

            manager.bootstrap(NODE, queryRequest);
            assertEquals(1, helpCalls.get());
            assertEquals(1, fileDispatches.get());

            // Roll back the remote CLI in-place at the same path on the same live SSH control socket.
            filesSupported.set(false);
            RuntimeBrokerException rollbackDenied = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, readRequest));
            assertEquals(409, rollbackDenied.getStatusCode());
            assertEquals("workspace_files_unsupported", rollbackDenied.getCode(),
                    "First read after in-place rollback must fail closed with 409 before sending the file request");
            assertEquals(2, helpCalls.get());
            assertEquals(1, fileDispatches.get(),
                    "Rolled-back CLI must be rejected before invoking the file read command");
        }
    }

    @Test
    void inPlaceRemoteCliRollbackOnLiveConnectionStillRejectsUploadAsUnsupported() {
        AtomicInteger helpCalls = new AtomicInteger();
        AtomicInteger uploadDispatches = new AtomicInteger();
        AtomicBoolean uploadSupported = new AtomicBoolean(true);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            if (command.contains("-N") || command.contains("check") || command.contains("exit")) {
                return success();
            }
            String remote = command.getLast();
            if (remote.endsWith(" --help")) {
                helpCalls.incrementAndGet();
                String caps = uploadSupported.get()
                        ? "{\"protocolVersion\":1,\"capabilities\":{\"workspaceFiles\":1,\"workspaceFileUpload\":1}}"
                        : "{\"protocolVersion\":1,\"capabilities\":{\"workspaceFiles\":1}}";
                return new HostCommandRunner.Result(0, caps.getBytes(StandardCharsets.UTF_8));
            }
            uploadDispatches.incrementAndGet();
            if (!uploadSupported.get()) {
                return new HostCommandRunner.Result(2, "unknown flag --workspace-file-upload".getBytes(StandardCharsets.UTF_8));
            }
            return new HostCommandRunner.Result(0,
                    JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of("ok", true))));
        })) {
            Map<String, Object> readRequest = Map.of("operation", "probe", "files", Map.of("operation", "list"));
            Map<String, Object> uploadRequest = Map.of("operation", "probe", "files", Map.of("operation", "upload"));

            manager.bootstrap(NODE, readRequest);
            manager.upload(NODE, uploadRequest);
            assertEquals(2, helpCalls.get());
            assertEquals(2, uploadDispatches.get());

            // Roll back the remote CLI in-place at the same path on the same live SSH control socket.
            uploadSupported.set(false);
            RuntimeBrokerException rollbackDenied = assertThrows(RuntimeBrokerException.class,
                    () -> manager.upload(NODE, uploadRequest));
            assertEquals(409, rollbackDenied.getStatusCode());
            assertEquals("workspace_files_unsupported", rollbackDenied.getCode(),
                    "In-place rollback must fail closed with workspace_files_unsupported, not ssh_runtime_unavailable");
            assertEquals(3, helpCalls.get());
            assertEquals(2, uploadDispatches.get(),
                    "Rolled-back CLI must be rejected before invoking --workspace-file-upload");
        }
    }

    @Test
    void savesRequireTheirOwnRemoteCapabilityAndUseTheUploadChannel() {
        AtomicBoolean supported = new AtomicBoolean();
        List<String> dispatched = new ArrayList<>();
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            if (command.contains("-N") || command.contains("check") || command.contains("exit")) {
                return success();
            }
            if (command.getLast().endsWith(" --help")) {
                return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1, "capabilities",
                        Map.of("workspaceFileUpload", 1, "workspaceFileSave", supported.get() ? 1 : 0))));
            }
            assertTrue(command.getLast().endsWith(" --workspace-file-upload"));
            var files = (Map<?, ?>) JsonCodec.parseObject(input, "save request").get("files");
            dispatched.add((String) files.get("operation"));
            return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        })) {
            for (String operation : List.of("save", "save-status")) {
                var request = Map.<String, Object>of("operation", "probe", "files", Map.of("operation", operation));
                supported.set(false);
                assertEquals("workspace_files_unsupported", assertThrows(RuntimeBrokerException.class, () -> manager.upload(NODE, request)).getCode());
                supported.set(true);
                manager.upload(NODE, request);
            }
            assertEquals(List.of("save", "save-status"), dispatched);
        }
    }

    @Test
    void propagatesWorktreeErrorCodesFromBootstrap() throws Exception {
        URI endpoint = URI.create("http://127.0.0.1:8080");
        try (var manager = manager(endpoint, (command, input, timeout) -> {
            if (input.length == 0) {
                return success();
            }
            return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of(
                    "protocolVersion", 1,
                    "ok", false,
                    "error", Map.of("code", "worktree_index_flags", "retryable", false))));
        })) {
            RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, Map.of("operation", "worktree-cleanup")));
            assertEquals(409, error.getStatusCode());
            assertEquals("worktree_index_flags", error.getCode());
        }
    }

    @Test
    void githubBootstrapRequiresCapabilityAndAllowsResponsesAbove64KiB() {
        AtomicBoolean supported = new AtomicBoolean();
        AtomicInteger dispatches = new AtomicInteger();
        List<Integer> githubResponseLimits = new ArrayList<>();
        String largeTitle = "t".repeat(70_000);
        SshConnectionManager.CommandRunner runner = new SshConnectionManager.CommandRunner() {
            @Override
            public HostCommandRunner.Result run(List<String> command, byte[] input, Duration timeout) {
                if (command.contains("-N") || command.contains("check") || command.contains("exit")) {
                    return success();
                }
                if (command.getLast().endsWith(" --help")) {
                    return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1, "capabilities",
                            Map.of("workspaceFiles", 1, "workspaceGitHub", supported.get() ? 1 : 0))));
                }
                dispatches.incrementAndGet();
                assertEquals(Duration.ofSeconds(30), timeout);
                return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of(
                        "protocolVersion", 1,
                        "ok", true,
                        "result", Map.of("github", Map.of("kind", "ok", "title", largeTitle)))));
            }

            @Override
            public HostCommandRunner.Result run(List<String> command, byte[] input, Duration timeout, int maxOutputBytes) {
                githubResponseLimits.add(maxOutputBytes);
                HostCommandRunner.Result result = run(command, input, timeout);
                if (result.exitCode() == 0 && result.stdout().length > maxOutputBytes) {
                    return new HostCommandRunner.Result(
                            result.exitCode(), Arrays.copyOf(result.stdout(), maxOutputBytes));
                }
                return result;
            }
        };
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), runner)) {
            var request = Map.<String, Object>of(
                    "operation", "probe",
                    "github", Map.of("protocolVersion", 1, "operation", "list"));
            supported.set(false);
            assertEquals("workspace_files_unsupported",
                    assertThrows(RuntimeBrokerException.class, () -> manager.bootstrap(NODE, request)).getCode());
            assertEquals(0, dispatches.get());
            supported.set(true);
            var response = manager.bootstrap(NODE, request);
            assertEquals(1, dispatches.get());
            assertEquals(largeTitle, ((Map<?, ?>) response.get("github")).get("title"));
            assertTrue(WorkspaceFileProcess.MAX_GITHUB_RESPONSE_BYTES > 64 * 1024);
            assertEquals(List.of(WorkspaceFileProcess.MAX_GITHUB_RESPONSE_BYTES), githubResponseLimits);
        }
    }

    private static HostCommandRunner.Result success() {
        return new HostCommandRunner.Result(0, new byte[0]);
    }

    private SshConnectionManager manager(URI endpoint, SshConnectionManager.CommandRunner runner) {
        return new SshConnectionManager(endpoint, controlDirectory.resolve(java.util.UUID.randomUUID().toString()), runner);
    }
}
