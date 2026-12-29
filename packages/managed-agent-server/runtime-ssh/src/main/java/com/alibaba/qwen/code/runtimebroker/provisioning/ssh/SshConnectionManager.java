package com.alibaba.qwen.code.runtimebroker.provisioning.ssh;

import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.host.HostCommandRunner;
import com.alibaba.qwen.code.runtimebroker.host.HostCommandRunner.Result;
import com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;

import java.io.IOException;
import java.net.ConnectException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.StandardProtocolFamily;
import java.net.URI;
import java.net.UnixDomainSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;
import java.nio.channels.SocketChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.concurrent.locks.ReentrantReadWriteLock;

/** Owns SSH control sockets and ephemeral forwarding addresses, never remote workers. */
public final class SshConnectionManager implements SshConnections {
    private static final System.Logger LOG = System.getLogger(SshConnectionManager.class.getName());
    private static final String ATTR_SSH_ROUTE_KIND = "managed_agent.runtime.ssh.route_kind";
    private static final String ATTR_SSH_CONNECTION_MS = "managed_agent.runtime.ssh.connection_ms";
    private static final String ATTR_SSH_FORWARD_REUSED = "managed_agent.runtime.ssh.forward_reused";
    private static final String ATTR_SSH_FORWARD_MS = "managed_agent.runtime.ssh.forward_ms";
    private static final int RECORD_LIMIT = 64 * 1024;
    private static final Duration COMMAND_TIMEOUT = Duration.ofSeconds(60);
    private final URI publicationEndpoint;
    private final Path socketDirectory;
    private final CommandRunner runner;
    private final FileChannel ownershipChannel;
    private final FileLock ownershipLock;
    private final Map<String, Connection> connections = new ConcurrentHashMap<>();
    private final Map<List<Object>, Route> routes = new ConcurrentHashMap<>();
    private final Set<List<Object>> direct = ConcurrentHashMap.newKeySet();
    private final Map<String, ReentrantLock> nodeLocks = new ConcurrentHashMap<>();
    private final ReentrantLock stateLock = new ReentrantLock();
    private final ReentrantReadWriteLock bootstraps = new ReentrantReadWriteLock();
    private final Thread exitHook;
    private volatile ManagedTracer tracer = ManagedTracer.NOOP;
    private volatile boolean closed;

    private static final CommandRunner HOST_RUNNER = new CommandRunner() {
        @Override
        public Result run(List<String> command, byte[] input, Duration timeout) {
            return HostCommandRunner.run(command, input, timeout);
        }

        @Override
        public Result run(List<String> command, byte[] input, Duration timeout, int maxOutputBytes) {
            return HostCommandRunner.run(command, input, timeout, maxOutputBytes);
        }
    };

    public SshConnectionManager(URI publicationEndpoint) {
        this(publicationEndpoint, defaultDirectory(publicationEndpoint), HOST_RUNNER);
    }

    public SshConnectionManager(URI publicationEndpoint, Path controlDirectory) {
        this(publicationEndpoint, controlDirectory, HOST_RUNNER);
    }

    SshConnectionManager(URI publicationEndpoint, CommandRunner runner) {
        this(publicationEndpoint, defaultDirectory(publicationEndpoint), runner);
    }

    SshConnectionManager(URI publicationEndpoint, Path controlDirectory, CommandRunner runner) {
        if (publicationEndpoint == null || !"http".equals(publicationEndpoint.getScheme())
                || publicationEndpoint.getHost() == null || publicationEndpoint.getUserInfo() != null
                || publicationEndpoint.getRawQuery() != null || publicationEndpoint.getRawFragment() != null
                || runner == null) {
            throw new IllegalArgumentException("An HTTP publication endpoint and SSH runner are required");
        }
        this.publicationEndpoint = publicationEndpoint;
        this.runner = runner;
        try {
            socketDirectory = controlDirectory.toAbsolutePath().normalize();
            privateDirectory(socketDirectory);
            FileChannel channel = FileChannel.open(socketDirectory.resolve("controller.lock"),
                    Set.of(StandardOpenOption.CREATE, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS),
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            try {
                requirePrivateFile(socketDirectory.resolve("controller.lock"));
                FileLock lock = channel.tryLock();
                if (lock == null) {
                    throw controllerBusy();
                }
                ownershipChannel = channel;
                ownershipLock = lock;
            } catch (IOException | RuntimeException failure) {
                channel.close();
                throw failure;
            }
        } catch (OverlappingFileLockException failure) {
            throw controllerBusy();
        } catch (IOException failure) {
            throw unavailable(failure);
        }
        exitHook = new Thread(this::close, "runtime-ssh-exit");
        Runtime.getRuntime().addShutdownHook(exitHook);
    }

    /** Sends credentials only through SSH stdin; command arguments contain trusted paths alone. */
    public Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> fields) {
        return bootstrap(node, fields, false);
    }

    public Map<String, Object> upload(SshRuntimeNode node, Map<String, Object> fields) {
        return bootstrap(node, fields, true);
    }

    private Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> fields, boolean upload) {
        byte[] input = JsonCodec.encode(fields);
        if (input.length > (upload ? WorkspaceFileProcess.MAX_UPLOAD_REQUEST_BYTES : RECORD_LIMIT)) {
            throw new IllegalArgumentException("SSH bootstrap request exceeds its size limit");
        }
        Result exchange;
        bootstraps.readLock().lock();
        try {
            requireOpen();
            Connection connection = connection(node);
            List<String> command = base(node, connection.socket());
            command.addAll(List.of("-o", "ControlMaster=no"));
            command.add(node.sshHost());
            command.add(quote(node.nodeExecutable()) + " " + quote(node.qwenEntry())
                    + " managed-runtime-bootstrap");
            if (fields.containsKey("git")) {
                List<String> help = new ArrayList<>(command);
                help.set(help.size() - 1, help.getLast() + " --help");
                Result probe = runner.run(List.copyOf(help), new byte[]{'{', '}'}, COMMAND_TIMEOUT);
                if (probe.exitCode() == 255) {
                    throw new RuntimeBrokerException(502, "workspace_git_unavailable", "SSH Git capability probe failed.", true);
                }
                WorkspaceFileProcess.requireCapability(probe, "workspaceGit");
                if (Map.of("protocolVersion", 1, "operation", "capabilities").equals(fields.get("git"))) {
                    return Map.of("workspaceGit", 1);
                }
                return WorkspaceFileProcess.gitResult(runner.run(List.copyOf(command), input,
                        Duration.ofSeconds(30), WorkspaceFileProcess.MAX_GITHUB_RESPONSE_BYTES));
            }
            if (fields.containsKey("files")) {
                List<String> help = new ArrayList<>(command);
                help.set(help.size() - 1, help.getLast() + " --help");
                WorkspaceFileProcess.requireCapability(runner.run(List.copyOf(help), new byte[]{'{', '}'}, COMMAND_TIMEOUT),
                        WorkspaceFileProcess.capability(fields, upload));
            }
            boolean github = fields.containsKey("github");
            if (github) {
                List<String> help = new ArrayList<>(command);
                help.set(help.size() - 1, help.getLast() + " --help");
                WorkspaceFileProcess.requireGitHubCapability(
                        runner.run(List.copyOf(help), new byte[]{'{', '}'}, COMMAND_TIMEOUT));
            }
            if (upload) {
                command.set(command.size() - 1, command.getLast() + " --workspace-file-upload");
            }
            try {
                int outputLimit = github ? WorkspaceFileProcess.MAX_GITHUB_RESPONSE_BYTES : RECORD_LIMIT;
                Duration timeout = github ? Duration.ofSeconds(30) : COMMAND_TIMEOUT;
                exchange = github
                        ? runner.run(List.copyOf(command), input, timeout, outputLimit)
                        : runner.run(List.copyOf(command), input, timeout);
            } catch (RuntimeException failure) {
                // The request left this process; the remote side may already
                // have executed it. Callers must not treat this as not sent.
                throw outcomeUnknown(failure);
            }
        } finally {
            bootstraps.readLock().unlock();
        }
        int responseLimit = fields.containsKey("github")
                ? WorkspaceFileProcess.MAX_GITHUB_RESPONSE_BYTES : RECORD_LIMIT;
        if (exchange.exitCode() != 0 || exchange.stdout().length > responseLimit) {
            throw outcomeUnknown(null);
        }
        Map<String, Object> envelope;
        try {
            envelope = JsonCodec.parseObject(exchange.stdout(), "SSH bootstrap response");
        } catch (RuntimeException failure) {
            throw outcomeUnknown(failure);
        }
        if (!Long.valueOf(1).equals(BrokerValues.exactLong(envelope.get("protocolVersion")))) {
            throw outcomeUnknown(null);
        }
        if (Boolean.TRUE.equals(envelope.get("ok")) && envelope.size() == 3
                && envelope.get("result") instanceof Map<?, ?> result) {
            return stringMap(result);
        }
        if (Boolean.FALSE.equals(envelope.get("ok")) && envelope.size() == 3
                && envelope.get("error") instanceof Map<?, ?> error
                && error.get("code") instanceof String code
                && code.matches("(ssh_runtime|worktree)_[a-z0-9_]{1,80}")
                && error.get("retryable") instanceof Boolean retryable) {
            throw new RuntimeBrokerException(retryable ? 503 : 409, code,
                    "Remote Runtime operation could not be completed.", retryable);
        }
        throw outcomeUnknown(null);
    }

    public void register(RuntimeLease lease, SshRuntimeNode node) {
        requireRemoteEndpoint(lease.getEndpoint());
        ReentrantLock nodeLock = nodeLock(node);
        nodeLock.lock();
        try {
            stateLock.lock();
            try {
                requireOpen();
                List<Object> key = leaseKey(lease);
                Route previous = routes.get(key);
                if (direct.contains(key) || previous != null && !previous.node().equals(node)) {
                    throw conflict();
                }
                routes.putIfAbsent(key, new Route(node, lease.getEndpoint()));
            } finally {
                stateLock.unlock();
            }
        } finally {
            nodeLock.unlock();
        }
    }

    /** Used only after the routing provisioner has selected an explicitly direct provider. */
    public void registerDirect(RuntimeLease lease) {
        stateLock.lock();
        try {
            requireOpen();
            if (routes.containsKey(leaseKey(lease))) {
                throw conflict();
            }
            direct.add(leaseKey(lease));
        } finally {
            stateLock.unlock();
        }
    }

    @Override
    public void configureTracer(ManagedTracer value) {
        this.tracer = value == null ? ManagedTracer.NOOP : value;
    }

    /** Returns only a transport address; the lease retains its original remote origin. */
    @Override
    public URI resolveEndpoint(RuntimeLease lease) {
        try (var span = tracer.spanBuilder("managed_agent.runtime.ssh.resolve_endpoint")
                .kind(ManagedTracer.SpanKind.INTERNAL)
                .start()) {
            try {
                requireOpen();
                Route route = routes.get(leaseKey(lease));
                if (route == null) {
                    if (direct.contains(leaseKey(lease))) {
                        span.setAttribute(ATTR_SSH_ROUTE_KIND, "direct");
                        return lease.getEndpoint();
                    }
                    throw conflict();
                }
                span.setAttribute(ATTR_SSH_ROUTE_KIND, "forwarded");
                long connectionStartedAt = System.nanoTime();
                Connection connection;
                try {
                    connection = connection(route.node());
                } finally {
                    span.setAttribute(ATTR_SSH_CONNECTION_MS,
                            TimeUnit.NANOSECONDS.toMillis(Math.max(0L, System.nanoTime() - connectionStartedAt)));
                }
                ReentrantLock nodeLock = nodeLock(route.node());
                nodeLock.lock();
                try {
                    requireOpen();
                    if (routes.get(leaseKey(lease)) != route || connections.get(route.node().nodeId()) != connection) {
                        throw unavailable(null);
                    }
                    Forward forwarded = connection.forwards().get(route.endpoint());
                    if (forwarded != null && forwarded.ready()) {
                        span.setAttribute(ATTR_SSH_FORWARD_REUSED, true);
                        return forwarded.endpoint();
                    }
                    span.setAttribute(ATTR_SSH_FORWARD_REUSED, false);
                    long forwardStartedAt = System.nanoTime();
                    try {
                        if (forwarded != null) {
                            cancelForward(connection, route.endpoint(), forwarded);
                            recordForward(connection, route.endpoint(), null);
                        }
                        for (int attempt = 0; attempt < 3; attempt++) {
                            int port = availablePort();
                            Forward pending = new Forward(URI.create("http://127.0.0.1:" + port), false);
                            // A lost control reply must still leave enough evidence to cancel the listener.
                            recordForward(connection, route.endpoint(), pending);
                            List<String> command = control(route.node(), connection.socket(), "forward");
                            command.add("-L");
                            command.add("127.0.0.1:" + port + ":127.0.0.1:" + route.endpoint().getPort());
                            command.add(route.node().sshHost());
                            Result result = runner.run(List.copyOf(command), new byte[0], COMMAND_TIMEOUT);
                            if (result.exitCode() == 0) {
                                recordForward(connection, route.endpoint(), new Forward(pending.endpoint(), true));
                                return pending.endpoint();
                            }
                            cancelForward(connection, route.endpoint(), pending);
                            recordForward(connection, route.endpoint(), null);
                        }
                        throw unavailable(null);
                    } finally {
                        span.setAttribute(ATTR_SSH_FORWARD_MS,
                                TimeUnit.NANOSECONDS.toMillis(Math.max(0L, System.nanoTime() - forwardStartedAt)));
                    }
                } finally {
                    nodeLock.unlock();
                }
            } catch (RuntimeException | Error failure) {
                span.setError(failure.getClass().getSimpleName(), null);
                throw failure;
            }
        }
    }

    public URI publicationEndpoint(SshRuntimeNode node) {
        return URI.create("http://127.0.0.1:" + node.publicationPort()
                + (publicationEndpoint.getRawPath() == null ? "" : publicationEndpoint.getRawPath()));
    }

    public void forget(RuntimeLease lease) {
        List<Object> key = leaseKey(lease);
        Route route;
        stateLock.lock();
        try {
            direct.remove(key);
            route = routes.get(key);
        } finally {
            stateLock.unlock();
        }
        if (route == null) {
            return;
        }
        ReentrantLock nodeLock = nodeLock(route.node());
        nodeLock.lock();
        try {
            if (routes.get(key) != route) {
                return;
            }
            if (routes.values().stream().filter(route::equals).count() == 1) {
                Connection connection = connection(route.node());
                Forward forwarded = connection.forwards().get(route.endpoint());
                if (forwarded != null) {
                    cancelForward(connection, route.endpoint(), forwarded);
                    recordForward(connection, route.endpoint(), null);
                }
            }
            routes.remove(key, route);
        } finally {
            nodeLock.unlock();
        }
    }

    private Connection connection(SshRuntimeNode node) {
        requireOpen();
        Connection previous = connections.get(node.nodeId());
        if (previous != null) {
            if (!previous.node().equals(node)) {
                throw conflict();
            }
            verifyConfiguration(node, previous.socket());
            if (checkConnection(node, previous.socket())) {
                requireOpen();
                return previous;
            }
        }
        ReentrantLock nodeLock = nodeLock(node);
        nodeLock.lock();
        try {
            return connect(node, previous);
        } finally {
            nodeLock.unlock();
        }
    }

    private Connection connect(SshRuntimeNode node, Connection failed) {
        requireOpen();
        Connection old = connections.get(node.nodeId());
        if (old != null && !old.node().equals(node)) {
            throw conflict();
        }
        Path socket = socketDirectory.resolve("n" + identity(node.nodeId()));
        verifyConfiguration(node, socket);
        if (old != null || Files.exists(socket, LinkOption.NOFOLLOW_LINKS)) {
            if ((old == null || old != failed) && checkConnection(node, socket)) {
                return old == null ? rememberConnection(new Connection(node, socket, readForwards(node, socket))) : old;
            }
            removeUnreachableSocket(socket);
        }
        Connection created = new Connection(node, socket, new ConcurrentHashMap<>());
        writeForwards(created, created.forwards());
        List<String> command = base(node, socket);
        command.addAll(List.of("-o", "ControlMaster=yes", "-o", "ControlPersist=no", "-o",
                "ExitOnForwardFailure=yes", "-f", "-N", "-R", "127.0.0.1:" + node.publicationPort()
                        + ":" + publicationEndpoint.getHost() + ":" + publicationPort(), node.sshHost()));
        if (runner.run(List.copyOf(command), new byte[0], COMMAND_TIMEOUT).exitCode() != 0) {
            throw unavailable(null);
        }
        return rememberConnection(created);
    }

    private void cancelForward(Connection connection, URI remote, Forward forward) {
        List<String> command = control(connection.node(), connection.socket(), "cancel");
        command.addAll(List.of("-L", "127.0.0.1:" + forward.endpoint().getPort()
                + ":127.0.0.1:" + remote.getPort(), connection.node().sshHost()));
        if (runner.run(List.copyOf(command), new byte[0], COMMAND_TIMEOUT).exitCode() != 0
                && !forwardClosed(forward.endpoint())) {
            throw unavailable(null);
        }
    }

    private void recordForward(Connection connection, URI remote, Forward forward) {
        Map<URI, Forward> updated = new LinkedHashMap<>(connection.forwards());
        if (forward == null) {
            updated.remove(remote);
        } else {
            updated.put(remote, forward);
        }
        writeForwards(connection, updated);
        if (forward == null) {
            connection.forwards().remove(remote);
        } else {
            connection.forwards().put(remote, forward);
        }
    }

    private static Path forwardingRecord(Path socket) {
        return socket.resolveSibling(socket.getFileName() + ".forwards.json");
    }

    private Map<URI, Forward> readForwards(SshRuntimeNode node, Path socket) {
        Path record = forwardingRecord(socket);
        try {
            requirePrivateFile(record);
            if (Files.size(record) > RECORD_LIMIT) {
                throw conflict();
            }
            Map<String, Object> saved = JsonCodec.parseObject(Files.readAllBytes(record), "SSH forwarding inventory");
            if (saved.size() != 3 || !Long.valueOf(1).equals(BrokerValues.exactLong(saved.get("version")))
                    || !node.nodeId().equals(saved.get("nodeId")) || !(saved.get("forwards") instanceof List<?> entries)) {
                throw conflict();
            }
            Map<URI, Forward> forwards = new ConcurrentHashMap<>();
            Set<URI> local = new HashSet<>();
            for (Object entry : entries) {
                if (!(entry instanceof Map<?, ?> fields) || fields.size() != 3
                        || !(fields.get("remote") instanceof String remote) || !(fields.get("local") instanceof String address)
                        || !(fields.get("ready") instanceof Boolean ready)) {
                    throw conflict();
                }
                URI endpoint = URI.create(remote);
                URI forwarded = URI.create(address);
                requireRemoteEndpoint(endpoint);
                requireRemoteEndpoint(forwarded);
                if (forwards.putIfAbsent(endpoint, new Forward(forwarded, ready)) != null || !local.add(forwarded)) {
                    throw conflict();
                }
            }
            return forwards;
        } catch (IOException failure) {
            throw unavailable(failure);
        } catch (IllegalArgumentException failure) {
            throw conflict();
        }
    }

    private void writeForwards(Connection connection, Map<URI, Forward> forwards) {
        var entries = forwards.entrySet().stream().map(entry -> Map.of("remote", entry.getKey().toString(),
                "local", entry.getValue().endpoint().toString(), "ready", entry.getValue().ready())).toList();
        byte[] bytes = JsonCodec.encode(Map.of("version", 1, "nodeId", connection.node().nodeId(), "forwards", entries));
        if (bytes.length > RECORD_LIMIT) {
            throw unavailable(null);
        }
        Path temporary = null;
        try {
            Path record = forwardingRecord(connection.socket());
            if (Files.exists(record, LinkOption.NOFOLLOW_LINKS)) {
                requirePrivateFile(record);
            }
            temporary = Files.createTempFile(socketDirectory, "forward-", ".tmp",
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            try (FileChannel file = FileChannel.open(temporary, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)) {
                ByteBuffer buffer = ByteBuffer.wrap(bytes);
                while (buffer.hasRemaining()) {
                    file.write(buffer);
                }
                file.force(true);
            }
            Files.move(temporary, record, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            try (FileChannel directory = FileChannel.open(socketDirectory, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
                directory.force(true);
            }
        } catch (IOException failure) {
            throw unavailable(failure);
        } finally {
            if (temporary != null) {
                try {
                    Files.deleteIfExists(temporary);
                } catch (IOException failure) {
                    LOG.log(System.Logger.Level.WARNING,
                            "SSH forwarding record cleanup failed ({0})", failure.getClass().getSimpleName());
                }
            }
        }
    }

    private boolean checkConnection(SshRuntimeNode node, Path socket) {
        requirePrivateSocket(socket);
        List<String> check = control(node, socket, "check");
        check.add(node.sshHost());
        return runner.run(List.copyOf(check), new byte[0], COMMAND_TIMEOUT).exitCode() == 0;
    }

    private Connection rememberConnection(Connection created) {
        stateLock.lock();
        try {
            if (!closed) {
                connections.put(created.node().nodeId(), created);
                return created;
            }
        } finally {
            stateLock.unlock();
        }
        closeConnection(created);
        throw unavailable(null);
    }

    private void verifyConfiguration(SshRuntimeNode node, Path socket) {
        Path registration = socket.resolveSibling(socket.getFileName() + ".json");
        Map<String, Object> expected = Map.of("version", 1, "nodeId", node.nodeId(), "sshHost", node.sshHost(),
                "nodeExecutable", node.nodeExecutable(), "qwenEntry", node.qwenEntry(),
                "stateDirectory", node.stateDirectory(), "allowedRoots", node.allowedRoots(),
                "publicationEndpoint", publicationEndpoint.toString(), "publicationPort", node.publicationPort());
        try {
            if (Files.notExists(registration, LinkOption.NOFOLLOW_LINKS)) {
                if (Files.exists(socket, LinkOption.NOFOLLOW_LINKS)) {
                    throw conflict();
                }
                try (FileChannel file = FileChannel.open(registration,
                        Set.of(StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS),
                        PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))) {
                    ByteBuffer bytes = ByteBuffer.wrap(JsonCodec.encode(expected));
                    while (bytes.hasRemaining()) {
                        file.write(bytes);
                    }
                    file.force(true);
                }
            }
            requirePrivateFile(registration);
            if (Files.size(registration) > RECORD_LIMIT || !BrokerValues.sameJsonMap(expected,
                    JsonCodec.parseObject(Files.readAllBytes(registration), "SSH control registration"))) {
                throw conflict();
            }
        } catch (IOException failure) {
            throw unavailable(failure);
        }
    }

    private static Path defaultDirectory(URI publicationEndpoint) {
        Path directory = Path.of("/tmp", "qwen-ssh-" + identity(System.getProperty("user.name")));
        try {
            privateDirectory(directory);
        } catch (IOException failure) {
            throw unavailable(failure);
        }
        return directory.resolve("c" + identity(String.valueOf(publicationEndpoint)));
    }

    private static String identity(String value) {
        return UUID.nameUUIDFromBytes(value.getBytes(StandardCharsets.UTF_8)).toString().replace("-", "").substring(0, 16);
    }

    private static void privateDirectory(Path directory) throws IOException {
        Files.createDirectories(directory,
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        if (!Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)) {
            throw conflict();
        }
        requirePrivateFile(directory);
    }

    private static void requirePrivateFile(Path path) throws IOException {
        if (Files.isSymbolicLink(path) || !Files.getOwner(path, LinkOption.NOFOLLOW_LINKS).equals(path.getFileSystem()
                .getUserPrincipalLookupService().lookupPrincipalByName(System.getProperty("user.name")))
                || Files.getPosixFilePermissions(path, LinkOption.NOFOLLOW_LINKS).stream()
                        .anyMatch(permission -> permission.name().startsWith("GROUP_") || permission.name().startsWith("OTHERS_"))) {
            throw conflict();
        }
    }

    private static void requirePrivateSocket(Path socket) {
        try {
            if (Files.exists(socket, LinkOption.NOFOLLOW_LINKS)) {
                requirePrivateFile(socket);
            }
        } catch (IOException failure) {
            throw unavailable(failure);
        }
    }

    private static void removeUnreachableSocket(Path socket) {
        try {
            if (Files.notExists(socket, LinkOption.NOFOLLOW_LINKS)) {
                return;
            }
            try (SocketChannel probe = SocketChannel.open(StandardProtocolFamily.UNIX)) {
                probe.configureBlocking(false);
                probe.connect(UnixDomainSocketAddress.of(socket));
                throw unavailable(null);
            } catch (ConnectException | NoSuchFileException absent) {
                Files.deleteIfExists(socket);
            }
        } catch (IOException failure) {
            throw unavailable(failure);
        }
    }

    private ReentrantLock nodeLock(SshRuntimeNode node) {
        return nodeLocks.computeIfAbsent(node.nodeId(), ignored -> new ReentrantLock());
    }

    private int publicationPort() {
        return publicationEndpoint.getPort() < 0 ? 80 : publicationEndpoint.getPort();
    }

    private static List<String> base(SshRuntimeNode node, Path socket) {
        return new ArrayList<>(List.of("ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
                "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no",
                "-S", socket.toString()));
    }

    private static List<String> control(SshRuntimeNode node, Path socket, String operation) {
        List<String> command = base(node, socket);
        command.addAll(List.of("-O", operation));
        return command;
    }

    private static List<Object> leaseKey(RuntimeLease lease) {
        return List.of(lease.getRuntimeInstanceId(), lease.getEndpoint(), lease.getToken(),
                lease.getLeaseId(), lease.getEpoch());
    }

    private static void requireRemoteEndpoint(URI endpoint) {
        if (!"http".equals(endpoint.getScheme()) || !"127.0.0.1".equals(endpoint.getHost())
                || endpoint.getPort() < 1 || endpoint.getPort() > 65535
                || !("".equals(endpoint.getPath()) || "/".equals(endpoint.getPath()))) {
            throw conflict();
        }
    }

    private static int availablePort() {
        try (ServerSocket socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            return socket.getLocalPort();
        } catch (IOException failure) {
            throw unavailable(failure);
        }
    }

    private static boolean forwardClosed(URI endpoint) {
        try (ServerSocket ignored = new ServerSocket(endpoint.getPort(), 1, InetAddress.getByName("127.0.0.1"))) {
            return true;
        } catch (IOException stillBound) {
            return false;
        }
    }

    private static String quote(String value) {
        return "'" + value.replace("'", "'\\''") + "'";
    }

    private static Map<String, Object> stringMap(Map<?, ?> raw) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (var entry : raw.entrySet()) {
            if (!(entry.getKey() instanceof String key)) {
                throw protocol();
            }
            result.put(key, entry.getValue());
        }
        return BrokerValues.immutableMap(result);
    }

    private void requireOpen() {
        if (closed) {
            throw unavailable(null);
        }
    }

    @Override
    public void close() {
        List<Connection> snapshot;
        List<ReentrantLock> pending;
        stateLock.lock();
        try {
            if (closed) {
                return;
            }
            closed = true;
            pending = List.copyOf(nodeLocks.values());
        } finally {
            stateLock.unlock();
        }
        bootstraps.writeLock().lock();
        bootstraps.writeLock().unlock();
        for (ReentrantLock lock : pending) {
            lock.lock();
            // A late launch must finish cleanup before the controller lock changes owner.
            lock.unlock();
        }
        stateLock.lock();
        try {
            snapshot = List.copyOf(connections.values());
            routes.clear();
            direct.clear();
            connections.clear();
        } finally {
            stateLock.unlock();
        }
        for (Connection connection : snapshot) {
            closeConnection(connection);
        }
        try (ownershipChannel) {
            ownershipLock.release();
        } catch (IOException failure) {
            LOG.log(System.Logger.Level.WARNING,
                    "SSH controller ownership cleanup failed ({0})", failure.getClass().getSimpleName());
        }
        if (Thread.currentThread() != exitHook) {
            try {
                Runtime.getRuntime().removeShutdownHook(exitHook);
            } catch (IllegalStateException ignored) {
            }
        }
    }

    private void closeConnection(Connection connection) {
        try {
            List<String> command = control(connection.node(), connection.socket(), "exit");
            command.add(connection.node().sshHost());
            runner.run(List.copyOf(command), new byte[0], Duration.ofSeconds(5));
        } catch (RuntimeException ignored) {
            // Closing a control socket cannot establish remote worker stop proof.
            LOG.log(System.Logger.Level.WARNING,
                    "SSH control socket cleanup failed ({0})", ignored.getClass().getSimpleName());
        }
    }

    private static RuntimeBrokerException unavailable(Throwable failure) {
        return new RuntimeBrokerException(503, "ssh_runtime_unavailable", "SSH Runtime connection is unavailable.",
                true, failure);
    }

    private static RuntimeBrokerException protocol() {
        return new RuntimeBrokerException(502, "ssh_runtime_protocol_invalid", "SSH bootstrap response is invalid.", false);
    }

    // A request that was handed to ssh may still run on the remote node even
    // when its answer is lost or malformed. This is distinct from a failure
    // before dispatch, where the remote side definitely never saw it.
    private static RuntimeBrokerException outcomeUnknown(Throwable failure) {
        return new RuntimeBrokerException(503, "ssh_runtime_outcome_unknown",
                "The SSH request was sent but its outcome is unknown.", true, failure);
    }

    private static RuntimeBrokerException conflict() {
        return new RuntimeBrokerException(409, "ssh_runtime_identity_conflict", "SSH Runtime identity conflicts.", false);
    }

    private static RuntimeBrokerException controllerBusy() {
        return new RuntimeBrokerException(503, "ssh_runtime_controller_busy", "SSH control state is owned by another Broker.", true);
    }

    @FunctionalInterface
    interface CommandRunner {
        Result run(List<String> command, byte[] input, Duration timeout);

        default Result run(List<String> command, byte[] input, Duration timeout, int maxOutputBytes) {
            return run(command, input, timeout);
        }
    }

    private record Forward(URI endpoint, boolean ready) {
    }

    private record Connection(SshRuntimeNode node, Path socket, Map<URI, Forward> forwards) {
    }

    private record Route(SshRuntimeNode node, URI endpoint) {
    }
}
