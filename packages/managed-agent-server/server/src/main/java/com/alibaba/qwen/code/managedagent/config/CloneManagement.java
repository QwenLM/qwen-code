package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.AuthenticatedManager;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import jdk.net.ExtendedSocketOptions;
import jdk.net.UnixDomainPrincipal;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.DataOutputStream;
import java.io.IOException;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.SelectionKey;
import java.nio.channels.Selector;
import java.nio.channels.ServerSocketChannel;
import java.nio.channels.SocketChannel;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFileAttributes;
import java.util.Arrays;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.LockSupport;
import java.util.function.Consumer;

final class CloneManagement implements AuthenticatedManager, AutoCloseable {
    private static final long LIMIT = TimeUnit.SECONDS.toNanos(5);
    private static final long MAX_TTL = TimeUnit.SECONDS.toNanos(30);

    enum Role { SERVER, RELAY }

    interface Authority {
        // Independently recheck process, ownership, listener and enforced policy. Never use request claims.
        long remainingNanos(Endpoint pin);
    }

    record Endpoint(Role role, Binding binding, Path path, long device, long inode,
            UnixDomainPrincipal manager, UnixDomainPrincipal client) {
        void check() throws IOException {
            require("Linux".equals(System.getProperty("os.name")) && role != null && binding.valid()
                    && path.isAbsolute() && path.equals(path.toRealPath()) && !path.equals(binding.socket())
                    && device != 0 && inode != 0);
            var lookup = path.getFileSystem().getUserPrincipalLookupService();
            require(manager.user().equals(lookup.lookupPrincipalByName("root"))
                    && !manager.user().equals(client.user()) && !manager.group().equals(client.group()));
            for (Path item = path; item != null; item = item.getParent()) {
                var attrs = Files.readAttributes(item, "unix:uid,mode,dev,ino", LinkOption.NOFOLLOW_LINKS);
                int mode = (int) attrs.get("mode");
                require((int) attrs.get("uid") == 0);
                if (item.equals(path)) {
                    require(mode == 0140660 && device == (long) attrs.get("dev") && inode == (long) attrs.get("ino")
                            && client.group().equals(Files.readAttributes(path,
                                    PosixFileAttributes.class, LinkOption.NOFOLLOW_LINKS).group()));
                } else {
                    require((mode & 0170022) == 0040000);
                }
            }
        }

        void authenticate(SocketChannel socket, boolean accepting) throws IOException {
            require((accepting ? client : manager).equals(socket.getOption(ExtendedSocketOptions.SO_PEERCRED)));
        }

        byte[] prefix(long sequence) throws IOException {
            require(sequence > 0);
            var bytes = new ByteArrayOutputStream();
            try (var out = new DataOutputStream(bytes)) {
                out.writeUTF("clone-management/1");
                out.writeUTF(role.name());
                for (String value : new String[]{binding.tenant(), binding.actor(), binding.version(),
                        binding.workerSha256(), binding.socket().toString(), binding.identity(), binding.hostId(),
                        binding.bootId(), binding.instanceId(), binding.policySha256()}) {
                    require(value.length() <= 1024);
                    out.writeUTF(value);
                }
                out.writeLong(binding.generation());
                out.writeLong(sequence);
            }
            return bytes.toByteArray();
        }
    }

    private final Endpoint pin;
    private final CountDownLatch first = new CountDownLatch(1);
    private final CountDownLatch stopped = new CountDownLatch(1);
    private final CountDownLatch closed = new CountDownLatch(1);
    private ServerSocketChannel listener;
    private SocketChannel active;
    private Selector selector;
    private volatile Thread watchdog;
    private Thread closingThread;
    private volatile long deadline;
    private volatile boolean delivered;
    private Runnable revoke;

    CloneManagement(Endpoint pin) {
        this.pin = pin;
    }

    private synchronized boolean begin(Runnable disconnect, ServerSocketChannel boundListener) {
        if (revoke != null || stopped.getCount() == 0) {
            return false;
        }
        revoke = Objects.requireNonNull(disconnect);
        listener = boundListener;
        deadline = System.nanoTime() + LIMIT;
        watchdog = Thread.ofVirtual().name("clone-management-deadline").start(this::watch);
        return true;
    }

    @Override
    public AutoCloseable subscribe(Binding binding, Consumer<Proof> renew, Runnable disconnect) {
        if (!begin(disconnect, null)) {
            disconnect.run();
            return null;
        }
        long startupDeadline = deadline;
        boolean ready = false;
        try {
            require(binding.equals(pin.binding()));
            Thread.ofVirtual().name("clone-management-client").start(() -> receive(renew));
            ready = first.await(startupDeadline - System.nanoTime(), TimeUnit.NANOSECONDS) && delivered && live();
            return ready ? this : null;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return null;
        } catch (IOException unavailable) {
            return null;
        } finally {
            if (!ready) {
                close();
            }
        }
    }

    private void receive(Consumer<Proof> renew) {
        try (SocketChannel socket = openSocket()) {
            pin.check();
            socket.connect(UnixDomainSocketAddress.of(pin.path()));
            pin.authenticate(socket, false);
            for (long sequence = 1; live(); sequence++) {
                pin.check();
                byte[] prefix = pin.prefix(sequence);
                UUID challenge = UUID.randomUUID();
                byte[] request = ByteBuffer.allocate(prefix.length + 16).put(prefix)
                        .putLong(challenge.getMostSignificantBits()).putLong(challenge.getLeastSignificantBits()).array();
                beginExchange(sequence);
                long tick = System.nanoTime();
                require(live());
                write(socket, ByteBuffer.wrap(request));
                Proof proof = reply(pin.binding(), sequence, tick, request, read(socket, request.length + 8));
                require(live() && proof.live(System.nanoTime()));
                renew.accept(proof);
                advance(tick, proof.ttlNanos());
                delivered = true;
                first.countDown();
                idle(socket, tick + proof.ttlNanos());
            }
        } catch (IOException | RuntimeException | AssertionError | LinkageError failure) {
            // Never expose endpoint or identity details.
        } finally {
            close();
        }
    }

    static Proof reply(Binding binding, long sequence, long tick, byte[] request, ByteBuffer response) throws IOException {
        require(response.position() == 0 && response.remaining() == request.length + 8
                && response.slice(0, request.length).equals(ByteBuffer.wrap(request)));
        long ttl = response.getLong(request.length);
        require(ttl > 0 && ttl <= MAX_TTL);
        return new Proof(binding, sequence, tick, ttl);
    }

    private void idle(SocketChannel socket, long expiry) throws IOException {
        socket.configureBlocking(false);
        try (var ready = openSelector()) {
            socket.register(ready, SelectionKey.OP_READ);
            long wait = Math.min(TimeUnit.SECONDS.toNanos(1), (expiry - System.nanoTime()) / 2);
            require(wait > 0 && ready.select(Math.max(1, TimeUnit.NANOSECONDS.toMillis(wait))) == 0
                    && !Thread.currentThread().isInterrupted());
        } finally {
            socket.configureBlocking(true);
        }
    }

    void serve(ServerSocketChannel listener, Authority authority, Runnable disconnect) {
        boolean started = false;
        try {
            started = begin(disconnect, listener);
            if (!started) {
                disconnect.run();
                return;
            }
            require(authority != null);
            pin.check();
            require(UnixDomainSocketAddress.of(pin.path()).equals(listener.getLocalAddress()));
            try (SocketChannel socket = nextClient(listener)) {
                listener.close();
                require(live());
                for (long sequence = 1; live(); sequence++) {
                    byte[] prefix = pin.prefix(sequence);
                    byte[] request = read(socket, prefix.length + 16).array();
                    require(Arrays.equals(prefix, 0, prefix.length, request, 0, prefix.length));
                    beginExchange(sequence);
                    pin.check();
                    long ttl = Math.min(MAX_TTL, authority.remainingNanos(pin));
                    long tick = System.nanoTime();
                    require(ttl > 0 && live() && System.nanoTime() - tick < ttl);
                    write(socket, ByteBuffer.allocate(request.length + 8).put(request).putLong(ttl).flip());
                    advance(tick, ttl);
                }
            }
        } catch (IOException | RuntimeException | AssertionError | LinkageError failure) {
            // Never expose endpoint or identity details.
        } finally {
            if (started) {
                close();
            } else if (this.listener != listener) {
                closeTransport(listener);
            }
        }
    }

    private SocketChannel nextClient(ServerSocketChannel listener) throws IOException {
        try (var ready = openSelector()) {
            listener.configureBlocking(false);
            listener.register(ready, SelectionKey.OP_ACCEPT);
            while (live()) {
                ready.select();
                require(!Thread.currentThread().isInterrupted());
                ready.selectedKeys().clear();
                SocketChannel candidate = acceptReady(listener);
                if (candidate == null) {
                    continue;
                }
                try {
                    pin.authenticate(candidate, true);
                    return candidate;
                } catch (IOException | RuntimeException refused) {
                    candidate.close();
                }
            }
        }
        throw new IOException("Clone management refused");
    }

    private synchronized SocketChannel openSocket() throws IOException {
        require(live());
        active = SocketChannel.open(StandardProtocolFamily.UNIX);
        return active;
    }

    private synchronized Selector openSelector() throws IOException {
        require(live());
        selector = Selector.open();
        return selector;
    }

    private synchronized SocketChannel acceptReady(ServerSocketChannel listener) throws IOException {
        require(live());
        // The listener is nonblocking so accept and socket ownership can change under the same lock as close.
        active = listener.accept();
        return active;
    }

    private void watch() {
        while (live()) {
            LockSupport.parkNanos(deadline - System.nanoTime());
        }
        close();
    }

    private void beginExchange(long sequence) throws IOException {
        long now = System.nanoTime();
        require(live(now));
        if (sequence > 1) {
            deadline = now + LIMIT;
            LockSupport.unpark(watchdog);
        }
    }

    private void advance(long tick, long ttl) throws IOException {
        long now = System.nanoTime();
        require(live(now) && now - tick >= 0 && now - tick < ttl);
        deadline = now + Math.min(LIMIT, ttl - (now - tick));
        LockSupport.unpark(watchdog);
    }

    private boolean live() {
        return live(System.nanoTime());
    }

    private boolean live(long now) {
        return stopped.getCount() != 0 && deadline - now > 0;
    }

    private static ByteBuffer read(SocketChannel socket, int size) throws IOException {
        ByteBuffer data = ByteBuffer.allocate(size);
        while (data.hasRemaining()) {
            require(socket.read(data) > 0);
        }
        return data.flip();
    }

    private static void write(SocketChannel socket, ByteBuffer data) throws IOException {
        while (data.hasRemaining()) {
            require(socket.write(data) > 0);
        }
    }

    private static void require(boolean allowed) throws IOException {
        if (!allowed) {
            throw new IOException("Clone management refused");
        }
    }

    private static void closeTransport(Closeable transport) {
        try {
            if (transport != null) {
                transport.close();
            }
        } catch (IOException | RuntimeException failure) {
            System.getLogger(CloneManagement.class.getName()).log(System.Logger.Level.WARNING,
                    "Clone management cleanup unconfirmed");
        }
    }

    @Override
    public void close() {
        boolean closer;
        Thread owner;
        synchronized (this) {
            closer = stopped.getCount() != 0;
            if (closer) {
                stopped.countDown();
                closingThread = Thread.currentThread();
            }
            owner = closingThread;
        }
        if (!closer) {
            if (owner != Thread.currentThread()) {
                boolean interrupted = false;
                while (true) {
                    try {
                        closed.await();
                        break;
                    } catch (InterruptedException ignored) {
                        interrupted = true;
                    }
                }
                if (interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            return;
        }
        try {
            first.countDown();
            LockSupport.unpark(watchdog);
            closeTransport(selector);
            closeTransport(listener);
            closeTransport(active);
            try {
                if (revoke != null) {
                    revoke.run();
                }
            } catch (RuntimeException failure) {
                System.getLogger(CloneManagement.class.getName()).log(System.Logger.Level.WARNING,
                        "Clone management revoke callback failed");
            }
        } finally {
            closed.countDown();
        }
    }
}
