package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import org.apache.commons.codec.digest.DigestUtils;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Requires a private, immutable worker image without host mounts and an exclusively delegated cgroup root. */
public final class LinuxGitSupervisor implements LocalGitSupervisor {
    private static final Path BWRAP = Path.of("/usr/bin/bwrap");
    private final LocalRuntimeStore.HostIdentity host;
    private final Path groups;
    private final Path image;
    private final String imageMount;

    public LinuxGitSupervisor(Path groups, Path image) throws IOException {
        LinuxRuntimeCgroup.validateRoot(groups);
        if (!image.isAbsolute() || image.getParent() == null || !image.equals(image.toRealPath())
                || !Files.getFileStore(image).isReadOnly() || !Integer.valueOf(0).equals(Files.getAttribute(image, "unix:uid"))
                || Integer.valueOf(0).equals(Files.getAttribute(Path.of("/proc/self"), "unix:uid"))
                || !Files.getOwner(groups).equals(Files.getOwner(Path.of("/proc/self")))
                || ((int) Files.getAttribute(groups, "unix:mode") & 0022) != 0
                || !BWRAP.equals(BWRAP.toRealPath()) || !Files.isExecutable(BWRAP)
                || !Files.isExecutable(image.resolve("usr/bin/node"))
                || !Files.isExecutable(image.resolve("usr/bin/git"))
                || !Files.isRegularFile(image.resolve("opt/qwen/cli.js"), LinkOption.NOFOLLOW_LINKS)
                || !Files.isDirectory(image.resolve("checkout"), LinkOption.NOFOLLOW_LINKS)) {
            throw new IOException("Private Git worker image unavailable.");
        }
        imageMount = requirePrivateMount(image);
        host = LocalRuntimeStore.HostIdentity.linux();
        this.groups = groups;
        this.image = image;
    }

    private static String requirePrivateMount(Path image) throws IOException {
        String mounted = null;
        for (String line : Files.readAllLines(Path.of("/proc/self/mountinfo"))) {
            String[] fields = line.split(" ", 7);
            Path mount = Path.of(fields[4].replace("\\040", " ").replace("\\011", "\t")
                    .replace("\\012", "\n").replace("\\134", "\\"));
            if (mount.startsWith(image)) {
                if (mounted != null || !mount.equals(image) || !"/".equals(fields[3])
                        || !("ro".equals(fields[5]) || fields[5].startsWith("ro,"))) {
                    throw new IOException("Expected one read-only Git image mount without submounts.");
                }
                mounted = fields[0];
            }
        }
        if (mounted == null) {
            throw new IOException("Missing private Git image mount.");
        }
        return mounted;
    }

    @Override
    public String hostId() {
        return host.hostId();
    }

    @Override
    public String bootId() {
        return host.bootId();
    }

    @Override
    public byte[] capabilities() {
        try (var unit = new Unit(null, false)) {
            return unit.dispatch(new byte[0]);
        }
    }

    @Override
    public byte[] read(Path checkout, byte[] request) {
        try (var unit = checkoutUnit(checkout, false)) {
            return unit.dispatch(request);
        }
    }

    @Override
    public Domain reserve(Path checkout) {
        return checkoutUnit(checkout, true);
    }

    private Unit checkoutUnit(Path checkout, boolean write) {
        if (checkout == null) {
            throw unavailable();
        }
        return new Unit(checkout, write);
    }

    private final class Unit implements Domain {
        private final LinuxRuntimeCgroup group;
        private final List<String> command;
        private boolean consumed;
        private boolean sealed;

        Unit(Path checkout, boolean write) {
            try {
                var args = new ArrayList<>(List.of(BWRAP.toString(), "--unshare-user", "--disable-userns", "--unshare-pid",
                        "--unshare-net", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup",
                        "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--ro-bind", image.toString(), "/",
                        "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--chdir", "/"));
                if (checkout != null) {
                    Path git = checkout.resolve(".git");
                    if (!checkout.isAbsolute() || !git.equals(git.toRealPath()) || !Files.isDirectory(git)
                            || checkout.startsWith(image) || image.startsWith(checkout)) {
                        throw unavailable();
                    }
                    args.addAll(List.of("--ro-bind", checkout.toString(), "/checkout"));
                    if (write) {
                        args.addAll(List.of("--bind", git.toString(), "/checkout/.git"));
                    }
                }
                args.addAll(List.of("/usr/bin/node", "/opt/qwen/cli.js", "managed-runtime-bootstrap"));
                if (checkout == null) {
                    args.add("--help");
                }
                command = List.copyOf(args);
                group = LinuxRuntimeCgroup.create(groups, DigestUtils.sha256Hex(UUID.randomUUID().toString()));
            } catch (IOException error) {
                throw unavailable();
            }
        }

        @Override
        public String id() {
            return DigestUtils.sha256Hex(group.resourceId() + ":" + group.namespace() + ":" + group.rootKey() + ":" + group.unitKey());
        }

        @Override
        public synchronized byte[] dispatch(byte[] request) {
            if (consumed) {
                throw unavailable();
            }
            consumed = true;
            if (request == null || request.length > 65536 || !host.equals(LocalRuntimeStore.HostIdentity.linux())) {
                throw unavailable();
            }
            Process process = null;
            try {
                if (!imageMount.equals(requirePrivateMount(image))) {
                    throw unavailable();
                }
                var builder = new ProcessBuilder(command).directory(Path.of("/").toFile()).redirectError(ProcessBuilder.Redirect.DISCARD);
                builder.environment().clear();
                builder.environment().put("PATH", "/usr/bin:/bin");
                process = group.prepare(builder).start();
                group.awaitMember(process, Duration.ofSeconds(3));
                if (!group.onlyMember(process.pid())) {
                    throw unavailable();
                }
                byte[] reply = exchange(process, request);
                awaitEmpty(group, Duration.ofSeconds(2));
                // rmdir is the kernel's final empty-tree check; never infer sealing from a missing unit.
                Files.delete(groups.resolve("qwen-runtime-" + group.resourceId()));
                sealed = true;
                return reply;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw unavailable();
            } catch (IOException | ExecutionException | TimeoutException error) {
                throw unavailable();
            } finally {
                if (!sealed && process != null) {
                    boolean interrupted = Thread.interrupted();
                    try {
                        process.destroyForcibly();
                        group.killAndWait(Duration.ofSeconds(2));
                    } catch (IOException ignored) {
                        // Unsealed domains never satisfy the stop witness; do not mask the dispatch failure.
                    } finally {
                        if (interrupted) {
                            Thread.currentThread().interrupt();
                        }
                    }
                }
            }
        }

        @Override
        public synchronized boolean sealed() {
            return sealed;
        }

        @Override
        public synchronized void close() {
            consumed = true;
            if (!sealed) {
                boolean interrupted = Thread.interrupted();
                try {
                    group.removeEmpty();
                } finally {
                    if (interrupted) {
                        Thread.currentThread().interrupt();
                    }
                }
            }
        }
    }

    static void awaitEmpty(LinuxRuntimeCgroup group, Duration timeout) throws IOException, InterruptedException {
        // Process exit can precede the kernel's populated=0 notification.
        long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            if (group.empty()) {
                return;
            }
            Thread.sleep(25);
        }
        throw unavailable();
    }

    private static byte[] exchange(Process process, byte[] request)
            throws InterruptedException, ExecutionException, TimeoutException {
        var io = new FutureTask<byte[]>(() -> {
            try (var out = process.getOutputStream()) {
                out.write("start\n".getBytes(StandardCharsets.US_ASCII));
                out.write(request);
            }
            try (var in = process.getInputStream()) {
                return in.readNBytes(2097153);
            }
        });
        Thread.ofVirtual().name("workspace-git-exchange").start(io);
        byte[] bytes = io.get(30, TimeUnit.SECONDS);
        if (bytes.length > 2097152 || !process.waitFor(2, TimeUnit.SECONDS) || process.exitValue() != 0) {
            throw unavailable();
        }
        return bytes;
    }

    private static IllegalStateException unavailable() {
        return new IllegalStateException("Local Git supervision unavailable.");
    }
}
