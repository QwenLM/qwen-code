package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.host.MacOsHostIdentity;
import com.alibaba.qwen.code.runtimebroker.host.RuntimeStateFiles;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.codec.digest.HmacAlgorithms;
import org.apache.commons.codec.digest.HmacUtils;

import java.io.IOException;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.nio.file.attribute.UserPrincipal;
import java.time.Instant;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/** Private local-disk authority; its records never contain worker credentials. */
final class LocalRuntimeStore {
    private static final int RECORD_LIMIT = 64 * 1024;
    private static final Set<String> RECORD_KEYS =
            Set.of("version", "handle", "state", "pid", "started", "endpoint");
    private static final Set<String> POOLED_RECORD_KEYS =
            Set.of("version", "handle", "state", "pid", "started", "endpoint", "pooled");
    private static final Set<Path> IN_FLIGHT = ConcurrentHashMap.newKeySet();
    private final Path directory;
    private final UserPrincipal owner;
    private final HostIdentity identity;
    private final Path cgroupRoot;
    private final Path privateRootfs;

    record HostIdentity(String hostId, String bootId, String pidNamespace, String timeNamespace) {
        HostIdentity {
            if (hostId == null || !hostId.matches("[0-9a-f]{32}")
                    || bootId == null || !bootId.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
                    || !("macos".equals(pidNamespace) && "macos".equals(timeNamespace))
                    && (pidNamespace == null || !pidNamespace.matches("pid:\\[[0-9]+\\]")
                    || timeNamespace == null || !timeNamespace.matches("time:\\[[0-9]+\\]"))) {
                throw new IllegalArgumentException("Local host/boot identity is invalid");
            }
        }

        static HostIdentity current() {
            if (!"Mac OS X".equals(System.getProperty("os.name"))) {
                return linux();
            }
            try {
                return new HostIdentity(MacOsHostIdentity.machineId().replace("-", "").toLowerCase(Locale.ROOT),
                        MacOsHostIdentity.bootId(), "macos", "macos");
            } catch (IOException error) {
                throw new IllegalStateException("macOS hardware or boot-session identity is unavailable", error);
            }
        }

        static HostIdentity linux() {
            try {
                return new HostIdentity(Files.readString(Path.of("/etc/machine-id")).strip(),
                        Files.readString(Path.of("/proc/sys/kernel/random/boot_id")).strip(),
                        Files.readSymbolicLink(Path.of("/proc/self/ns/pid")).toString(),
                        Files.readSymbolicLink(Path.of("/proc/self/ns/time")).toString());
            } catch (IOException | IllegalArgumentException error) {
                if (!"Linux".equals(System.getProperty("os.name"))) {
                    throw new IllegalStateException("Durable local-process mode requires Linux"
                            + " (os.name='" + System.getProperty("os.name") + "'); opt out with"
                            + " runtime-broker.durable-local-process=false and"
                            + " runtime-broker.trusted-local-reboot-recovery=false.", error);
                }
                throw identityUnavailable(error);
            }
        }

        /** Malformed or unreadable identity fails closed into one operator-facing error. */
        static IllegalStateException identityUnavailable(Throwable cause) {
            return new IllegalStateException("Trusted Linux host/boot identity is unavailable"
                    + " (/etc/machine-id, /proc/sys/kernel/random/boot_id,"
                    + " /proc/self/ns/pid, /proc/self/ns/time); durable local-process mode requires it."
                    + " Opt out with runtime-broker.durable-local-process=false and"
                    + " runtime-broker.trusted-local-reboot-recovery=false.", cause);
        }
    }

    enum State { INTENT, LAUNCHING, REGISTERED, READY, RETIRING, RETIRED }

    record Registration(RuntimeResourceHandle handle, State state, long pid, String started, URI endpoint,
            boolean pooled) {
        Registration(RuntimeResourceHandle handle, State state, long pid, String started, URI endpoint) {
            this(handle, state, pid, started, endpoint, false);
        }

        Registration {
            if (pooled && handle != null && RuntimeProviderKinds.isLocalProcessCgroup(handle)) {
                throw new IllegalArgumentException("Cgroup worker cannot be a pooled registration");
            }
            if (handle == null || !supported(handle) || state == null
                    || pid < 0 || (pid == 0) != (started == null)
                    || ((state == State.REGISTERED || state == State.READY) && pid == 0)
                    || ((state == State.INTENT || state == State.LAUNCHING) && pid != 0)
                    || (state == State.RETIRING
                            && (endpoint != null || !RuntimeProviderKinds.isLocalProcessCgroup(handle)))
                    || (state == State.READY && endpoint == null)) {
                throw new IllegalArgumentException("Invalid local worker registration");
            }
            if (started != null) {
                if ("Linux".equals(System.getProperty("os.name"))) {
                    if (!started.matches("ticks:[0-9]+")) {
                        throw new IllegalArgumentException("Invalid Linux process start identity");
                    }
                    Long.parseLong(started.substring(6));
                } else {
                    if (!started.startsWith("instant:")) {
                        throw new IllegalArgumentException("Invalid process start identity");
                    }
                    Instant.parse(started.substring(8));
                }
            }
            if (endpoint != null && (!"http".equals(endpoint.getScheme())
                    || !"127.0.0.1".equals(endpoint.getHost())
                    || !BrokerValues.requireOrigin(endpoint, "endpoint").equals(endpoint))) {
                throw new IllegalArgumentException("Invalid local worker endpoint");
            }
        }

        Registration withState(State next) {
            return new Registration(handle, next, pid, started, endpoint, pooled);
        }

        ProcessHandle process() {
            if (pid == 0) {
                return null;
            }
            return ProcessHandle.of(pid).filter(process -> process.isAlive()
                    && started.equals(startIdentity(process))).orElse(null);
        }

        boolean processAbsent() {
            if (pid == 0) {
                return false;
            }
            if ("Linux".equals(System.getProperty("os.name"))) {
                return linuxProcessAbsent(Path.of("/proc", Long.toString(pid), "stat"), started);
            }
            ProcessHandle process = ProcessHandle.of(pid).orElse(null);
            String observed = process == null ? null : startIdentity(process);
            return process == null || !process.isAlive()
                    || observed != null && !observed.equals(started);
        }
    }

    static boolean linuxProcessAbsent(Path stat, String expected) {
        try {
            String text = Files.readString(stat);
            if (!expected.equals(linuxStartIdentity(text))) {
                return true;
            }
            char state = text.substring(text.lastIndexOf(')') + 1).strip().charAt(0);
            return state == 'Z' || state == 'X' || state == 'x';
        } catch (NoSuchFileException absent) {
            return true;
        } catch (IOException | IllegalArgumentException uncertain) {
            return Files.notExists(stat);
        }
    }

    static String startIdentity(ProcessHandle process) {
        if (!"Linux".equals(System.getProperty("os.name"))) {
            return process.info().startInstant().map(value -> "instant:" + value).orElse(null);
        }
        try {
            return linuxStartIdentity(Files.readString(Path.of("/proc", Long.toString(process.pid()), "stat")));
        } catch (IOException | IllegalArgumentException error) {
            return null;
        }
    }

    static String linuxStartIdentity(String stat) {
        int end = stat.lastIndexOf(')');
        String[] fields = end < 0 ? new String[0] : stat.substring(end + 1).strip().split("\\s+");
        if (fields.length < 20 || !fields[19].matches("[0-9]+")) {
            throw new IllegalArgumentException("Invalid Linux process start identity");
        }
        return "ticks:" + Long.parseLong(fields[19]);
    }

    LocalRuntimeStore(Path directory, HostIdentity identity) {
        this(directory, identity, null);
    }

    LocalRuntimeStore(Path directory, HostIdentity identity, Path cgroupRoot) {
        this(directory, identity, cgroupRoot, null);
    }

    LocalRuntimeStore(Path directory, HostIdentity identity, Path cgroupRoot, Path privateRootfs) {
        this.cgroupRoot = cgroupRoot;
        this.privateRootfs = privateRootfs;
        if (cgroupRoot != null) {
            try {
                LinuxRuntimeCgroup.validateRoot(cgroupRoot);
            } catch (IOException error) {
                throw new IllegalStateException("Local Runtime provider-options.cgroup-root is unavailable.", error);
            }
        }
        try {
            this.directory = directory.toAbsolutePath().normalize();
            this.identity = Objects.requireNonNull(identity);
            this.owner = RuntimeStateFiles.processOwner();
            Path current = this.directory;
            while (current != null) {
                if (Files.isSymbolicLink(current)) {
                    throw new IOException("Recovery path contains a symlink");
                }
                current = current.getParent();
            }
            if (!Files.exists(this.directory, LinkOption.NOFOLLOW_LINKS)) {
                try {
                    Files.createDirectory(this.directory, PosixFilePermissions.asFileAttribute(
                            PosixFilePermissions.fromString("rwx------")));
                    syncDirectory(this.directory.getParent());
                } catch (FileAlreadyExistsException ignored) {
                    // A second Broker initialized the directory; validate it below.
                }
            }
            validate(this.directory, true);
        } catch (IOException error) {
            throw new IllegalStateException("Private local Runtime state directory is unavailable"
                    + " at " + directory.toAbsolutePath().normalize()
                    + "; durable local-process mode requires an owner-private 0700 state directory."
                    + " Opt out with runtime-broker.durable-local-process=false and"
                    + " runtime-broker.trusted-local-reboot-recovery=false.", error);
        }
    }

    static boolean supported(RuntimeResourceHandle handle) {
        return handle != null && RuntimeProviderKinds.LOCAL_PROCESS.equals(handle.getKind())
                && (handle.getVersion() == 2 || RuntimeProviderKinds.isLocalProcessCgroup(handle));
    }

    byte[] poolKey(byte[] credentialKey) {
        return new HmacUtils(HmacAlgorithms.HMAC_SHA_256, credentialKey)
                .hmac("managed-runtime-pool/1:" + identity.hostId() + ":" + identity.bootId()
                        + ":" + identity.pidNamespace() + ":" + identity.timeNamespace());
    }

    boolean hasConfinement() {
        return cgroupRoot != null || privateRootfs != null;
    }

    <T> T locked(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle known, boolean create, Operation<T> operation) {
        String key = digest(seed.getProvisionRequestId().getBytes(StandardCharsets.UTF_8));
        Path lockPath = directory.resolve(key + ".lock");
        if (!IN_FLIGHT.add(lockPath)) {
            throw busy();
        }
        try {
            validate(directory, true);
            boolean createdLock = false;
            if (!Files.exists(lockPath, LinkOption.NOFOLLOW_LINKS)) {
                if (!create || known != null || Files.exists(directory.resolve(key + ".json"),
                        LinkOption.NOFOLLOW_LINKS)) {
                    throw blocked();
                }
                try {
                    Files.createFile(lockPath, PosixFilePermissions.asFileAttribute(
                            PosixFilePermissions.fromString("rw-------")));
                    syncDirectory(directory);
                    createdLock = true;
                } catch (FileAlreadyExistsException ignored) {
                    // Another Broker created the permanent lock inode.
                }
            }
            validate(lockPath, false);
            try (FileChannel channel = FileChannel.open(lockPath, StandardOpenOption.WRITE,
                    LinkOption.NOFOLLOW_LINKS); FileLock lock = channel.tryLock()) {
                if (lock == null) {
                    throw busy();
                }
                Resource resource = new Resource(key);
                Registration registration = resource.read();
                if (registration == null) {
                    if (!create || known != null || !createdLock) {
                        throw blocked();
                    }
                    Map<?, ?> recipe = null;
                    if (WorkspaceExecutionProfile.isConfined(request.getScope().getCapabilityDigest())) {
                        if (!request.isManagedContext() || cgroupRoot == null) {
                            throw WorkspaceExecutionProfile.confinementUnavailable();
                        }
                        recipe = currentPrivateRoot();
                    }
                    LinuxRuntimeCgroup unit = null;
                    if (cgroupRoot != null && request.isManagedContext()) {
                        String capability = request.getScope().getCapabilityDigest();
                        if (request.getIsolationKey() == null
                                || !WorkspaceExecutionProfile.admitsIsolationClass(request.getScope().getIsolationClass())
                                || !WorkspaceExecutionProfile.admitsCapabilityDigest(capability)
                                || ManagedExtensionExecutionProfile.admits(capability)) {
                            throw new RuntimeBrokerException(409, "runtime_placement_invalid",
                                    "The local cgroup profile requires a supported Session-exclusive Workspace binding.", false);
                        }
                        unit = LinuxRuntimeCgroup.create(cgroupRoot, key);
                    }
                    registration = new Registration(handle(request, seed, key, identity, unit, recipe),
                            State.INTENT, 0, null, null);
                    resource.save(registration);
                }
                RuntimeResourceHandle expected = handle(request, seed, key,
                        new HostIdentity((String) registration.handle().getValue().get("hostId"),
                                (String) registration.handle().getValue().get("bootId"),
                                (String) registration.handle().getValue().get("pidNamespace"),
                                (String) registration.handle().getValue().get("timeNamespace")),
                        RuntimeProviderKinds.isLocalProcessCgroup(registration.handle())
                                ? LinuxRuntimeCgroup.saved(registration.handle()) : null,
                        savedPrivateRoot(request, registration.handle()));
                if (!registration.handle().equals(expected)
                        || known != null && !known.equals(registration.handle())) {
                    throw blocked();
                }
                return operation.run(resource, registration);
            }
        } catch (IOException | IllegalArgumentException error) {
            throw new RuntimeBrokerException(409, "runtime_broker_recovery_blocked",
                    "Local Runtime identity cannot be verified.", false, error);
        } finally {
            IN_FLIGHT.remove(lockPath);
        }
    }

    boolean rebooted(Registration registration) {
        return "macos".equals(identity.pidNamespace())
                        == "macos".equals(registration.handle().getValue().get("pidNamespace"))
                && identity.hostId().equals(registration.handle().getValue().get("hostId"))
                && !identity.bootId().equals(registration.handle().getValue().get("bootId"));
    }

    Long registeredPid(String requestId, String handleJson) {
        if (requestId == null || handleJson == null) {
            return null;
        }
        try {
            Registration registration = new Resource(digest(requestId.getBytes(StandardCharsets.UTF_8))).read();
            if (registration != null
                    && registration.state() == State.READY && sameBoot(registration)
                    && registration.handle().toJson().equals(handleJson) && registration.process() != null) {
                return registration.pid();
            }
        } catch (IOException | RuntimeException unavailable) {
            // Diagnostics must not turn a missing or unverified registration into a live process.
        }
        return null;
    }

    boolean sameBoot(Registration registration) {
        return identity.hostId().equals(registration.handle().getValue().get("hostId"))
                && identity.bootId().equals(registration.handle().getValue().get("bootId"))
                && identity.pidNamespace().equals(registration.handle().getValue().get("pidNamespace"))
                && identity.timeNamespace().equals(registration.handle().getValue().get("timeNamespace"));
    }

    @FunctionalInterface
    interface Operation<T> {
        T run(Resource resource, Registration registration) throws IOException;
    }

    final class Resource {
        private final Path record;
        private final Path ready;

        private Resource(String key) {
            record = directory.resolve(key + ".json");
            ready = directory.resolve(key + ".ready");
        }

        Path createReady() throws IOException {
            Files.createFile(ready, PosixFilePermissions.asFileAttribute(
                    PosixFilePermissions.fromString("rw-------")));
            syncDirectory(directory);
            return ready;
        }

        byte[] readReady() throws IOException {
            validate(ready, false);
            byte[] bytes = readBounded(ready);
            for (int i = 0; i < bytes.length; i++) {
                if (bytes[i] == '\n') {
                    return Arrays.copyOf(bytes, i);
                }
            }
            return null;
        }

        private Registration read() throws IOException {
            if (!Files.exists(record, LinkOption.NOFOLLOW_LINKS)) {
                return null;
            }
            validate(record, false);
            try {
                Map<String, Object> value = JsonCodec.parseObject(readBounded(record), "local Runtime registration");
                boolean contained = Objects.equals(value.get("version"), 2);
                boolean keysMatch = value.keySet().equals(RECORD_KEYS)
                        || value.keySet().equals(POOLED_RECORD_KEYS);
                Object pooledValue = value.get("pooled");
                if (!keysMatch || (!value.keySet().contains("pooled") ? pooledValue != null
                        : !(pooledValue instanceof Boolean)) || !contained && !Objects.equals(value.get("version"), 1)) {
                    throw blocked();
                }
                return new Registration(RuntimeResourceHandle.fromJson(RuntimeProviderKinds.LOCAL_PROCESS,
                        contained ? RuntimeProviderKinds.LOCAL_PROCESS_CGROUP_HANDLE_VERSION : 2,
                        (String) value.get("handle")), State.valueOf((String) value.get("state")),
                        ((Number) value.get("pid")).longValue(),
                        "".equals(value.get("started")) ? null : (String) value.get("started"),
                        "".equals(value.get("endpoint")) ? null : URI.create((String) value.get("endpoint")),
                        Boolean.TRUE.equals(pooledValue));
            } catch (RuntimeException error) {
                throw blocked();
            }
        }

        void save(Registration registration) throws IOException {
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("version", RuntimeProviderKinds.isLocalProcessCgroup(registration.handle()) ? 2 : 1);
            value.put("handle", registration.handle().toJson());
            value.put("state", registration.state().name());
            value.put("pid", registration.pid());
            value.put("started", registration.started() == null ? "" : registration.started());
            value.put("endpoint", registration.endpoint() == null ? "" : registration.endpoint().toString());
            if (registration.pooled()) {
                value.put("pooled", true);
            }
            Path temporary = Files.createTempFile(directory, "registration-", ".tmp",
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            try {
                try (FileChannel channel = FileChannel.open(temporary, StandardOpenOption.WRITE,
                        LinkOption.NOFOLLOW_LINKS)) {
                    ByteBuffer bytes = ByteBuffer.wrap(JsonCodec.encode(value));
                    while (bytes.hasRemaining()) {
                        channel.write(bytes);
                    }
                    channel.force(true);
                }
                Files.move(temporary, record, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                syncDirectory(directory);
            } finally {
                Files.deleteIfExists(temporary);
            }
        }
    }

    private void validate(Path path, boolean isDirectory) throws IOException {
        RuntimeStateFiles.validate(path, isDirectory, owner);
    }

    private static byte[] readBounded(Path path) throws IOException {
        try (FileChannel channel = FileChannel.open(path, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
            if (channel.size() > RECORD_LIMIT) {
                throw new IOException("Recovery record exceeds its size limit");
            }
            ByteBuffer bytes = ByteBuffer.allocate(RECORD_LIMIT + 1);
            while (bytes.hasRemaining() && channel.read(bytes) != -1) {
                // Read no more than the bounded record even if the file grows.
            }
            if (bytes.position() > RECORD_LIMIT) {
                throw new IOException("Recovery record exceeds its size limit");
            }
            return Arrays.copyOf(bytes.array(), bytes.position());
        }
    }

    private static RuntimeResourceHandle handle(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            String key, HostIdentity identity, LinuxRuntimeCgroup unit, Map<?, ?> privateRoot) {
        RuntimeScope scope = request.getScope();
        Map<String, Object> values = new LinkedHashMap<>();
        values.put("resourceId", key);
        values.put("hostId", identity.hostId());
        values.put("bootId", identity.bootId());
        values.put("pidNamespace", identity.pidNamespace());
        values.put("timeNamespace", identity.timeNamespace());
        values.put("identityDigest", digest(JsonCodec.encode(List.of(seed.getProvisionRequestId(),
                seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(),
                scope.getTenantId(), scope.getWorkspaceId(), scope.getWorkspaceGeneration(), scope.getCanonicalCwd(),
                scope.getCapabilityDigest(), scope.getIsolationClass(), request.getProvisionerKind(),
                Objects.toString(request.getIsolationKey(), ""), Objects.toString(request.getStorageId(), "")))));
        if (unit != null) {
            unit.writeIdentity(values);
        }
        if (privateRoot != null) {
            values.put("privateRoot", privateRoot);
        }
        return new RuntimeResourceHandle(RuntimeProviderKinds.LOCAL_PROCESS,
                unit == null ? 2 : RuntimeProviderKinds.LOCAL_PROCESS_CGROUP_HANDLE_VERSION, values);
    }

    Map<String, Object> currentPrivateRoot() {
        if (privateRootfs == null) {
            throw WorkspaceExecutionProfile.confinementUnavailable();
        }
        try {
            Path bwrap = Path.of("/usr/bin/bwrap");
            if (!privateRootfs.equals(privateRootfs.toRealPath()) || !Files.isDirectory(privateRootfs)
                    || !bwrap.equals(bwrap.toRealPath()) || !Files.isExecutable(bwrap)) {
                throw WorkspaceExecutionProfile.confinementUnavailable();
            }
            return Map.of("version", 1, "rootfs", privateRootfs.toString(),
                    "rootfsIdentity", fileIdentity(privateRootfs), "bwrapIdentity", fileIdentity(bwrap));
        } catch (IOException error) {
            throw WorkspaceExecutionProfile.confinementUnavailable();
        }
    }

    private static String fileIdentity(Path path) throws IOException {
        var attributes = Files.readAttributes(path, "unix:dev,ino", LinkOption.NOFOLLOW_LINKS);
        return Long.toUnsignedString(((Number) attributes.get("dev")).longValue()) + ":"
                + Long.toUnsignedString(((Number) attributes.get("ino")).longValue());
    }

    private static Map<?, ?> savedPrivateRoot(RuntimeProvisionRequest request, RuntimeResourceHandle handle) {
        Object recipe = handle.getValue().get("privateRoot");
        if (WorkspaceExecutionProfile.isConfined(request.getScope().getCapabilityDigest())) {
            if (!RuntimeProviderKinds.isLocalProcessCgroup(handle) || !(recipe instanceof Map<?, ?> config)
                    || !com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol.validPrivateRoot(config)) {
                throw blocked();
            }
            return config;
        }
        if (recipe != null) {
            throw blocked();
        }
        return null;
    }

    private static String digest(byte[] bytes) {
        return DigestUtils.sha256Hex(bytes);
    }

    private static void syncDirectory(Path directory) throws IOException {
        try (FileChannel channel = FileChannel.open(directory, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
            channel.force(true);
        }
    }

    private static RuntimeBrokerException busy() {
        return new RuntimeBrokerException(503, "runtime_reconcile_in_progress", "Local Runtime identity is locked.", true);
    }

    static RuntimeBrokerException blocked() {
        return new RuntimeBrokerException(409, "runtime_broker_recovery_blocked",
                "Local Runtime identity cannot be verified.", false);
    }
}
