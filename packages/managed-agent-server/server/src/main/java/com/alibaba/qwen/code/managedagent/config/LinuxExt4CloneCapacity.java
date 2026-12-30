package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.ManagedGitCloneConfiguration.CloneCapacity;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongSupplier;

public final class LinuxExt4CloneCapacity implements CloneCapacity {
    public record Expected(Path root, long maxBytes, UUID boot, long mountNamespace, long mountId,
            String device, long diskSequence, UUID partition, UUID filesystem, long sectors) {
    }

    record Evidence(String boot, String namespace, String rootDevice, long inode, String diskSequence,
            String sectors, Path node, Path partitionLink, Path filesystemLink, String mounts) {
        boolean matches(Expected pin) {
            return boot.equals(pin.boot().toString()) && pin.mountNamespace() > 0
                    && namespace.equals("mnt:[" + pin.mountNamespace() + "]") && pin.mountId() > 0
                    && rootDevice.equals(pin.device()) && inode == 2 && pin.diskSequence() > 0
                    && diskSequence.equals(Long.toString(pin.diskSequence()))
                    && sectors.equals(Long.toString(pin.sectors())) && node.equals(partitionLink)
                    && node.equals(filesystemLink) && mounted(pin, mounts);
        }
    }

    private static final System.Logger LOG = System.getLogger(LinuxExt4CloneCapacity.class.getName());
    private final Expected expected;
    private final Callable<Evidence> probe;
    private final LongSupplier nanoClock;
    private final Semaphore slots = new Semaphore(4);
    private final AtomicLong lastConfig = new AtomicLong();
    private final AtomicLong lastSkip = new AtomicLong();
    private final AtomicLong lastMismatch = new AtomicLong();
    private final AtomicLong lastLate = new AtomicLong();
    private final AtomicLong lastFailure = new AtomicLong();

    public LinuxExt4CloneCapacity(Expected expected) {
        this(expected, () -> inspect(expected), System::nanoTime);
    }

    LinuxExt4CloneCapacity(Expected expected, Callable<Evidence> probe) {
        this(expected, probe, System::nanoTime);
    }

    LinuxExt4CloneCapacity(Expected expected, Callable<Evidence> probe, LongSupplier nanoClock) {
        this.expected = expected;
        this.probe = probe;
        this.nanoClock = Objects.requireNonNull(nanoClock, "nanoClock");
    }

    @Override
    public boolean hardLimit(Path creationRoot, long maxBytes) {
        if (expected == null) {
            warn(lastConfig, "Clone capacity check has no pinned expectation.", null);
            return false;
        }
        if (creationRoot == null) {
            return false;
        }
        if (!creationRoot.equals(expected.root()) || maxBytes != expected.maxBytes()
                || expected.sectors() <= 0 || expected.sectors() > maxBytes / 512) {
            warn(lastConfig, "Clone capacity check skipped: request does not match the pinned partition.", null);
            return false;
        }
        if (Thread.currentThread().isInterrupted() || !slots.tryAcquire()) {
            warn(lastSkip, "Clone capacity check skipped: cancellation or saturation.", null);
            return false;
        }
        long deadline = nanoClock.getAsLong() + TimeUnit.MILLISECONDS.toNanos(500);
        var sampledAt = new AtomicLong(Long.MAX_VALUE);
        var task = new FutureTask<>(() -> {
            Evidence evidence = probe.call();
            sampledAt.set(nanoClock.getAsLong());
            return evidence.matches(expected);
        });
        try {
            Thread.ofVirtual().name("clone-capacity").start(() -> {
                try {
                    task.run();
                } finally {
                    // A blocked kernel read can outlive cancellation.
                    slots.release();
                }
            });
        } catch (RuntimeException unavailable) {
            slots.release();
            warn(lastFailure, "Clone capacity probe could not start.", unavailable);
            return false;
        }
        try {
            if (task.get(deadline - nanoClock.getAsLong(), TimeUnit.NANOSECONDS)) {
                long sampled = sampledAt.get();
                if (sampled - deadline < 0 && !Thread.currentThread().isInterrupted()) {
                    return true;
                }
                if (sampled - deadline >= 0) {
                    warn(lastLate, "Clone capacity denied: evidence was sampled after the deadline.", null);
                } else {
                    warn(lastSkip, "Clone capacity denied: caller was cancelled after sampling.", null);
                }
            } else {
                warn(lastMismatch, "Clone capacity denied: evidence does not match the pinned identity.", null);
            }
            return false;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        } catch (ExecutionException | TimeoutException unavailable) {
            warn(lastFailure, "Clone capacity probe failed.", unavailable);
            return false;
        } finally {
            task.cancel(true);
        }
    }

    private void warn(AtomicLong window, String message, Throwable failure) {
        long now = System.currentTimeMillis();
        long last = window.get();
        if (now - last >= TimeUnit.MINUTES.toMillis(1) && window.compareAndSet(last, now)) {
            if (failure == null) {
                LOG.log(System.Logger.Level.WARNING, message);
            } else {
                LOG.log(System.Logger.Level.WARNING, message, failure);
            }
        }
    }

    static Map<String, Object> rootAttributes(Path root, int uid) throws IOException {
        if (!root.equals(root.toRealPath())) {
            throw new IOException("Noncanonical Clone root");
        }
        if (uid <= 0) {
            throw new IOException("Invalid Clone service UID");
        }
        var stat = Files.readAttributes(root, "unix:mode,uid,dev,ino", LinkOption.NOFOLLOW_LINKS);
        if ((int) stat.get("uid") != uid || (int) stat.get("mode") != 040700) {
            throw new IOException("Invalid Clone root");
        }
        for (Path parent = root.getParent(); parent != null; parent = parent.getParent()) {
            var attrs = Files.readAttributes(parent, "unix:mode,uid,dev", LinkOption.NOFOLLOW_LINKS);
            if ((int) attrs.get("uid") != 0 || ((int) attrs.get("mode") & 0170022) != 040000
                    || attrs.get("dev").equals(stat.get("dev"))) {
                throw new IOException("Unprotected Clone ancestor");
            }
        }
        return stat;
    }

    private static Evidence inspect(Expected pin) throws IOException {
        Path root = pin.root();
        if (!"Linux".equals(System.getProperty("os.name")) || !root.toString().matches("/[a-zA-Z0-9._/-]+")
                || !pin.device().matches("[1-9][0-9]{0,3}:(0|[1-9][0-9]{0,6})")) {
            throw new IOException("Invalid Clone partition binding");
        }
        var stat = rootAttributes(root, (int) Files.getAttribute(Path.of("/proc/thread-self"), "unix:uid"));
        Path part = Path.of("/sys/dev/block", pin.device()).toRealPath();
        Path disk = part.getParent();
        String name = part.getFileName().toString();
        String drive = disk.getFileName().toString();
        if (!part.toString().startsWith("/sys/devices/pci") || part.toString().contains("/usb")
                || !disk.getParent().endsWith("block")
                || !drive.matches("sd[a-z]+") || !name.matches(drive + "[1-9][0-9]*")
                || !value(part.resolve("partition")).equals(name.substring(drive.length()))
                || !value(part.resolve("dev")).equals(pin.device())) {
            throw new IOException("Unsupported Clone partition");
        }
        Path node = Path.of("/dev", name);
        var block = Files.readAttributes(node, "unix:mode,rdev", LinkOption.NOFOLLOW_LINKS);
        if (((int) block.get("mode") & 0170000) != 060000 || !device((long) block.get("rdev")).equals(pin.device())) {
            throw new IOException("Unexpected Clone device");
        }
        return new Evidence(value(Path.of("/proc/sys/kernel/random/boot_id")),
                Files.readSymbolicLink(Path.of("/proc/thread-self/ns/mnt")).toString(),
                device((long) stat.get("dev")), (long) stat.get("ino"), value(disk.resolve("diskseq")),
                value(part.resolve("size")), node, Path.of("/dev/disk/by-partuuid", pin.partition().toString()).toRealPath(),
                Path.of("/dev/disk/by-uuid", pin.filesystem().toString()).toRealPath(),
                read(Path.of("/proc/thread-self/mountinfo"), 1048576));
    }

    static String device(long dev) {
        return ((dev >> 8) & 0xfff) + ":" + ((dev & 0xff) | ((dev >> 12) & 0xfff00));
    }

    static boolean mounted(Expected pin, String table) {
        String root = pin.root().toString();
        boolean found = false;
        for (String line : table.split("\n")) {
            String[] fields = line.split(" ");
            if (fields.length < 10 || !"-".equals(fields[fields.length - 4]) || !fields[4].startsWith("/")) {
                return false;
            }
            if (fields[4].startsWith(root + "/")) {
                return false;
            }
            if (fields[4].equals(root) || fields[2].equals(pin.device())) {
                if (found || fields.length != 10 || !fields[0].equals(Long.toString(pin.mountId()))
                        || !fields[2].equals(pin.device()) || !fields[3].equals("/") || !fields[4].equals(root)
                        || !writable(fields[5]) || !fields[7].equals("ext4") || !writable(fields[9])) {
                    return false;
                }
                found = true;
            }
        }
        return found;
    }

    private static boolean writable(String options) {
        return options.equals("rw") || options.startsWith("rw,");
    }

    private static String value(Path path) throws IOException {
        String text = read(path, 128);
        return text.substring(0, text.length() - 1);
    }

    private static String read(Path path, int limit) throws IOException {
        try (var input = Files.newInputStream(path)) {
            byte[] bytes = input.readNBytes(limit + 1);
            if (bytes.length == 0 || bytes.length > limit || bytes[bytes.length - 1] != '\n') {
                throw new IOException("Incomplete Clone capacity evidence");
            }
            return new String(bytes, StandardCharsets.UTF_8);
        }
    }
}
