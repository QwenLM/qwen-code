package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.runtimebroker.host.RuntimeStateFiles;
import org.apache.commons.codec.digest.DigestUtils;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.IntConsumer;

/** Requires exclusive LOCAL storage and a dedicated, operator-attested raw TLS relay to github.com:443 only. */
public final class LinuxGitCloneSupervisor implements LocalGitCloneSupervisor {
    private static final Path BWRAP = Path.of("/usr/bin/bwrap");
    private static final int LIMIT = 65536;
    private static final List<Integer> MILESTONES = List.of(0, 10, 75, 90, 100);
    private final LocalRuntimeStore.HostIdentity host;
    private final Path groups;
    private final Path image;
    private final String mount;
    private final Path socket;
    private final Identity relay;

    private final Path creationRoot;
    private final Identity storage;
    private final long maxBytes;

    LinuxGitCloneSupervisor(Path groups, Path image, Path socket, String relayId, String digest,
            Path creationRoot, long maxBytes) throws IOException {
        LinuxRuntimeCgroup.validateRoot(groups);
        Path self = Path.of("/proc/self");
        if (!image.isAbsolute() || image.getParent() == null || !image.equals(image.toRealPath())
                || !Files.getFileStore(image).isReadOnly() || (int) Files.getAttribute(image, "unix:uid") != 0
                || (int) Files.getAttribute(self, "unix:uid") == 0 || !Files.getOwner(groups).equals(Files.getOwner(self))
                || ((int) Files.getAttribute(groups, "unix:mode") & 0022) != 0
                || !BWRAP.equals(BWRAP.toRealPath()) || !Files.isExecutable(BWRAP)
                || !Files.isExecutable(image.resolve("usr/bin/node")) || !Files.isExecutable(image.resolve("usr/bin/git"))
                || !Files.isRegularFile(image.resolve("opt/qwen/clone.mjs"), LinkOption.NOFOLLOW_LINKS)
                || socket.startsWith(image)) {
            throw new IOException("Private Clone worker unavailable.");
        }
        this.groups = groups;
        this.image = image;
        this.socket = socket;
        mount = imageMount();
        relay = socketIdentity();
        host = LocalRuntimeStore.HostIdentity.linux();
        this.creationRoot = creationRoot;
        this.storage = Identity.read(creationRoot);
        this.maxBytes = maxBytes;
        try (var worker = Files.newInputStream(image.resolve("opt/qwen/clone.mjs"))) {
            if (!digest.equals(DigestUtils.sha256Hex(worker)) || !relayId.equals(Long.toUnsignedString(relay.device())
                    + ":" + Long.toUnsignedString(relay.inode())) || !available()) {
                throw new IOException("Unverified Clone deployment.");
            }
        }
    }

    @Override
    public boolean available() {
        try {
            RuntimeStateFiles.validateDirectory(creationRoot);
            var store = Files.getFileStore(creationRoot);
            return storage.equals(Identity.read(creationRoot)) && creationRoot.equals(creationRoot.toRealPath())
                    && storage.device() != Identity.read(creationRoot.getParent()).device()
                    && ("ext4".equals(store.type()) || "xfs".equals(store.type())) && !store.isReadOnly()
                    && store.getTotalSpace() > 0 && store.getTotalSpace() <= maxBytes && store.getUsableSpace() > 0
                    && host.equals(LocalRuntimeStore.HostIdentity.linux()) && mount.equals(imageMount())
                    && relay.equals(socketIdentity());
        } catch (IOException | RuntimeException failure) {
            return false;
        }
    }

    private String imageMount() throws IOException {
        String id = null;
        for (String line : Files.readAllLines(Path.of("/proc/self/mountinfo"))) {
            String[] fields = line.split(" ", 7);
            Path path = Path.of(fields[4].replace("\\040", " ").replace("\\011", "\t")
                    .replace("\\012", "\n").replace("\\134", "\\"));
            if (path.startsWith(image)) {
                if (id != null || !path.equals(image) || !fields[5].startsWith("ro,")) {
                    throw new IOException("Expected one read-only Clone image mount without submounts.");
                }
                id = fields[0];
            }
        }
        if (id == null) {
            throw new IOException("Missing private Clone image mount.");
        }
        return id;
    }

    private Identity socketIdentity() throws IOException {
        if (!socket.equals(socket.toRealPath()) || !Files.isWritable(socket)
                || ((int) Files.getAttribute(socket, "unix:mode") & 0170000) != 0140000) {
            throw new IOException("Missing Clone relay socket.");
        }
        for (Path path = socket; path != null; path = path.getParent()) {
            if ((int) Files.getAttribute(path, "unix:uid", LinkOption.NOFOLLOW_LINKS) != 0
                    || (!path.equals(socket) && ((int) Files.getAttribute(path, "unix:mode") & 0022) != 0)) {
                throw new IOException("Unprotected Clone relay socket.");
            }
        }
        try (var sockets = Files.lines(Path.of("/proc/net/unix"))) {
            var matches = sockets.map(line -> line.split("\\s+", 8))
                    .filter(row -> row.length == 8 && row[7].equals(socket.toString()) && "00010000".equals(row[3]))
                    .limit(2).toList();
            if (matches.size() != 1 || !"0001".equals(matches.getFirst()[4]) || !"01".equals(matches.getFirst()[5])) {
                throw new IOException("Expected a listening Unix stream socket.");
            }
        }
        return Identity.read(socket);
    }

    @Override
    public String hostId() {
        return host.hostId();
    }

    @Override
    public String bootId() {
        return host.bootId();
    }

    private record Identity(long device, long inode) {
        static Identity read(Path path) throws IOException {
            var attrs = Files.readAttributes(path, "unix:dev,ino", LinkOption.NOFOLLOW_LINKS);
            return new Identity((long) attrs.get("dev"), (long) attrs.get("ino"));
        }
    }

    record Target(Path root, Identity parent, Identity leaf) {
        static Target bind(Path root) throws IOException {
            if (!root.isAbsolute() || root.getParent() == null || !root.equals(root.normalize())
                    || !root.getParent().equals(root.getParent().toRealPath())) {
                throw unavailable();
            }
            Identity parent = Identity.read(root.getParent());
            RuntimeStateFiles.validateDirectory(root);
            Target target = new Target(root, parent, Identity.read(root));
            target.check(true);
            return target;
        }

        void check(boolean empty) throws IOException {
            if (!root.equals(root.toRealPath()) || !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)
                    || !parent.equals(Identity.read(root.getParent())) || !leaf.equals(Identity.read(root))) {
                throw unavailable();
            }
            if (empty) {
                try (var entries = Files.newDirectoryStream(root)) {
                    if (entries.iterator().hasNext()) {
                        throw unavailable();
                    }
                }
            }
        }
    }

    @Override
    public Domain reserve(Path root) {
        if (!root.isAbsolute() || root.getParent() == null || root.getParent().getParent() == null
                || root.startsWith(image) || root.startsWith(groups)) {
            throw unavailable();
        }
        try {
            if (!available() || !creationRoot.equals(root.getParent().getParent())
                    || Identity.read(root.getParent()).device() != storage.device()) {
                throw unavailable();
            }
            Target target = Target.bind(root);
            if (target.leaf().device() != storage.device()) {
                throw unavailable();
            }
            return new Unit(target);
        } catch (IOException failure) {
            throw unavailable();
        }
    }

    private final class Unit implements Domain {
        private final Target target;
        private final LinuxRuntimeCgroup group;
        private boolean consumed;
        private boolean sealed;

        Unit(Target target) throws IOException {
            this.target = target;
            group = LinuxRuntimeCgroup.create(groups, DigestUtils.sha256Hex(UUID.randomUUID().toString()));
        }

        @Override
        public String id() {
            return DigestUtils.sha256Hex(group.resourceId() + ":" + group.namespace() + ":" + group.rootKey() + ":" + group.unitKey());
        }

        private ProcessBuilder prepareLaunch() throws IOException {
            if (!available() || target.leaf().device() != storage.device()) {
                throw unavailable();
            }
            target.check(true);
            var builder = new ProcessBuilder(BWRAP.toString(), "--unshare-user", "--disable-userns", "--unshare-pid",
                    "--unshare-net", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup", "--die-with-parent",
                    "--new-session", "--cap-drop", "ALL", "--ro-bind", image.toString(), "/", "--dev", "/dev",
                    "--proc", "/proc", "--tmpfs", "/tmp", "--chdir", "/", "--ro-bind", socket.toString(), "/tmp/github.sock",
                    "--bind", target.root().toString(), "/tmp/checkout", "/usr/bin/node", "/opt/qwen/clone.mjs");
            builder.directory(Path.of("/").toFile());
            builder.environment().clear();
            builder.environment().put("PATH", "/usr/bin:/bin");
            builder.environment().put("QWEN_CLONE_DEVICE", Long.toUnsignedString(target.leaf().device()));
            builder.environment().put("QWEN_CLONE_INODE", Long.toUnsignedString(target.leaf().inode()));
            return builder;
        }

        @Override
        public synchronized byte[] dispatch(byte[] request, IntConsumer progress, BooleanSupplier cancelled) {
            if (consumed) {
                throw unavailable();
            }
            consumed = true;
            Process process = null;
            boolean enrolled = false;
            try {
                ProcessBuilder builder;
                try {
                    if (request.length == 0 || request.length > LIMIT) {
                        throw unavailable();
                    }
                    builder = prepareLaunch();
                } catch (IOException | RuntimeException rejected) {
                    // The one-shot gate is consumed. A failed start itself is ambiguous and must stay outside this catch.
                    sealEmptyGroup();
                    throw rejected;
                }
                process = group.prepare(builder).start();
                group.awaitMember(process, Duration.ofSeconds(3));
                if (!group.onlyMember(process.pid()) || !process.isAlive()) {
                    throw unavailable();
                }
                enrolled = true;
                target.check(true);
                byte[] result = exchange(process, request, progress, cancelled);
                target.check(false);
                seal(process);
                return result;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw unavailable(interrupted);
            } catch (IOException | ExecutionException failure) {
                throw unavailable(failure);
            } finally {
                if (!sealed && process != null) {
                    stop(process, enrolled);
                }
            }
        }

        private void stop(Process process, boolean enrolled) {
            boolean interrupted = Thread.interrupted();
            try {
                try {
                    group.killAndWait(Duration.ofSeconds(2));
                } finally {
                    if (process.isAlive()) {
                        process.toHandle().destroyForcibly();
                    }
                }
                if (process.waitFor(2, TimeUnit.SECONDS) && enrolled) {
                    seal(process);
                }
            } catch (InterruptedException failure) {
                interrupted = true;
            } catch (IOException failure) {
                // Leave the witness unsealed if the original unit cannot be verified and removed.
            } finally {
                if (interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
        }

        private void seal(Process process) throws IOException, InterruptedException {
            if (process.isAlive()) {
                throw unavailable();
            }
            sealEmptyGroup();
        }

        private void sealEmptyGroup() throws IOException, InterruptedException {
            awaitEmpty(group, Duration.ofSeconds(2));
            group.removeEmpty();
            if (Files.exists(groups.resolve("qwen-runtime-" + group.resourceId()), LinkOption.NOFOLLOW_LINKS)) {
                throw unavailable();
            }
            sealed = true;
        }

        @Override
        public synchronized boolean sealed() {
            return sealed;
        }

        @Override
        public synchronized void close() {
            consumed = true;
            if (!sealed) {
                try {
                    group.killAndWait(Duration.ofSeconds(2));
                } catch (IOException ignored) {
                    // An unsealed unit is never evidence of a stop.
                }
                group.removeEmpty();
            }
        }
    }

    static void awaitEmpty(LinuxRuntimeCgroup group, Duration timeout) throws IOException, InterruptedException {
        // Process exit can precede the kernel's populated=0 notification.
        long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() - deadline < 0) {
            if (group.empty()) {
                return;
            }
            Thread.sleep(25);
        }
        throw unavailable();
    }

    static byte[] exchange(Process process, byte[] request, IntConsumer progress, BooleanSupplier cancelled)
            throws IOException, InterruptedException, ExecutionException {
        long deadline = System.nanoTime() + Duration.ofMinutes(15).toNanos();
        if (cancelled.getAsBoolean()) {
            throw unavailable();
        }
        var events = new ArrayBlockingQueue<Integer>(MILESTONES.size());
        var control = new FutureTask<Void>(() -> {
            try (var err = process.getErrorStream()) {
                try (var out = process.getOutputStream()) {
                    out.write("start\n".getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    expect(err, "workspaceGitClone:1\n");
                    out.write(request);
                }
                for (int value : MILESTONES) {
                    expect(err, value + "\n");
                    events.add(value);
                }
                if (err.read() != -1) {
                    throw unavailable();
                }
            }
            return null;
        });
        var output = new FutureTask<byte[]>(() -> {
            try (var in = process.getInputStream()) {
                byte[] bytes = in.readNBytes(LIMIT + 1);
                if (bytes.length > LIMIT) {
                    throw unavailable();
                }
                return bytes;
            }
        });
        // Process pipes can pin JDK 21 virtual-thread carriers, including the caller's cancellation loop.
        Thread.ofPlatform().daemon().name("workspace-clone-control").start(control);
        Thread.ofPlatform().daemon().name("workspace-clone-output").start(output);
        while (System.nanoTime() - deadline < 0 && !cancelled.getAsBoolean()) {
            byte[] result = output.isDone() ? output.get() : null;
            if (control.isDone()) {
                control.get();
                if (events.isEmpty() && result != null && !process.isAlive()) {
                    if (process.exitValue() != 0) {
                        throw unavailable();
                    }
                    return result;
                }
            }
            Integer value = events.poll(200, TimeUnit.MILLISECONDS);
            if (value != null) {
                progress.accept(value);
            }
        }
        throw unavailable();
    }

    private static void expect(InputStream input, String expected) throws IOException {
        for (int index = 0; index < expected.length(); index++) {
            if (input.read() != expected.charAt(index)) {
                throw unavailable();
            }
        }
    }

    private static IllegalStateException unavailable() {
        return new IllegalStateException("Local Clone supervision unavailable.");
    }

    private static IllegalStateException unavailable(Throwable cause) {
        return new IllegalStateException("Local Clone supervision unavailable.", cause);
    }
}
