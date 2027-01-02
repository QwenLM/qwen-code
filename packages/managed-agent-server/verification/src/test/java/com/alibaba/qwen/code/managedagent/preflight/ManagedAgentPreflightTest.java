package com.alibaba.qwen.code.managedagent.preflight;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.mock.env.MockEnvironment;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeFalse;

class ManagedAgentPreflightTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);

    @Test
    void acceptsOnlyLowercaseSha256Digests() {
        assertTrue(ManagedAgentPreflight.isDigest(DIGEST));
        assertFalse(ManagedAgentPreflight.isDigest(
                "sha256:" + "A".repeat(64)));
        assertFalse(ManagedAgentPreflight.isDigest("sha256:abc"));
    }

    @Test
    void requiresA32ByteCredentialKey() {
        assertTrue(ManagedAgentPreflight.isCredentialKey(encoded(32)));
        assertFalse(ManagedAgentPreflight.isCredentialKey(encoded(31)));
        assertFalse(ManagedAgentPreflight.isCredentialKey("not-base64"));
    }

    @Test
    void reportsDurableCapacityStatesWithoutClaimingPhysicalResources()
            throws Exception {
        try (Connection connection = DriverManager.getConnection(
                "jdbc:h2:mem:preflight-capacity;DB_CLOSE_DELAY=-1")) {
            try (var statement = connection.createStatement()) {
                statement.execute("CREATE TABLE ma_runtime_binding "
                        + "(binding_state VARCHAR(32))");
                statement.execute("CREATE TABLE ma_runtime_session "
                        + "(session_state VARCHAR(32))");
                statement.execute("CREATE TABLE ma_operation "
                        + "(state VARCHAR(32))");
                statement.execute("INSERT INTO ma_runtime_binding VALUES "
                        + "('READY'), ('READY'), ('DRAINING')");
                statement.execute("INSERT INTO ma_runtime_session VALUES "
                        + "('READY'), ('RELEASED')");
                statement.execute("INSERT INTO ma_operation VALUES "
                        + "('PENDING'), ('COMPLETED')");
            }

            ManagedAgentPreflight.Check check =
                    ManagedAgentPreflight.capacityCheck(connection);

            assertEquals(ManagedAgentPreflight.Status.PASS, check.status());
            assertTrue(check.detail().contains("READY=2"));
            assertTrue(check.detail().contains("PENDING=1"));
            assertTrue(check.detail().contains("physical-processes=unknown"));
            assertTrue(check.detail().contains("memory=unknown"));
            assertTrue(check.detail().contains(
                    "idle-reclamation=not measured"));
        }
    }

    @Test
    void rejectsAutoModeOnANonLoopbackBind() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentPreflight.Check check = ManagedAgentPreflight.authCheck(
                environment, new ManagedAgentProperties());
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
    }

    @Test
    void requiresASigningKeyForSignedMode() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    @Test
    void harnessCheckRequiresCredentialsSessionStoreAndBindingKey() {
        ManagedAgentProperties disabled = new ManagedAgentProperties();
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                ManagedAgentPreflight.harnessCheck(disabled).status());

        ManagedAgentProperties properties = harness();
        properties.getSessionStore().setEnabled(false);
        ManagedAgentPreflight.Check noStore =
                ManagedAgentPreflight.harnessCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, noStore.status());
        assertTrue(noStore.detail().contains("Session Store"), noStore.detail());

        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBindingKey("");
        ManagedAgentPreflight.Check noKey =
                ManagedAgentPreflight.harnessCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, noKey.status());
        assertTrue(noKey.fix().contains("QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY"),
                noKey.fix());

        properties.getSessionStore().setBindingKey("b".repeat(64));
        ManagedAgentPreflight.Check ok =
                ManagedAgentPreflight.harnessCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.PASS, ok.status(), ok.detail());
        assertTrue(ok.detail().contains("pull-only"), ok.detail());
    }

    @Test
    void findsTheManifestBesideLib(@TempDir Path directory) throws IOException {
        Path lib = Files.createDirectories(directory.resolve("lib"));
        Path jar = Files.writeString(lib.resolve("server.jar"), "");
        Path elsewhere = Files.createDirectories(directory.resolve("elsewhere/deep"));
        Path other = Files.writeString(elsewhere.resolve("other.jar"), "");
        Path manifest = Files.writeString(directory.resolve("manifest.json"),
                "{\"compatibility\":{\"qwenCodeVersion\":\"0.26.0\"}}");
        assertEquals(manifest, ManagedAgentPreflight.findManifest(
                other + java.io.File.pathSeparator + jar));
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void reportsAWorkerStartedFromTheConfiguredExecutable(@TempDir Path directory)
            throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        // A copy, because /proc/<pid>/exe resolves a symlink back to its target.
        Path runtime = Files.copy(Path.of("/bin/sh"), directory.resolve("qwen-runtime"),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        runtime.toFile().setExecutable(true);
        properties.getRuntimeBroker().setNodeExecutable(runtime.toString());
        Process worker = worker(runtime, state);
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status(),
                    check.detail());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + worker.pid() + ")", check.detail());
        } finally {
            reap(worker);
        }
        // The same binary reached through a symlink: /proc names the target,
        // so the configured path has to be resolved before it is compared.
        Path link = Files.createSymbolicLink(directory.resolve("current"), runtime);
        properties.getRuntimeBroker().setNodeExecutable(link.toString());
        Process throughLink = worker(link, state);
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(throughLink.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status(),
                    check.detail());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + throughLink.pid() + ")", check.detail());
        } finally {
            reap(throughLink);
        }
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void reportsRuntimeWorkersLeftFromAnEarlierRun(@TempDir Path directory)
            throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        Path elsewhere = Files.createDirectory(directory.resolve("elsewhere"));
        ManagedAgentProperties properties = workerProperties(state);
        properties.getRuntimeBroker().setDurableLocalProcess(false);
        Path node = node(directory);
        // Workers run `node <entry> managed-runtime-worker` in the state directory.
        Process worker = worker(node, state);
        Process other = worker(node, elsewhere);
        Process notWorker = new ProcessBuilder(node.toString(), "-c", "sleep 60 & wait")
                .directory(state.toFile()).start();
        // The marker without the entry before it, or from another program,
        // is not a worker.
        Process imitation = new ProcessBuilder(node.toString(), "-c", "sleep 60 & wait",
                "-f", "managed-runtime-worker").directory(state.toFile()).start();
        Process diagnostic = new ProcessBuilder("tail", "-f", "/dev/null",
                "managed-runtime-worker").directory(state.toFile()).start();
        try {
            ProcessHandle.Info info = worker.toHandle().info();
            assertTrue(ManagedAgentPreflight.isWorkerCommand(info.command().orElseThrow(),
                    info.arguments().orElseThrow(), null), "the fixture keeps its argv");
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle(), other.toHandle(),
                            notWorker.toHandle(), imitation.toHandle(),
                            diagnostic.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + worker.pid() + ")", check.detail());
            assertTrue(check.fix().startsWith("stop them before starting the server:"
                    + " systemctl kill --kill-whom=all"), check.fix());
            // A durable Broker adopts them, so the fix does not ask for a kill.
            properties.getRuntimeBroker().setDurableLocalProcess(true);
            ManagedAgentPreflight.Check durable = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, durable.status());
            assertTrue(durable.fix().startsWith("a durable Broker adopts them"),
                    durable.fix());
            // Online, a durable Broker's adopted workers look like leftovers.
            ManagedAgentPreflight.Check adopted = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle()), true);
            assertEquals(ManagedAgentPreflight.Status.SKIP, adopted.status());
            assertTrue(adopted.detail().startsWith("online: the running durable Broker"),
                    adopted.detail());
            // Online, a worker that still has its parent belongs to the server.
            properties.getRuntimeBroker().setDurableLocalProcess(false);
            ManagedAgentPreflight.Check owned = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle()), true);
            assertEquals(ManagedAgentPreflight.Status.PASS, owned.status());
            assertEquals("online: no Runtime worker outlived an earlier run",
                    owned.detail());
            // The preflight process never counts itself.
            assertEquals(ManagedAgentPreflight.WorkerMatch.MATCH,
                    ManagedAgentPreflight.workerMatch(worker.toHandle(),
                            state.toRealPath(), ProcessHandle.current().pid(), null));
            assertEquals(ManagedAgentPreflight.WorkerMatch.OTHER,
                    ManagedAgentPreflight.workerMatch(worker.toHandle(),
                            state.toRealPath(), worker.pid(), null));
        } finally {
            for (Process process : List.of(worker, other, notWorker, imitation, diagnostic)) {
                reap(process);
            }
        }
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .workersCheck(properties, () -> List.of(worker.toHandle()), false).status());
        properties.getRuntimeBroker().setProvisioner("static");
        ManagedAgentPreflight.Check noRuntime = ManagedAgentPreflight
                .workersCheck(properties, List::of, false);
        assertEquals(ManagedAgentPreflight.Status.SKIP, noRuntime.status());
        assertEquals("no local-process Runtime configured", noRuntime.detail());
        properties.getRuntimeBroker().setProvisioner("local-process");
        properties.getRuntimeBroker().setEnabled(false);
        // Online reports the same reason when no worker can exist.
        ManagedAgentPreflight.Check disabled = ManagedAgentPreflight
                .workersCheck(properties, List::of, true);
        assertEquals(ManagedAgentPreflight.Status.SKIP, disabled.status());
        assertEquals("no local-process Runtime configured", disabled.detail());
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void warnsWhenAWorkerCannotBeInspected(@TempDir Path directory)
            throws IOException {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        // Another uid's worker reads as this: its argv is world-readable,
        // /proc/<pid>/exe and cwd are not. Its pid is not one this run has.
        long foreign = ProcessHandle.current().pid() + 100_000L;
        ProcessHandle unreadable = handle(foreign, Optional.empty(),
                Optional.of(new String[] {"/opt/qwen-code/dist/cli.js",
                        "managed-runtime-worker"}));
        ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                properties, () -> List.of(unreadable), false);
        assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
        assertEquals("1 process(s) matching the Runtime worker command line"
                + " could not be inspected, so leftover workers were not ruled out",
                check.detail());
        assertEquals("run --check as root or as the service account", check.fix());
        // An ordinary process without the argv stays out of the count.
        ProcessHandle other = handle(foreign, Optional.empty(),
                Optional.of(new String[] {"-f", "/dev/null"}));
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .workersCheck(properties, () -> List.of(other), false).status());
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void reportsBothLeftoversAndUninspectedWorkers(@TempDir Path directory)
            throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        Process worker = worker(node(directory), state);
        ProcessHandle unreadable = handle(ProcessHandle.current().pid() + 100_000L,
                Optional.empty(), Optional.of(new String[] {
                        "/opt/qwen-code/dist/cli.js", "managed-runtime-worker"}));
        try {
            // The pid list is not the whole answer, so the row says so.
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle(), unreadable), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + worker.pid() + "); 1 more matching process(es) could not be"
                    + " inspected, so leftover workers were not ruled out",
                    check.detail());
            assertTrue(check.fix().endsWith(
                    "run --check as root or as the service account"), check.fix());
        } finally {
            reap(worker);
        }
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void listsEveryLeftoverWorker(@TempDir Path directory) throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        Path node = node(directory);
        Process first = worker(node, state);
        Process second = worker(node, state);
        try {
            // The order the scan reports them in is not the order printed.
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(second.toHandle(), first.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            long low = Math.min(first.pid(), second.pid());
            long high = Math.max(first.pid(), second.pid());
            assertEquals("2 Runtime worker(s) of an earlier run are alive (pid "
                    + low + ", " + high + ")", check.detail());
        } finally {
            first.destroyForcibly().waitFor();
            second.destroyForcibly().waitFor();
        }
    }

    // A ProcessHandle whose /proc entry this run cannot read or does not have.
    private static ProcessHandle handle(long pid, Optional<String> command,
            Optional<String[]> arguments) {
        ProcessHandle.Info info = new ProcessHandle.Info() {
            public Optional<String[]> arguments() {
                return arguments;
            }

            public Optional<String> command() {
                return command;
            }

            public Optional<String> commandLine() {
                return Optional.empty();
            }

            public Optional<String> user() {
                return Optional.empty();
            }

            public Optional<java.time.Instant> startInstant() {
                return Optional.empty();
            }

            public Optional<java.time.Duration> totalCpuDuration() {
                return Optional.empty();
            }
        };
        return new ProcessHandle() {
            public long pid() {
                return pid;
            }

            public Optional<ProcessHandle> parent() {
                return Optional.empty();
            }

            public ProcessHandle.Info info() {
                return info;
            }

            public java.util.stream.Stream<ProcessHandle> children() {
                return java.util.stream.Stream.empty();
            }

            public java.util.stream.Stream<ProcessHandle> descendants() {
                return java.util.stream.Stream.empty();
            }

            public boolean isAlive() {
                return true;
            }

            public java.util.concurrent.CompletableFuture<ProcessHandle> onExit() {
                return new java.util.concurrent.CompletableFuture<>();
            }

            public boolean supportsNormalTermination() {
                return false;
            }

            public boolean destroy() {
                return false;
            }

            public boolean destroyForcibly() {
                return false;
            }

            public int compareTo(ProcessHandle other) {
                return Long.compare(pid, other.pid());
            }
        };
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void reportsAWorkerWhoseServerIsGoneEvenOnline(@TempDir Path directory)
            throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        properties.getRuntimeBroker().setDurableLocalProcess(false);
        // An intermediate shell exits, so the worker is reparented as a
        // stopped server's workers are. It starts in the state directory, so
        // the check cannot run before a `cd` lands, and its output cannot hold
        // the launcher's pipe open.
        Process launcher = new ProcessBuilder("sh", "-c",
                "\"$1\" -c 'sleep 60 & wait' /opt/qwen-code/dist/cli.js"
                        + " managed-runtime-worker >/dev/null 2>&1 & echo $!", "launcher",
                node(directory).toString()).directory(state.toFile()).start();
        long orphan = Long.parseLong(new java.io.BufferedReader(
                new java.io.InputStreamReader(launcher.getInputStream(),
                        java.nio.charset.StandardCharsets.UTF_8)).readLine().trim());
        launcher.waitFor();
        ProcessHandle handle = ProcessHandle.of(orphan).orElseThrow();
        // $! names the child at fork; until its own exec lands, /proc holds
        // the launcher's argv and the worker does not match yet.
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (System.nanoTime() < deadline && !endsWithWorkerMarker(handle)) {
            Thread.sleep(10);
        }
        try {
            assertTrue(endsWithWorkerMarker(handle), "the worker reached its exec");
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(handle), true);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + orphan + ")", check.detail());
            // The service is running, so the fix does not advise a cgroup-wide
            // kill that would stop it.
            assertFalse(check.fix().startsWith("stop them before starting the server"),
                    check.fix());
            assertTrue(check.fix().startsWith("online: to reap them without stopping"
                    + " the service"), check.fix());
        } finally {
            handle.descendants().forEach(ProcessHandle::destroyForcibly);
            handle.destroyForcibly();
        }
    }

    private static boolean endsWithWorkerMarker(ProcessHandle handle) {
        return handle.info().arguments()
                .map(arguments -> arguments.length > 0
                        && "managed-runtime-worker".equals(
                                arguments[arguments.length - 1]))
                .orElse(false);
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void findsWorkersThroughTheStateDirectorysRealPath(@TempDir Path directory)
            throws Exception {
        Path real = Files.createDirectory(directory.resolve("real"));
        Path link = Files.createSymbolicLink(directory.resolve("link"), real);
        ManagedAgentProperties properties = workerProperties(link);
        Path node = node(directory);
        Process linked = worker(node, real);
        Path removed = Files.createDirectory(directory.resolve("removed"));
        Process stale = worker(node, removed);
        try {
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + linked.pid() + ")", ManagedAgentPreflight.workersCheck(
                            properties, () -> List.of(linked.toHandle()), false).detail());
            // A worker keeps a state directory that was removed and created again.
            Files.delete(removed);
            Files.createDirectory(removed);
            properties.getRuntimeBroker().setStateDirectory(removed.toString());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + stale.pid() + ")", ManagedAgentPreflight.workersCheck(
                            properties, () -> List.of(stale.toHandle()), false).detail());
        } finally {
            reap(linked);
            reap(stale);
        }
        properties.getRuntimeBroker().setStateDirectory(
                directory.resolve("missing").toString());
        ManagedAgentPreflight.Check missing =
                ManagedAgentPreflight.workersCheck(properties, List::of, false);
        assertEquals(ManagedAgentPreflight.Status.SKIP, missing.status());
        assertEquals("state directory does not exist yet", missing.detail());
        // A path that cannot be resolved is not a missing directory.
        Path file = Files.writeString(directory.resolve("file"), "");
        properties.getRuntimeBroker().setStateDirectory(file.resolve("child").toString());
        ManagedAgentPreflight.Check unreadable =
                ManagedAgentPreflight.workersCheck(properties, List::of, false);
        assertEquals(ManagedAgentPreflight.Status.WARN, unreadable.status());
        assertFalse(unreadable.detail().contains("does not exist yet"), unreadable.detail());
    }

    private static ManagedAgentProperties workerProperties(Path state) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setStateDirectory(state.toString());
        return properties;
    }

    // A copy of sh named node: the command preflight reads is the
    // executable's own path.
    private static Path node(Path directory) throws IOException {
        Path node = Files.copy(Path.of("/bin/sh"), directory.resolve("node"),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        node.toFile().setExecutable(true);
        return node;
    }

    // `sleep & wait` keeps the shell in place, as a lone command would not
    // under bash, so the worker's argv survives on every /bin/sh.
    private static Process worker(Path node, Path directory) throws IOException {
        return new ProcessBuilder(node.toString(), "-c", "sleep 60 & wait",
                "/opt/qwen-code/dist/cli.js", "managed-runtime-worker")
                .directory(directory.toFile()).start();
    }

    // The shell's `sleep 60` child outlives it unless it is killed too.
    private static void reap(Process process) throws InterruptedException {
        process.descendants().forEach(ProcessHandle::destroyForcibly);
        process.destroyForcibly().waitFor();
    }

    @Test
    void checksTheListenersInsteadOfBindingThemOnline() throws IOException {
        // Nothing accepts, so the backlog holds every connect below.
        try (java.net.ServerSocket listener = new java.net.ServerSocket(0, 50,
                java.net.InetAddress.getLoopbackAddress())) {
            ManagedAgentPreflight.Check open = ManagedAgentPreflight.listeningCheck(
                    "server", "0.0.0.0", listener.getLocalPort());
            assertEquals(ManagedAgentPreflight.Status.PASS, open.status());
            assertEquals("127.0.0.1:" + listener.getLocalPort()
                    + " is listening (online)", open.detail());
            int live = listener.getLocalPort();
            // --online=true reads as --online; another value fails.
            List<String> valued = statuses("--check", "--online=true", "--server.port=" + live);
            assertTrue(valued.contains("server-port:PASS"), valued.toString());
            List<String> invalid = statuses("--check", "--online=maybe", "--server.port=" + live);
            assertTrue(invalid.contains("online:FAIL"), invalid.toString());
            // A malformed value still runs the remaining rows offline.
            assertTrue(invalid.contains("server-port:FAIL"), invalid.toString());
            // Offline, the busy port's fix points at --online.
            ManagedAgentPreflight.Check busy = ManagedAgentPreflight.checks(new String[] {
                    "--check", "--server.port=" + live, "--spring.datasource.url="})
                    .stream().filter(check -> check.name().equals("server-port"))
                    .findFirst().orElseThrow();
            assertEquals(ManagedAgentPreflight.Status.FAIL, busy.status());
            assertTrue(busy.fix().endsWith("run --check --online"), busy.fix());
        }
        int closed;
        try (java.net.ServerSocket probe = new java.net.ServerSocket(0)) {
            closed = probe.getLocalPort();
        }
        // --online=false turns the mode off again: a free port binds, and the
        // last spelling on the command line wins.
        List<String> offline = statuses("--check", "--online=false",
                "--server.port=" + closed);
        assertTrue(offline.contains("server-port:PASS"), offline.toString());
        assertFalse(offline.contains("online:FAIL"), offline.toString());
        List<String> lastWins = statuses("--check", "--online", "--online=false",
                "--server.port=" + closed);
        assertTrue(lastWins.contains("server-port:PASS"), lastWins.toString());
        ManagedAgentPreflight.Check silent = ManagedAgentPreflight.listeningCheck(
                "server", "127.0.0.1", closed);
        assertEquals(ManagedAgentPreflight.Status.FAIL, silent.status());
        assertEquals("server-port", silent.name());
        ManagedAgentPreflight.Check unresolved = ManagedAgentPreflight.listeningCheck(
                "server", "no-such-host.invalid", closed);
        assertEquals(ManagedAgentPreflight.Status.FAIL, unresolved.status());
        assertEquals("cannot resolve no-such-host.invalid", unresolved.detail());
        List<String> online = statuses("--check", "--online", "--server.port=" + closed);
        assertTrue(online.contains("server-port:FAIL"), online.toString());
        // Without a local-process Runtime, online gives the offline reason.
        ManagedAgentPreflight.Check workers = ManagedAgentPreflight.checks(new String[] {
                "--check", "--online", "--server.port=" + closed, "--spring.datasource.url="})
                .stream().filter(check -> check.name().equals("workers"))
                .findFirst().orElseThrow();
        assertEquals("no local-process Runtime configured", workers.detail());
    }

    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void runsTheWorkersRowOffline(@TempDir Path state) throws IOException {
        int free;
        try (java.net.ServerSocket probe = new java.net.ServerSocket(0)) {
            free = probe.getLocalPort();
        }
        ManagedAgentPreflight.Check workers = ManagedAgentPreflight.checks(new String[] {
                "--check", "--server.port=" + free, "--spring.datasource.url=",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.state-directory=" + state})
                .stream().filter(check -> check.name().equals("workers"))
                .findFirst().orElseThrow();
        assertEquals(ManagedAgentPreflight.Status.PASS, workers.status());
        assertEquals("no Runtime worker of an earlier run is alive", workers.detail());
    }

    @Test
    void takesAPortTheStoppedServerLeftInTimeWait() throws Exception {
        int port;
        try (java.net.ServerSocket listener = new java.net.ServerSocket()) {
            listener.bind(new InetSocketAddress("127.0.0.1", 0));
            port = listener.getLocalPort();
            try (java.net.Socket client = new java.net.Socket("127.0.0.1", port)) {
                // The server closes first, so the TIME_WAIT is on its port.
                listener.accept().close();
                assertEquals(-1, client.getInputStream().read());
            }
        }
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.portCheck("server", "127.0.0.1", port).status());
        try (java.net.ServerSocket live = new java.net.ServerSocket()) {
            live.bind(new InetSocketAddress("127.0.0.1", port));
            ManagedAgentPreflight.Check busy =
                    ManagedAgentPreflight.portCheck("server", "127.0.0.1", port);
            assertEquals(ManagedAgentPreflight.Status.FAIL, busy.status());
            assertEquals("server-port", busy.name());
        }
    }

    @Test
    void rejectsAPortOutsideTheTcpRange() {
        // A bad port must fail its own row, not throw out of the report.
        for (int port : new int[] {-1, 65536}) {
            ManagedAgentPreflight.Check offline =
                    ManagedAgentPreflight.portCheck("server", "127.0.0.1", port);
            assertEquals(ManagedAgentPreflight.Status.FAIL, offline.status());
            assertEquals("server-port", offline.name());
            assertEquals(port + " is not a TCP port", offline.detail());
            ManagedAgentPreflight.Check online =
                    ManagedAgentPreflight.listeningCheck("server", "127.0.0.1", port);
            assertEquals(ManagedAgentPreflight.Status.FAIL, online.status());
            assertEquals("server-port", online.name());
        }
    }

    private static List<String> statuses(String... args) {
        String[] withDatabase = java.util.Arrays.copyOf(args, args.length + 1);
        withDatabase[args.length] = "--spring.datasource.url=";
        return ManagedAgentPreflight.checks(withDatabase).stream()
                .map(check -> check.name() + ":" + check.status()).toList();
    }

    @Test
    void keepsHarnessControlledTextOnOneBoundedLine() {
        assertEquals("??[2JPASS harness forged",
                ManagedAgentPreflight.printable("\n\u001b[2JPASS harness forged"));
        assertEquals("x".repeat(200) + "...",
                ManagedAgentPreflight.printable("x".repeat(500)));
        // The cut must not split a surrogate pair.
        assertEquals("x".repeat(199) + "\uD83D\uDE00" + "...",
                ManagedAgentPreflight.printable(
                        "x".repeat(199) + "\uD83D\uDE00y"));
    }

    @Test
    void readsTheArgvARealRuntimeWorkerHas() {
        // EmbeddedRuntimeBroker builds [node, <entry>, managed-runtime-worker],
        // and ProcessHandle.Info.arguments() leaves out argv[0].
        assertTrue(ManagedAgentPreflight.isWorkerCommand("/opt/qwen-code/node/bin/node",
                new String[] {"/opt/qwen-code/dist/cli.js", "managed-runtime-worker"},
                null));
        assertFalse(ManagedAgentPreflight.isWorkerCommand("/opt/qwen-code/node/bin/node",
                new String[] {"managed-runtime-worker"}, null));
        // The executable is the operator-configured one, matched by prefix.
        assertTrue(ManagedAgentPreflight.isWorkerCommand("/usr/bin/nodejs",
                new String[] {"/opt/qwen-code/dist/cli.js", "managed-runtime-worker"},
                null));
        assertFalse(ManagedAgentPreflight.isWorkerCommand("tail",
                new String[] {"-f", "/dev/null", "managed-runtime-worker"}, null));
        // A renamed build the Broker was told to use is a worker too.
        assertTrue(ManagedAgentPreflight.isWorkerCommand("/opt/qwen/bin/qwen-runtime",
                new String[] {"/opt/qwen-code/dist/cli.js", "managed-runtime-worker"},
                "/opt/qwen/bin/qwen-runtime"));
        assertFalse(ManagedAgentPreflight.isWorkerCommand("/opt/qwen/bin/qwen-runtime",
                new String[] {"/opt/qwen-code/dist/cli.js", "managed-runtime-worker"},
                "/usr/bin/node"));
    }

    @Test
    void readsAReplacedServerBinaryAsTheServer() {
        assertTrue(ManagedAgentPreflight.isServerCommand("java"));
        // apt upgrade unlinks the binary under the running JVM.
        assertTrue(ManagedAgentPreflight.isServerCommand("java (deleted)"));
        assertFalse(ManagedAgentPreflight.isServerCommand("node"));
    }

    @Test
    void acceptsACompleteStaticBrokerConfiguration(@TempDir Path state) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setToken("token");
        broker.setCredentialKeyId("reference-v1");
        broker.setCredentialKey(encoded(32));
        broker.setStateDirectory(state.toString());
        broker.setProvisioner("static");
        broker.setIsolationClass("workspace");
        broker.setTrustedLocalRebootRecovery(false);
        broker.setStaticEndpoint("http://127.0.0.1:1");
        broker.setStaticToken("token");
        List<ManagedAgentPreflight.Check> checks =
                ManagedAgentPreflight.brokerChecks(properties);
        assertTrue(checks.stream().noneMatch(check ->
                check.status() == ManagedAgentPreflight.Status.FAIL));
    }

    @Test
    void rejectsAnUndersizedCredentialKey(@TempDir Path state) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setToken("token");
        broker.setCredentialKeyId("reference-v1");
        broker.setCredentialKey(encoded(31));
        broker.setStateDirectory(state.toString());
        broker.setProvisioner("static");
        broker.setIsolationClass("workspace");
        broker.setTrustedLocalRebootRecovery(false);
        broker.setStaticEndpoint("http://127.0.0.1:1");
        broker.setStaticToken("token");
        List<ManagedAgentPreflight.Check> checks =
                ManagedAgentPreflight.brokerChecks(properties);
        assertTrue(checks.stream().anyMatch(check ->
                check.status() == ManagedAgentPreflight.Status.FAIL));
    }

    @Test
    void reportsTheEffectiveSessionStoreWiring() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                ManagedAgentPreflight.sessionStoreCheck(properties).status());
        properties.getHarness().setEnabled(true);
        ManagedAgentPreflight.Check url =
                ManagedAgentPreflight.sessionStoreCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, url.status());
        assertTrue(url.fix().contains(
                "QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL"));
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        ManagedAgentPreflight.Check workspace =
                ManagedAgentPreflight.sessionStoreCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, workspace.status());
        assertTrue(workspace.fix().contains(
                "QWEN_MANAGED_AGENT_WORKSPACE_CWD"));
        properties.getSessionStore().setWorkspaceId("workspace");
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.sessionStoreCheck(properties).status());
        properties.getSessionStore().setEnabled(false);
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                ManagedAgentPreflight.sessionStoreCheck(properties).status());
    }

    @Test
    void derivesTheSessionStoreWiringFromTheShippedDefaults(
            @TempDir Path workspace) throws IOException {
        var environment = new StandardEnvironment();
        environment.getPropertySources().addFirst(
                new org.springframework.core.env.MapPropertySource("test",
                        java.util.Map.of(
                                "QWEN_MANAGED_AGENT_HARNESS_ENABLED", "true",
                                "QWEN_MANAGED_AGENT_WORKSPACE_CWD",
                                workspace.toString(),
                                "server.port", "9090")));
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.loadDefaults(environment, checks);
        ManagedAgentProperties properties =
                ManagedAgentPreflight.bind(environment, checks);
        assertTrue(checks.isEmpty(), checks.toString());
        ManagedAgentPreflight.startupValidationCheck(properties);
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.sessionStoreCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.PASS, check.status());
        assertEquals("http://127.0.0.1:9090",
                properties.getSessionStore().getBaseUrl());
        assertEquals(org.apache.commons.codec.digest.DigestUtils.sha256Hex(
                        workspace.toRealPath().toString().getBytes(
                                java.nio.charset.StandardCharsets.UTF_8))
                        .substring(0, 16),
                properties.getSessionStore().getWorkspaceId());
    }

    @Test
    void failsTheDerivedStoreUrlOfATlsListener(@TempDir Path workspace) {
        var environment = new StandardEnvironment();
        environment.getPropertySources().addFirst(
                new org.springframework.core.env.MapPropertySource("test",
                        java.util.Map.of(
                                "QWEN_MANAGED_AGENT_HARNESS_ENABLED", "true",
                                "QWEN_MANAGED_AGENT_WORKSPACE_CWD",
                                workspace.toString(),
                                "server.ssl.bundle", "web")));
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.loadDefaults(environment, checks);
        ManagedAgentProperties properties =
                ManagedAgentPreflight.bind(environment, checks);
        ManagedAgentPreflight.startupValidationCheck(properties);
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.sessionStoreCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertEquals("base URL is empty", check.detail());
    }

    @Test
    void failsStartupValidationWhenPlatformPackagesLackAnArchiveDirectory(@TempDir Path dir) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getExtensions().setPlatformPackagesFile(dir.resolve("packages.json").toString());
        properties.getExtensions().setEnabled(true);
        ManagedAgentPreflight.Check missingArchiveDir =
                ManagedAgentPreflight.startupValidationCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, missingArchiveDir.status());
        assertTrue(missingArchiveDir.detail().contains("artifact-directory"),
                missingArchiveDir.detail());

        properties.getExtensions().setArtifactDirectory(dir.resolve("artifacts").toString());
        ManagedAgentPreflight.Check configured =
                ManagedAgentPreflight.startupValidationCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.PASS, configured.status(),
                configured.detail());
    }

    @Test
    void warnsWhenTheHarnessCredentialsFileIsShared(@TempDir Path directory)
            throws IOException {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        Path file = Files.writeString(directory.resolve("harness.env"), "");
        properties.getHarness().setCredentialsFile(file.toString());
        assertEquals("disabled",
                ManagedAgentPreflight.credentialsFileCheck(properties).detail());
        properties.getHarness().setEnabled(true);
        properties.getHarness().setCredentialsFile("");
        assertEquals("no Harness credentials configured",
                ManagedAgentPreflight.credentialsFileCheck(properties).detail());
        properties.getHarness().setCredentialsFile(file.toString());
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.credentialsFileCheck(properties).status());
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-r-----"));
        ManagedAgentPreflight.Check shared =
                ManagedAgentPreflight.credentialsFileCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.WARN, shared.status());
        assertEquals("chmod 600 " + file, shared.fix());
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw----r--"));
        ManagedAgentPreflight.Check world =
                ManagedAgentPreflight.credentialsFileCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.WARN, world.status());
        assertEquals("chmod 600 " + file, world.fix());
        // The server reads it at startup, so an unreadable file fails.
        properties.getHarness().setCredentialsFile(
                directory.resolve("missing.env").toString());
        ManagedAgentPreflight.Check missing =
                ManagedAgentPreflight.credentialsFileCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, missing.status());
        assertTrue(missing.fix().startsWith("chown it to the service account"));
        // An unusable path reports a row instead of ending the run.
        properties.getHarness().setCredentialsFile("/etc/qwen\0managed.env");
        assertEquals(ManagedAgentPreflight.Status.WARN,
                ManagedAgentPreflight.credentialsFileCheck(properties).status());
    }

    @Test
    void warnsWhenAConfigFileWithSecretsIsShared(@TempDir Path directory)
            throws IOException {
        Path file = Files.writeString(directory.resolve("application.yml"),
                "qwen:\n  managed-agent:\n    runtime-broker:\n"
                        + "      credential-key: 'x'\n");
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-r-----"));
        ManagedAgentPreflight.Check shared = ManagedAgentPreflight
                .configFileCheck(file, null);
        assertEquals(ManagedAgentPreflight.Status.WARN, shared.status());
        assertEquals("chmod 600 " + file, shared.fix());
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .configFileCheck(file, null).status());
    }

    @Test
    void readsCredentialsAndPullKeysFromTheFileAndSkipsOnConflict(
            @TempDir Path directory) throws IOException {
        String token = "f".repeat(64);
        Path file = Files.writeString(Files.createTempFile(directory, "harness", ".env"),
                "QWEN_SERVER_TOKEN=" + token
                        + "\nQWEN_HOSTED_HARNESS_CAPABILITY_DIGEST=" + DIGEST
                        + "\nQWEN_HOSTED_HARNESS_INSTANCE_ID=harness"
                        + "\nQWEN_MANAGED_HARNESS_WORK_URL=http://127.0.0.1:8080\n");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBindingKey("b".repeat(64));
        properties.getHarness().setCredentialsFile(file.toString());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.startupValidationCheck(properties).status());
        assertEquals(token, properties.getHarness().getToken());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.harnessCheck(properties).status());

        // A direct token beside the file is refused by startup validation,
        // and the Harness check skips rather than reporting duplicate failures.
        ManagedAgentProperties conflicting = new ManagedAgentProperties();
        conflicting.getHarness().setEnabled(true);
        conflicting.getSessionStore().setEnabled(true);
        conflicting.getSessionStore().setBindingKey("b".repeat(64));
        conflicting.getHarness().setCredentialsFile(file.toString());
        conflicting.getHarness().setToken("e".repeat(64));
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.startupValidationCheck(conflicting).status());
        ManagedAgentPreflight.Check skipped =
                ManagedAgentPreflight.harnessCheck(conflicting);
        assertEquals(ManagedAgentPreflight.Status.SKIP, skipped.status());
        assertEquals("credentials were not read from " + file
                + "; see the validation row", skipped.detail());

        // A shell-ambiguous work URL in harness.env is refused by strict parsing.
        Path invalidWorkUrl = Files.writeString(Files.createTempFile(directory, "harness-bad", ".env"),
                "QWEN_SERVER_TOKEN=" + token
                        + "\nQWEN_HOSTED_HARNESS_CAPABILITY_DIGEST=" + DIGEST
                        + "\nQWEN_MANAGED_HARNESS_WORK_URL=http://127.0.0.1:8080;id\n");
        ManagedAgentProperties bad = new ManagedAgentProperties();
        bad.getHarness().setEnabled(true);
        bad.getSessionStore().setEnabled(true);
        bad.getSessionStore().setBindingKey("b".repeat(64));
        bad.getHarness().setCredentialsFile(invalidWorkUrl.toString());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.startupValidationCheck(bad).status());
    }

    @Test
    void listsTheCredentialsRowAfterTheHarnessRow(@TempDir Path directory)
            throws IOException {
        Path file = credentialsFile(directory, "f".repeat(64), DIGEST);
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        List<ManagedAgentPreflight.Check> checks = ManagedAgentPreflight
                .checks(new String[] {
                    "--qwen.managed-agent.harness.enabled=true",
                    "--qwen.managed-agent.harness.credentials-file=" + file,
                    "--qwen.managed-agent.harness.token=" + "e".repeat(64),
                    "--qwen.managed-agent.runtime-broker.enabled=false",
                    "--server.port=0",
                    "--spring.datasource.url=",
                });
        List<String> rows = checks.stream()
                .map(ManagedAgentPreflight.Check::name).toList();
        int harness = rows.indexOf("harness");
        assertEquals(harness + 1, rows.indexOf("credentials"), rows.toString());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                checks.get(rows.indexOf("validation")).status());
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                checks.get(harness).status());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                checks.get(harness + 1).status());
    }

    @Test
    void refusesTheShippedPlaceholderToken() {
        ManagedAgentProperties properties = harness();
        properties.getHarness().setToken("replace-with-a-private-random-token");
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.harnessCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertEquals("token is still the shipped template placeholder",
                check.detail());
    }

    @Test
    void pointsHarnessCredentialFixesAtTheCredentialsFile(
            @TempDir Path directory) throws IOException {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        assertEquals("set QWEN_MANAGED_AGENT_HARNESS_TOKEN",
                ManagedAgentPreflight.harnessCheck(properties).fix());
        properties.getHarness().setToken("token");
        assertEquals("set QWEN_MANAGED_AGENT_CAPABILITY_DIGEST",
                ManagedAgentPreflight.harnessCheck(properties).fix());
        Path placeholderToken = credentialsFile(directory,
                "replace-with-a-private-random-token", DIGEST);
        assertEquals("set QWEN_SERVER_TOKEN in " + placeholderToken,
                ManagedAgentPreflight.harnessCheck(fromFile(placeholderToken)).fix());
        Path placeholderDigest = credentialsFile(directory, "token",
                "sha256:replace-with-64-lowercase-hex");
        assertEquals("set QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST in "
                + placeholderDigest,
                ManagedAgentPreflight.harnessCheck(fromFile(placeholderDigest)).fix());
        properties.getRuntimeBroker().setEnabled(true);
        assertEquals("set QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN",
                ManagedAgentPreflight.brokerChecks(properties).get(0).fix());
        // A file startup has not read gets no advice to edit it.
        properties.getHarness().setCredentialsFile("/etc/harness.env");
        assertEquals("credentials were not read from /etc/harness.env;"
                + " see the validation row",
                ManagedAgentPreflight.brokerChecks(properties).get(0).fix());
        // Nor does one it never reads, while the Harness is disabled.
        properties.getHarness().setEnabled(false);
        assertEquals("set QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN",
                ManagedAgentPreflight.brokerChecks(properties).get(0).fix());
        // The Harness takes the Broker URL and token from the file together.
        Path textOnly = credentialsFile(directory, "token", DIGEST);
        ManagedAgentProperties bound = fromFile(textOnly);
        List<ManagedAgentPreflight.Check> withoutBroker =
                ManagedAgentPreflight.brokerChecks(bound);
        assertEquals(1, withoutBroker.size(), withoutBroker.toString());
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                withoutBroker.get(0).status());
        assertEquals("disabled", withoutBroker.get(0).detail());
        bound.getRuntimeBroker().setEnabled(true);
        List<ManagedAgentPreflight.Check> checks =
                ManagedAgentPreflight.brokerChecks(bound);
        assertEquals("set QWEN_MANAGED_RUNTIME_BROKER_URL and"
                + " QWEN_MANAGED_RUNTIME_BROKER_TOKEN in " + textOnly,
                checks.get(0).fix());
        assertEquals(ManagedAgentPreflight.Status.WARN, checks.get(1).status());
        assertEquals(textOnly + " gives the Hosted Harness no Broker URL",
                checks.get(1).detail());
    }

    @Test
    void comparesTheHarnessBrokerUrlWithTheManagedAgentOrigin(
            @TempDir Path directory) throws IOException {
        Path file = Files.writeString(directory.resolve("harness.env"),
                "QWEN_SERVER_TOKEN=token\nQWEN_HOSTED_HARNESS_CAPABILITY_DIGEST="
                        + DIGEST + "\nQWEN_MANAGED_RUNTIME_BROKER_URL="
                        + "http://127.0.0.1:8080\nQWEN_MANAGED_RUNTIME_BROKER_TOKEN=broker\n");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getHarness().setCredentialsFile(file.toString());
        properties.setEnvironment(new MockEnvironment());
        properties.validateForPreflight();
        properties.getRuntimeBroker().setEnabled(true);
        // The standalone default resolves the Store and Broker to port 8080.
        assertEquals("http://127.0.0.1:8080",
                properties.getSessionStore().getBaseUrl());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlRow(properties).status());

        // A configured internal connector origin is also the comparison target.
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8081");
        ManagedAgentPreflight.Check moved = urlRow(properties);
        assertEquals(ManagedAgentPreflight.Status.WARN, moved.status());
        assertEquals("the Hosted Harness dials http://127.0.0.1:8080, not the"
                + " Managed Agent's internal origin at http://127.0.0.1:8081;"
                + " a proxy may forward it, which preflight cannot verify",
                moved.detail());
        assertEquals("point QWEN_MANAGED_RUNTIME_BROKER_URL in " + file
                + " at http://127.0.0.1:8081, unless a proxy forwards"
                + " http://127.0.0.1:8080 there", moved.fix());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlCheck("http://127.0.0.1:8081",
                        "http://127.0.0.1:8081").status());

        // A remote deployment's HTTPS origin is valid for the shared Spring
        // listener; there is no separate plaintext Broker socket to reject it.
        String https = "https://managed.example:8443";
        ManagedAgentPreflight.Check tls = urlCheck(https + "/", https);
        assertEquals(ManagedAgentPreflight.Status.PASS, tls.status());
        assertEquals(https + "/", tls.detail());
        ManagedAgentPreflight.Check plain = urlCheck(
                "http://192.0.2.7:8080", https);
        assertEquals(ManagedAgentPreflight.Status.WARN, plain.status());
        assertEquals("http://192.0.2.7:8080 uses remote HTTP; preflight cannot"
                + " see the Hosted Harness startup arguments",
                plain.detail());
        assertEquals("use HTTPS or pass --managed-runtime-broker-require-tls=false"
                + " to the Hosted Harness", plain.fix());
    }

    @Test
    void readsTheBrokerUrlTheWayTheHarnessDoes() {
        String origin = "http://127.0.0.1:8080";
        // Canonical http(s)://host[:port][/] spellings pass when the origin
        // matches, including case-insensitive scheme and host names.
        for (String url : List.of("http://127.0.0.1:8080", "http://127.0.0.1:8080/",
                "HTTP://127.0.0.1:8080")) {
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    urlCheck(url, origin).status(), url);
        }
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlCheck("http://LocalHost:8080", "http://localhost:8080").status());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlCheck("http://[::1]:8080", "http://[0:0:0:0:0:0:0:1]:8080").status());
        // Non-canonical WHATWG spellings and invalid ports/octets are refused directly.
        for (String url : List.of("http://127.1:8080", "http://2130706433:8080",
                "http://0177.0.0.1:8080", "http://127.0.0.010:8080",
                "http:/127.0.0.1:8080", "http:///127.0.0.1:8080",
                "http://127.0.0.08:8080", "http://127.0.0.1:65536",
                "http://127.0.0.1:99999", "http://127.0.0.1:0", "http://127.0.0.1:")) {
            ManagedAgentPreflight.Check check = urlCheck(url, origin);
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status(), url);
            assertEquals("the Hosted Harness refuses " + url
                    + ", which is not a valid URL", check.detail());
        }
        // Dot-segment paths are refused as non-origin URLs rather than folded.
        for (String url : List.of("http://127.0.0.1:8080/./", "http://127.0.0.1:8080/proxy/..")) {
            ManagedAgentPreflight.Check check = urlCheck(url, origin);
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status(), url);
            assertEquals("the Hosted Harness refuses " + url
                    + ", which is not an http or https origin", check.detail());
        }
        // The Harness accepts only an http or https origin.
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("127.0.0.1:8080", origin).status());
        ManagedAgentPreflight.Check ftp = urlCheck("ftp://127.0.0.1:8080", origin);
        assertEquals(ManagedAgentPreflight.Status.FAIL, ftp.status());
        assertEquals("the Hosted Harness refuses ftp://127.0.0.1:8080, which is"
                + " not an http or https origin", ftp.detail());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("http://127.0.0.1:8080/broker", origin).status());
        // A host name the URI parser takes only as a registry authority is
        // still read as a host; remote plain HTTP is a WARN because the Hosted
        // Harness can opt out with --managed-runtime-broker-require-tls=false.
        ManagedAgentPreflight.Check qwenBroker =
                urlCheck("http://qwen_broker:8080", origin);
        assertEquals(ManagedAgentPreflight.Status.WARN, qwenBroker.status());
        assertEquals("http://qwen_broker:8080 uses remote HTTP; preflight cannot"
                + " see the Hosted Harness startup arguments",
                qwenBroker.detail());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("https://qwen_broker:port", origin).status());
        // Only whether the Harness accepts an https host with an xn-- label
        // depends on IDNA; preflight cannot read a plain http xn-- host either.
        assertEquals(ManagedAgentPreflight.Status.WARN,
                urlCheck("https://xn--bcher-kva.example:8080", origin).status());
        ManagedAgentPreflight.Check xnHttp =
                urlCheck("http://xn--bcher-kva.example:8080", origin);
        assertEquals(ManagedAgentPreflight.Status.WARN, xnHttp.status());
        assertEquals("preflight cannot read http://xn--bcher-kva.example:8080"
                + " the way the Hosted Harness does", xnHttp.detail());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("http://::1:8080", origin).status());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlCheck("http://127.0.0.10:8080", "http://127.0.0.10:8080").status());
        assertEquals("point QWEN_MANAGED_RUNTIME_BROKER_URL in f at " + origin
                + ", unless a proxy forwards http://127.0.0.1:8081 there",
                urlCheck("http://127.0.0.1:8081", origin).fix());
    }

    private static ManagedAgentPreflight.Check urlCheck(String url,
            String managedAgentOrigin) {
        return ManagedAgentPreflight.harnessBrokerUrlCheck(
                url, managedAgentOrigin, "f");
    }

    private static ManagedAgentPreflight.Check urlRow(
            ManagedAgentProperties properties) {
        return ManagedAgentPreflight.brokerChecks(properties).stream()
                .filter(check -> check.name().equals("broker-url"))
                .findFirst().orElseThrow();
    }

    @Test
    void resolvesTheServiceUserTheFileRowsCheckFor() {
        ManagedAgentPreflight.AccessCheck unset =
                ManagedAgentPreflight.serviceUserCheck("", "root", name -> {
                    throw new AssertionError("no lookup without a name");
                });
        assertEquals(ManagedAgentPreflight.Status.SKIP, unset.check().status());
        assertEquals("not set; file rows check access as root",
                unset.check().detail());
        assertNull(unset.account());
        // Preflight running as the account checks as itself.
        ManagedAgentPreflight.AccessCheck self =
                ManagedAgentPreflight.serviceUserCheck("svc", "svc", name -> {
                    throw new AssertionError("no lookup for this process");
                });
        assertEquals(ManagedAgentPreflight.Status.PASS, self.check().status());
        assertNull(self.account());
        ManagedAgentPreflight.AccessCheck found =
                ManagedAgentPreflight.serviceUserCheck("svc", "root", name ->
                        Optional.of(new ServiceAccount(name, ServiceAccountTest.OTHER_UID,
                                Set.of("svc", "adm"))));
        assertEquals("svc (groups adm, svc)", found.check().detail());
        assertEquals("svc", found.account().name());
        ManagedAgentPreflight.AccessCheck missing =
                ManagedAgentPreflight.serviceUserCheck("svc", "root",
                        name -> Optional.empty());
        assertEquals(ManagedAgentPreflight.Status.FAIL, missing.check().status());
        assertEquals("svc does not exist", missing.check().detail());
        assertNull(missing.account());
        ManagedAgentPreflight.AccessCheck unknown =
                ManagedAgentPreflight.serviceUserCheck("svc", "root", name -> {
                    throw new IOException("no id");
                });
        assertEquals(ManagedAgentPreflight.Status.WARN, unknown.check().status());
        assertEquals("cannot look up svc; file rows check access as root",
                unknown.check().detail());
        assertNull(unknown.account());
    }

    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    void checksTheSecretFilesAsTheServiceUser(@TempDir Path directory)
            throws IOException {
        Files.setPosixFilePermissions(directory,
                java.nio.file.attribute.PosixFilePermissions.fromString("rwx--x--x"));
        Path harness = Files.writeString(directory.resolve("harness.env"), "");
        Path application = Files.writeString(
                directory.resolve("application.yml"), "credential-key: x\n");
        for (Path file : List.of(harness, application)) {
            Files.setPosixFilePermissions(file,
                    java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        }
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setCredentialsFile(harness.toString());
        String owner = Files.getOwner(harness).getName();
        ServiceAccount stranger =
                new ServiceAccount("qwen-preflight-stranger", ServiceAccountTest.OTHER_UID,
                        Set.of());
        // This process owns both files, so it alone can read them.
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.credentialsFileCheck(properties).status());
        ManagedAgentPreflight.Check credentials =
                ManagedAgentPreflight.credentialsFileCheck(properties, stranger);
        assertEquals(ManagedAgentPreflight.Status.FAIL, credentials.status());
        assertEquals(harness + " is not readable by qwen-preflight-stranger",
                credentials.detail());
        assertEquals("chown qwen-preflight-stranger " + harness + ", chmod 600 "
                + harness + ", and let qwen-preflight-stranger enter every"
                + " directory on its path, following symbolic links",
                credentials.fix());
        ManagedAgentPreflight.Check config = ManagedAgentPreflight.configFileCheck(
                application, stranger);
        assertEquals(ManagedAgentPreflight.Status.FAIL, config.status());
        assertEquals(application + " is not readable by qwen-preflight-stranger",
                config.detail());
        ServiceAccount ownerAccount =
                new ServiceAccount(owner, ServiceAccountTest.OTHER_UID, Set.of());
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .credentialsFileCheck(properties, ownerAccount).status());
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .configFileCheck(application, ownerAccount)
                .status());
    }

    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    void takesALoopOfSymbolicLinksForOneTheAccountCannotFollow(@TempDir Path directory)
            throws IOException {
        // The kernel refuses the loop to the service account as to anyone, so
        // running the check as another account would tell nothing more.
        ServiceAccountTest.assumeOthersCanSearchAbove(directory);
        ServiceAccountTest.mode(directory, "rwx--x--x");
        Path loop = Files.createSymbolicLink(directory.resolve("loop"), Path.of("loop"));
        ServiceAccount stranger = new ServiceAccount("qwen-preflight-stranger",
                ServiceAccountTest.OTHER_UID, Set.of());
        String runner = ManagedAgentPreflight.runner();
        assertEquals(new ManagedAgentPreflight.Check("config", ManagedAgentPreflight.Status.FAIL,
                loop + " is not readable by qwen-preflight-stranger",
                ManagedAgentPreflight.unreadableFix("qwen-preflight-stranger", loop.toString())),
                ManagedAgentPreflight.configFailureCheck(
                        new ServerEnvironment.Failure("detail", "fix", loop), stranger, runner));
        assertNull(ManagedAgentPreflight.hiddenCheck(
                new ServerEnvironment.Hidden(loop, false), stranger, runner));
    }

    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    void sendsTheCheckToTheServiceUserWhereThisProcessCannotLook(@TempDir Path directory)
            throws IOException {
        // The modes shut this process out where they let the service account
        // in, so it cannot tell what the server reads, and says whom to run
        // the check as instead of judging the file.
        ServiceAccountTest.assumeOthersCanSearchAbove(directory);
        Path locked = Files.createDirectory(directory.resolve("locked"));
        Path searched = Files.createDirectory(directory.resolve("searched"));
        Path open = Files.createDirectory(directory.resolve("open"));
        Path behind = Files.writeString(searched.resolve("application.yml"), "x: y\n");
        Path unread = Files.writeString(open.resolve("application.yml"), "x: y\n");
        Path value = Files.writeString(searched.resolve("spring.datasource.password"), "x");
        Path lockedValue = Files.writeString(locked.resolve("spring.datasource.password"), "x");
        ServiceAccountTest.mode(behind, "rw-r--r--");
        ServiceAccountTest.mode(value, "rw-r--r--");
        ServiceAccountTest.mode(unread, "---r--r--");
        ServiceAccountTest.mode(directory, "rwx--x--x");
        ServiceAccountTest.mode(open, "rwx--x--x");
        ServiceAccountTest.mode(searched, "-----x--x");
        ServiceAccountTest.mode(locked, "---------");
        try {
            String runner = ManagedAgentPreflight.runner();
            ServiceAccount root = new ServiceAccount("root", 0, Set.of("root"));
            ServiceAccount stranger = new ServiceAccount("qwen-preflight-stranger",
                    ServiceAccountTest.OTHER_UID, Set.of());
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getHarness().setEnabled(true);
            // Where this process can look, it judges as the modes say.
            Path absent = open.resolve("harness.env");
            properties.getHarness().setCredentialsFile(absent.toString());
            assertEquals(new ManagedAgentPreflight.Check("credentials",
                    ManagedAgentPreflight.Status.FAIL, absent + " is not readable by root",
                    ManagedAgentPreflight.unreadableFix("root", absent.toString())),
                    ManagedAgentPreflight.credentialsFileCheck(properties, root));
            assumeFalse(Files.isExecutable(locked), "root enters any directory");
            // Root reads whatever the modes say, but a credentials file this
            // process cannot reach may not be there at all.
            Path missing = locked.resolve("harness.env");
            properties.getHarness().setCredentialsFile(missing.toString());
            assertEquals(new ManagedAgentPreflight.Check("credentials",
                    ManagedAgentPreflight.Status.FAIL,
                    missing + " is not readable by " + runner + ", which runs this check",
                    "run --check as root"),
                    ManagedAgentPreflight.credentialsFileCheck(properties, root));
            // Nor that root reads a value file there whose property alone
            // tells it holds a secret, so the check would not open it.
            assertEquals(new ManagedAgentPreflight.Check("config",
                    ManagedAgentPreflight.Status.FAIL,
                    lockedValue + " is not readable by " + runner + ", which runs this check",
                    "run --check as root"),
                    ManagedAgentPreflight.configFileCheck(lockedValue, root, runner,
                            "spring.datasource.password", Set.of()));
            // Nor can it see past a directory the account alone may enter.
            assertEquals(new ManagedAgentPreflight.Check("config",
                    ManagedAgentPreflight.Status.FAIL,
                    behind + " is not readable by " + runner + ", which runs this check",
                    "run --check as qwen-preflight-stranger or as root"),
                    ManagedAgentPreflight.configFileCheck(behind, stranger));
            // Even for a config tree value file whose property alone tells it
            // holds a secret, which it then need not read.
            assertEquals(new ManagedAgentPreflight.Check("config",
                    ManagedAgentPreflight.Status.FAIL,
                    value + " is not readable by " + runner + ", which runs this check",
                    "run --check as qwen-preflight-stranger or as root"),
                    ManagedAgentPreflight.configFileCheck(value, stranger, runner,
                            "spring.datasource.password", Set.of()));
            // Nor read a file the account alone may, to judge what it holds.
            assertEquals(new ManagedAgentPreflight.Check("config",
                    ManagedAgentPreflight.Status.FAIL,
                    unread + " is not readable by " + runner + ", which runs this check",
                    "run --check as qwen-preflight-stranger or as root"),
                    ManagedAgentPreflight.configFileCheck(unread, stranger));
            // Nor a credentials file, which the startup validation reads as
            // this process, whoever the account.
            properties.getHarness().setCredentialsFile(unread.toString());
            assertEquals(new ManagedAgentPreflight.Check("credentials",
                    ManagedAgentPreflight.Status.FAIL,
                    unread + " is not readable by " + runner + ", which runs this check",
                    "run --check as qwen-preflight-stranger or as root"),
                    ManagedAgentPreflight.credentialsFileCheck(properties, stranger));
            assertEquals(new ManagedAgentPreflight.Check("credentials",
                    ManagedAgentPreflight.Status.FAIL,
                    unread + " is not readable by " + runner + ", which runs this check",
                    "run --check as root"),
                    ManagedAgentPreflight.credentialsFileCheck(properties, root));
        } finally {
            ServiceAccountTest.mode(locked, "rwx------");
            ServiceAccountTest.mode(searched, "rwx------");
        }
    }

    @Test
    void requiresTheSessionStoreForWorkspaceFiles() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setApprovalMode("yolo");
        properties.getSessionStore().setEnabled(false);
        properties.getRuntimeBroker().setEnabled(true);
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    @Test
    void acceptsWorkspaceFilesWhenBothServicesAreEnabled() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setApprovalMode("yolo");
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker()
                .setWorkspaceCreationRoot("/tmp/workspace-root");
        properties.getRuntimeBroker()
                .setVerifiedWorkspaceRecoveryEnabled(true);
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    @Test
    void rejectsWorkspaceFilesWithoutAMountOrCreationRoot() {
        ManagedAgentProperties properties = toolProperties();
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    @Test
    void rejectsWorkspaceCreationWithoutVerifiedRecovery() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker()
                .setWorkspaceCreationRoot("/tmp/workspace-root");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    @Test
    void warnsWhenTheToolPathUsesAnotherProvisioner() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker().setProvisioner("fixture-http");
        assertEquals(ManagedAgentPreflight.Status.WARN,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    @Test
    void rejectsWorkspaceFilesWithTheStaticProvisioner() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker().setProvisioner("static");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    @Test
    void rejectsSshWithoutNodes() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        "tenant-1", "storage-1", "/tmp/workspace-mount")));
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.toolPathCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertTrue(check.detail().contains("SSH Runtime"));
    }

    @Test
    void rejectsWorkspaceCreationWithoutWorkspaceFiles() {
        ManagedAgentProperties properties = toolProperties();
        properties.getHarness().setWorkspaceFilesEnabled(false);
        properties.getRuntimeBroker()
                .setWorkspaceCreationRoot("/tmp/workspace-root");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    @Test
    void rejectsAnUnsupportedIsolationClass() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker()
                .setWorkspaceCreationRoot("/tmp/workspace-root");
        properties.getRuntimeBroker()
                .setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setIsolationClass("tenant");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    @Test
    void rejectsAMissingPerformanceSchemaGrant() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("spring.datasource.url",
                "jdbc:h2:mem:preflight-grant;DB_CLOSE_DELAY=-1");
        environment.setProperty("spring.datasource.username", "sa");
        environment.setProperty("spring.datasource.password", "");
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.databaseCheck(environment);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertTrue(check.detail().contains("performance_schema grant missing"));
    }

    @Test
    void findsTheManifestBesideTheOuterJar(@TempDir Path distribution)
            throws IOException {
        Path lib = Files.createDirectories(distribution.resolve("lib"));
        Path jar = Files.writeString(lib.resolve("server.jar"), "server");
        Path manifest = distribution.resolve("manifest.json");
        Files.writeString(manifest,
                "{\"compatibility\":{\"databaseSchema\":"
                        + "{\"latestMigrationVersion\":\"999\"}}}");
        assertEquals(manifest,
                ManagedAgentPreflight.findManifest(jar.toString()));
        Path relative = Path.of("").toAbsolutePath()
                .relativize(jar.toAbsolutePath());
        assertEquals(manifest,
                ManagedAgentPreflight.findManifest(relative.toString()));
        assertEquals("999",
                ManagedAgentPreflight.expectedSchemaVersion(manifest));
    }

    @Test
    void readsAnOlderSchemaAsTheUpgradeTheFirstStartFinishes() {
        ManagedAgentPreflight.SchemaValidation valid = () -> {};
        for (String[] same : new String[][] {
                {"2", "2"}, {null, "2"}, {"2", null}, {"1.0", "1"}}) {
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.schemaCheck(same[0], same[1], false, valid)
                            .status(), same[0] + "/" + same[1]);
        }
        // Flyway order, not text order: 1.9 comes before 1.10.
        ManagedAgentPreflight.Check older =
                ManagedAgentPreflight.schemaCheck("1.9", "1.10", false, valid);
        assertEquals(ManagedAgentPreflight.Status.WARN, older.status());
        assertEquals("schema=1.9; the first start migrates it to 1.10,"
                + " which only a database backup undoes", older.detail());
        ManagedAgentPreflight.Check newer =
                ManagedAgentPreflight.schemaCheck("10", "9", false, valid);
        assertEquals(ManagedAgentPreflight.Status.FAIL, newer.status());
        assertEquals("schema=10 but the manifest expects 9", newer.detail());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.schemaCheck("2a", "2", false, valid).status());
    }

    @Test
    void servesANewerSchemaOnlyWhenItsNewerMigrationsAreCompatible() {
        int[] runs = {0};
        ManagedAgentPreflight.SchemaValidation counted = () -> runs[0]++;
        ManagedAgentPreflight.Check compatible =
                ManagedAgentPreflight.schemaCheck("10", "9", true, counted);
        assertEquals(ManagedAgentPreflight.Status.WARN, compatible.status());
        assertEquals("schema=10 is newer than the manifest's 9; every newer migration is"
                + " marked compatible, so this distribution starts without migrating",
                compatible.detail());
        assertEquals(1, runs[0]);
        ManagedAgentPreflight.SchemaValidation drifted = () -> {
            throw new SQLException("Managed schema column is missing: ma_session.x");
        };
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.schemaCheck("10", "9", true, drifted).status());
    }

    @Test
    void validatesASchemaAtThisReleasesVersionAsTheServerDoes() {
        int[] runs = {0};
        ManagedAgentPreflight.SchemaValidation rewritten = () -> {
            runs[0]++;
            throw new SQLException(
                    "Managed schema column is missing: ma_session.x");
        };
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.schemaCheck("1", "1", false, rewritten);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertEquals("schema=1 does not match this distribution: Managed"
                + " schema column is missing: ma_session.x", check.detail());
        // Neither a fresh database nor one an upgrade has yet to migrate is
        // held to this release's baseline.
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.schemaCheck(null, "1", false, rewritten)
                        .status());
        assertEquals(ManagedAgentPreflight.Status.WARN,
                ManagedAgentPreflight.schemaCheck("1", "2", false, rewritten)
                        .status());
        assertEquals(1, runs[0]);
    }

    @Test
    void holdsAMigratedDatabaseToTheBaselineThisReleaseShips() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:preflight-schema-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure()
                .dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .load()
                .migrate();
        try (Connection connection = source.getConnection()) {
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.schemaCheck(
                            connection, ManagedSchema.latestVersion()).status());
            try (Statement statement = connection.createStatement()) {
                statement.execute("ALTER TABLE ma_operation"
                        + " DROP CONSTRAINT ck_ma_operation_kind");
                assertEquals(ManagedAgentPreflight.Status.PASS,
                        ManagedAgentPreflight.schemaCheck(
                                connection, ManagedSchema.latestVersion()).status());
                statement.execute("ALTER TABLE ma_operation ADD CONSTRAINT ck_ma_operation_kind"
                        + " CHECK (claim_generation >= 0)");
            }
            ManagedAgentPreflight.Check rewritten =
                    ManagedAgentPreflight.schemaCheck(
                            connection, ManagedSchema.latestVersion());
            assertEquals(ManagedAgentPreflight.Status.FAIL, rewritten.status());
            assertTrue(rewritten.detail().startsWith(
                    "schema=" + ManagedSchema.latestVersion()
                            + " does not match this distribution: "),
                    rewritten.detail());
        }
    }

    @Test
    void servesAMigratedDatabaseWhoseNewerMigrationsAreAllCompatible() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:preflight-compatible-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        try (Connection connection = source.getConnection();
                Statement statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_turn ADD COLUMN turn_note VARCHAR(64) NULL");
            statement.execute("INSERT INTO flyway_schema_history (installed_rank, version,"
                    + " description, type, script, checksum, installed_by, execution_time,"
                    + " success) VALUES (999, '999', 'compat add turn note', 'SQL',"
                    + " 'V999__compat_add_turn_note.sql', 0, 'test', 0, TRUE)");
            assertEquals(ManagedAgentPreflight.Status.WARN,
                    ManagedAgentPreflight.schemaCheck(
                            connection, ManagedSchema.latestVersion()).status());
            statement.execute("UPDATE flyway_schema_history"
                    + " SET description = 'add turn note' WHERE installed_rank = 999");
            assertEquals(ManagedAgentPreflight.Status.FAIL,
                    ManagedAgentPreflight.schemaCheck(
                            connection, ManagedSchema.latestVersion()).status());
        }
    }

    @Test
    void failsPreflightWhenShippedMigrationChecksumMismatchesUnderCompatibleNewerSchema()
            throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:preflight-compatible-checksum-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        String latest = ManagedSchema.latestVersion();
        try (Connection connection = source.getConnection();
                Statement statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_turn ADD COLUMN turn_note VARCHAR(64) NULL");
            statement.execute("INSERT INTO flyway_schema_history (installed_rank, version,"
                    + " description, type, script, checksum, installed_by, execution_time,"
                    + " success) VALUES (999, '999', 'compat add turn note', 'SQL',"
                    + " 'V999__compat_add_turn_note.sql', 0, 'test', 0, TRUE)");
            assertEquals(ManagedAgentPreflight.Status.WARN,
                    ManagedAgentPreflight.schemaCheck(connection, latest).status());

            statement.execute("UPDATE flyway_schema_history"
                    + " SET checksum = checksum + 1 WHERE version = '" + latest + "'");
            ManagedAgentPreflight.Check mismatched =
                    ManagedAgentPreflight.schemaCheck(connection, latest);
            assertEquals(ManagedAgentPreflight.Status.FAIL, mismatched.status());
            assertTrue(mismatched.detail().contains("checksum mismatch"), mismatched.detail());
        }
    }

    @Test
    void failsPreflightWhenCompatibleNewerMigrationAddsRequiredSqlNullDefaultOnH2()
            throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:preflight-compatible-null-def-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        try (Connection connection = source.getConnection();
                Statement statement = connection.createStatement()) {
            statement.execute(
                    "ALTER TABLE ma_turn ADD COLUMN required_note VARCHAR(64) NOT NULL DEFAULT NULL");
            statement.execute("INSERT INTO flyway_schema_history (installed_rank, version,"
                    + " description, type, script, checksum, installed_by, execution_time,"
                    + " success) VALUES (999, '999', 'compat add required note', 'SQL',"
                    + " 'V999__compat_add_required_note.sql', 0, 'test', 0, TRUE)");
            ManagedAgentPreflight.Check check =
                    ManagedAgentPreflight.schemaCheck(connection, ManagedSchema.latestVersion());
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
            assertTrue(check.detail().contains("ma_turn.required_note"), check.detail());
        }
    }

    @Test
    void failsPreflightWhenUnrecognizedRepeatableMigrationExistsInHistory() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:preflight-repeatable-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION).load().migrate();
        String latest = ManagedSchema.latestVersion();
        try (Connection connection = source.getConnection();
                Statement statement = connection.createStatement()) {
            statement.execute("INSERT INTO flyway_schema_history (installed_rank, version,"
                    + " description, type, script, checksum, installed_by, execution_time,"
                    + " success) VALUES (0, NULL, '<< Flyway Schema Creation >>', 'SCHEMA',"
                    + " 'PUBLIC', NULL, 'test', 0, TRUE)");
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.schemaCheck(connection, latest).status());

            statement.execute("INSERT INTO flyway_schema_history (installed_rank, version,"
                    + " description, type, script, checksum, installed_by, execution_time,"
                    + " success) VALUES (998, NULL, 'compat repeatable', 'SQL',"
                    + " 'R__compat_repeatable.sql', 0, 'test', 0, TRUE)");
            ManagedAgentPreflight.Check atLatest =
                    ManagedAgentPreflight.schemaCheck(connection, latest);
            assertEquals(ManagedAgentPreflight.Status.FAIL, atLatest.status());
            assertTrue(atLatest.detail().contains("Flyway migration validation failed"),
                    atLatest.detail());

            statement.execute("ALTER TABLE ma_turn ADD COLUMN turn_note VARCHAR(64) NULL");
            statement.execute("INSERT INTO flyway_schema_history (installed_rank, version,"
                    + " description, type, script, checksum, installed_by, execution_time,"
                    + " success) VALUES (999, '999', 'compat add turn note', 'SQL',"
                    + " 'V999__compat_add_turn_note.sql', 0, 'test', 0, TRUE)");
            ManagedAgentPreflight.Check withCompatibleNewer =
                    ManagedAgentPreflight.schemaCheck(connection, latest);
            assertEquals(ManagedAgentPreflight.Status.FAIL, withCompatibleNewer.status());
            assertTrue(withCompatibleNewer.detail().contains("schema=999"),
                    withCompatibleNewer.detail());
        }
    }

    @Test
    void rejectsOpenModeOnANonLoopbackBind() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("open");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    @Test
    void rejectsAContextPath() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "127.0.0.1");
        environment.setProperty("server.servlet.context-path", "/prefix");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment,
                        new ManagedAgentProperties()).status());
    }

    @Test
    void rejectsAServletPath() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "127.0.0.1");
        environment.setProperty("spring.mvc.servlet.path", "/api");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment,
                        new ManagedAgentProperties()).status());
    }

    @Test
    void acceptsAutoModeOnANonLoopbackBindWithInsecureOverride() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("auto");
        properties.getAuth().setAllowInsecureBind(true);
        assertNotEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    @Test
    void rejectsAnUnknownAuthMode() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("typo");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    @Test
    void rejectsAShortSigningKey() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey("x".repeat(31));
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    @Test
    void rejectsMisconfiguredInternalServerTls() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "127.0.0.1");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getInternalServer().getSsl().setBundle("internal");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());

        properties.getInternalServer().setPort(4183);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:4183");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());

        properties.getSessionStore().setBaseUrl("https://127.0.0.1:4183");
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    @Test
    void acceptsTheDefaultStartupProperties() {
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.startupValidationCheck(
                        new ManagedAgentProperties()).status());
    }

    @Test
    void rejectsAnOutOfRangeApprovalTimeout() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setApprovalTimeout(Duration.ofMillis(500));
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.startupValidationCheck(properties)
                        .status());
    }

    @Test
    void rejectsAnInvalidBoundSessionIsolation() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setBoundSessionIsolationClass("tenant");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.startupValidationCheck(properties)
                        .status());
    }

    @Test
    void rejectsSshWithoutWorkspaceFiles() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.startupValidationCheck(properties)
                        .status());
    }

    private static ManagedAgentProperties toolProperties() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setApprovalMode("yolo");
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        return properties;
    }

    private static Path credentialsFile(Path directory, String token,
            String digest) throws IOException {
        return Files.writeString(Files.createTempFile(directory, "harness", ".env"),
                "QWEN_SERVER_TOKEN=" + token
                        + "\nQWEN_HOSTED_HARNESS_CAPABILITY_DIGEST=" + digest
                        + "\n");
    }

    // Binds the file the way startup validation does before run()'s
    // Harness row.
    private static ManagedAgentProperties fromFile(Path file) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBindingKey("b".repeat(64));
        properties.getHarness().setCredentialsFile(file.toString());
        properties.validateForPreflight();
        return properties;
    }

    private static ManagedAgentProperties harness() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBindingKey("b".repeat(64));
        return properties;
    }

    private static String encoded(int bytes) {
        return Base64.getEncoder().encodeToString(new byte[bytes]);
    }
}
