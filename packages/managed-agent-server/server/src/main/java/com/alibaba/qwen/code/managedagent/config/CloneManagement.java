package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneAuthorizationConfiguration.AuthenticatedManager;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import jdk.net.ExtendedSocketOptions;
import jdk.net.UnixDomainPrincipal;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.Channel;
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
    private synchronized boolean begin(Runnable disconnect) {
        if (revoke != null || stopped.getCount() == 0) {
            return false;
        }
        revoke = Objects.requireNonNull(disconnect);
        deadline = System.nanoTime() + LIMIT;
        return true;
    }

    private final CountDownLatch first = new CountDownLatch(1);
    private final CountDownLatch stopped = new CountDownLatch(1);
    private volatile Channel active;
    private volatile long deadline;
    private volatile boolean delivered;
    private Runnable revoke;

    CloneManagement(Endpoint pin) {
        this.pin = pin;
    }

    @Override
    public AutoCloseable subscribe(Binding binding, Consumer<Proof> renew, Runnable disconnect) {
        if (!begin(disconnect)) {
            disconnect.run();
            return null;
        }
        boolean ready = false;
        try {
            require(binding.equals(pin.binding()));
            Thread.ofVirtual().name("clone-management-client").start(() -> receive(renew));
            ready = first.await(LIMIT, TimeUnit.NANOSECONDS) && delivered && live();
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
        try (SocketChannel socket = SocketChannel.open(StandardProtocolFamily.UNIX)) {
            watch(socket);
            pin.check();
            socket.connect(UnixDomainSocketAddress.of(pin.path()));
            pin.authenticate(socket, false);
            for (long sequence = 1; live(); sequence++) {
                pin.check();
                byte[] prefix = pin.prefix(sequence);
                UUID challenge = UUID.randomUUID();
                byte[] request = ByteBuffer.allocate(prefix.length + 16).put(prefix)
                        .putLong(challenge.getMostSignificantBits()).putLong(challenge.getLeastSignificantBits()).array();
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
        require(response.remaining() == request.length + 8 && response.slice(0, request.length).equals(ByteBuffer.wrap(request)));
        long ttl = response.getLong(request.length);
        require(ttl > 0 && ttl <= MAX_TTL);
        return new Proof(binding, sequence, tick, ttl);
    }

    private static void idle(SocketChannel socket, long expiry) throws IOException {
        socket.configureBlocking(false);
        try (var selector = Selector.open()) {
            socket.register(selector, SelectionKey.OP_READ);
            long wait = Math.min(TimeUnit.SECONDS.toNanos(1), (expiry - System.nanoTime()) / 2);
            require(wait > 0 && selector.select(Math.max(1, TimeUnit.NANOSECONDS.toMillis(wait))) == 0
                    && !Thread.currentThread().isInterrupted());
        }
        socket.configureBlocking(true);
    }

    void serve(ServerSocketChannel listener, Authority authority, Runnable disconnect) {
        try (listener) {
            if (!begin(disconnect)) {
                disconnect.run();
                return;
            }
            watch(listener);
            require(authority != null);
            pin.check();
            require(UnixDomainSocketAddress.of(pin.path()).equals(listener.getLocalAddress()));
            try (SocketChannel socket = listener.accept()) {
                active = socket;
                listener.close();
                require(live());
                pin.authenticate(socket, true);
                for (long sequence = 1; live(); sequence++) {
                    byte[] prefix = pin.prefix(sequence);
                    byte[] request = read(socket, prefix.length + 16).array();
                    require(Arrays.equals(prefix, 0, prefix.length, request, 0, prefix.length));
                    pin.check();
                    require(live());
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
            close();
        }
    }

    private void watch(Channel channel) throws IOException {
        active = channel;
        require(live());
        Thread.ofVirtual().name("clone-management-deadline").start(() -> {
            try {
                while (live() && !stopped.await(deadline - System.nanoTime(), TimeUnit.NANOSECONDS)) {
                    // A completed exchange may have moved the deadline.
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } finally {
                close();
            }
        });
    }

    private void advance(long tick, long ttl) throws IOException {
        long now = System.nanoTime();
        require(live() && now - tick >= 0 && now - tick < ttl);
        deadline = now + Math.min(LIMIT, ttl - (now - tick));
    }

    private boolean live() {
        return stopped.getCount() != 0 && deadline - System.nanoTime() > 0;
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

    @Override
    public void close() {
        boolean notify;
        synchronized (this) {
            notify = stopped.getCount() != 0;
            if (notify) {
                stopped.countDown();
            }
        }
        first.countDown();
        try {
            if (active != null) {
                active.close();
            }
        } catch (IOException failure) {
            System.getLogger(CloneManagement.class.getName()).log(System.Logger.Level.WARNING,
                    "Clone management cleanup unconfirmed");
        }
        if (notify && revoke != null) {
            try {
                revoke.run();
            } catch (RuntimeException | AssertionError | LinkageError failure) {
                System.getLogger(CloneManagement.class.getName()).log(System.Logger.Level.WARNING,
                        "Clone management disconnect callback failed");
            }
        }
    }
}
