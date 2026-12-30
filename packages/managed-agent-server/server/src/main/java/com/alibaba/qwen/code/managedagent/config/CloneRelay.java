package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import jdk.net.ExtendedSocketOptions;
import jdk.net.UnixDomainPrincipal;

import java.io.IOException;
import java.net.Inet4Address;
import java.net.InetSocketAddress;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.SelectionKey;
import java.nio.channels.Selector;
import java.nio.channels.ServerSocketChannel;
import java.nio.channels.SocketChannel;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;

final class CloneRelay {
    private static final System.Logger LOG = System.getLogger(CloneRelay.class.getName());
    private static final int HELLO_PREFIX_BYTES = 6;
    private static final double DIAL_BURST = 16;
    private static final double DIAL_PER_SECOND = 2;
    private final Binding binding;
    private final CloneEgressLease lease;
    private final UnixDomainPrincipal worker;
    private final Inet4Address github;
    private final LongSupplier clock;
    private boolean peerRefused;
    private double dialTokens = DIAL_BURST;
    private long dialRefill;

    CloneRelay(Binding binding, ManagedAgentSettings settings, UnixDomainPrincipal worker, Inet4Address github) {
        this(binding, settings, worker, github, System::nanoTime);
    }

    CloneRelay(Binding binding, ManagedAgentSettings settings, UnixDomainPrincipal worker, Inet4Address github,
            LongSupplier clock) {
        this.binding = binding;
        this.lease = new CloneEgressLease(binding, settings, clock);
        this.worker = worker;
        this.github = github;
        this.clock = clock;
        dialRefill = clock.getAsLong();
    }

    void renew(Proof proof) {
        lease.renew(proof);
    }

    void revoke() {
        lease.revoke();
    }

    private static void stopped(String reason) {
        LOG.log(System.Logger.Level.WARNING, "clone relay stopped: {0}", reason);
    }

    private static void sessionEnded(String reason) {
        LOG.log(System.Logger.Level.DEBUG, "clone relay session ended: {0}", reason);
    }

    private static void closeChannels(SocketChannel client, SocketChannel upstream) {
        try (client; upstream) {
            // Close both channels even if one close fails.
        } catch (IOException failure) {
            LOG.log(System.Logger.Level.WARNING, "clone relay session cleanup failed: close");
        }
    }

    boolean dialAllowed() {
        long now = clock.getAsLong();
        dialTokens = Math.min(DIAL_BURST, dialTokens + (now - dialRefill) * DIAL_PER_SECOND / 1_000_000_000d);
        dialRefill = now;
        if (dialTokens < 1) {
            return false;
        }
        dialTokens -= 1;
        return true;
    }

    private boolean live() {
        return binding != null && lease.githubOnly(binding.tenant(), binding.actor(), binding.version(),
                binding.socket(), binding.identity());
    }

    static boolean publicAddress(Inet4Address address) {
        if (address == null || address.isLoopbackAddress() || address.isLinkLocalAddress() || address.isSiteLocalAddress()) {
            return false;
        }
        byte[] bytes = address.getAddress();
        int first = Byte.toUnsignedInt(bytes[0]);
        int second = Byte.toUnsignedInt(bytes[1]);
        return first > 0 && first < 224 && !(first == 100 && second >= 64 && second <= 127)
                && !(first == 192 && (second == 0 || second == 88))
                && !(first == 198 && (second == 18 || second == 19 || second == 51))
                && !(first == 203 && second == 0);
    }

    private boolean protectedListener(ServerSocketChannel listener) throws IOException {
        Path socket = binding.socket();
        if (!UnixDomainSocketAddress.of(socket).equals(listener.getLocalAddress()) || !socket.equals(socket.toRealPath())) {
            return false;
        }
        for (Path path = socket; path != null; path = path.getParent()) {
            var attributes = Files.readAttributes(path, "unix:uid,mode,dev,ino");
            int mode = (int) attributes.get("mode");
            if ((int) attributes.get("uid") != 0 || (path.equals(socket) ? mode != 0140660 : (mode & 0022) != 0)) {
                return false;
            }
            if (path.equals(socket) && !binding.identity().equals(Long.toUnsignedString((long) attributes.get("dev"))
                    + ":" + Long.toUnsignedString((long) attributes.get("ino")))) {
                return false;
            }
        }
        return true;
    }

    boolean canAdmit(SocketChannel client, int active) {
        boolean peer;
        try {
            peer = worker.equals(client.getOption(ExtendedSocketOptions.SO_PEERCRED));
        } catch (IOException unavailable) {
            peer = false;
        }
        if (!peer) {
            if (!peerRefused) {
                peerRefused = true;
                LOG.log(System.Logger.Level.WARNING, "clone relay refused: peer");
            } else {
                LOG.log(System.Logger.Level.DEBUG, "clone relay refused: peer");
            }
            return false;
        }
        if (active >= 8) {
            sessionEnded("capacity");
            return false;
        }
        return live();
    }

    synchronized void run(ServerSocketChannel listener) throws IOException {
        List<Session> sessions = new ArrayList<>();
        try (listener; Selector selector = Selector.open()) {
            if (!live()) {
                stopped("authority");
                return;
            }
            if (!"Linux".equals(System.getProperty("os.name"))) {
                stopped("host");
                return;
            }
            if (worker == null) {
                stopped("peer");
                return;
            }
            if (!publicAddress(github) || !"github.com".equals(new InetSocketAddress(github, 443).getHostString())) {
                stopped("target");
                return;
            }
            if (!protectedListener(listener)) {
                stopped("listener");
                return;
            }
            listener.configureBlocking(false);
            listener.register(selector, SelectionKey.OP_ACCEPT);
            long checked = clock.getAsLong();
            while (!Thread.currentThread().isInterrupted() && listener.isOpen()) {
                if (!live()) {
                    stopped("authority");
                    return;
                }
                selector.select(50);
                selector.selectedKeys().clear();
                if (!live()) {
                    stopped("authority");
                    return;
                }
                long now = clock.getAsLong();
                if (now - checked >= TimeUnit.MILLISECONDS.toNanos(50)) {
                    if (!protectedListener(listener)) {
                        stopped("listener");
                        return;
                    }
                    checked = now;
                }
                SocketChannel client = listener.accept();
                if (client != null) {
                    try {
                        if (!protectedListener(listener)) {
                            stopped("listener");
                            return;
                        }
                        if (canAdmit(client, sessions.size())) {
                            client.configureBlocking(false);
                            client.register(selector, SelectionKey.OP_READ);
                            sessions.add(new Session(client));
                            client = null;
                        }
                    } finally {
                        if (client != null) {
                            closeChannels(client, null);
                        }
                    }
                }
                for (var iterator = sessions.iterator(); iterator.hasNext();) {
                    Session session = iterator.next();
                    try {
                        if (session.step(selector)) {
                            continue;
                        }
                    } catch (IOException disconnected) {
                        // A broken stream must not tear down unrelated clones.
                    }
                    session.close();
                    iterator.remove();
                }
            }
            stopped(Thread.currentThread().isInterrupted() ? "interrupted" : "closed");
        } catch (IOException failure) {
            stopped("io");
            throw failure;
        } finally {
            revoke();
            sessions.forEach(Session::close);
        }
    }

    final class Session {
        private final SocketChannel client;
        private final Pipe request = new Pipe();
        private final Pipe response = new Pipe();
        private final long start = clock.getAsLong();
        private long progress = start;
        private long connectStart;
        private SocketChannel upstream;

        Session(SocketChannel client) {
            this.client = client;
        }

        boolean step(Selector selector) throws IOException {
            long now = clock.getAsLong();
            if (!live()) {
                return false;
            }
            if (now - start >= TimeUnit.MINUTES.toNanos(20)) {
                sessionEnded("lifetime");
                return false;
            }
            if (now - progress >= TimeUnit.SECONDS.toNanos(120)) {
                sessionEnded("idle");
                return false;
            }
            if (upstream == null && request.buffer.position() < HELLO_PREFIX_BYTES) {
                int read = client.read(request.buffer);
                if (read <= 0) {
                    return read == 0;
                }
                progress = now;
                if (request.buffer.position() < HELLO_PREFIX_BYTES) {
                    return true;
                }
            }
            if (upstream == null) {
                if (!request.clientHello() || !live()) {
                    return false;
                }
                if (!dialAllowed()) {
                    client.keyFor(selector).interestOps(0);
                    return true;
                }
                upstream = SocketChannel.open(StandardProtocolFamily.INET);
                upstream.configureBlocking(false);
                upstream.register(selector, SelectionKey.OP_CONNECT);
                connectStart = now;
                synchronized (lease) {
                    if (!live()) {
                        return false;
                    }
                    upstream.connect(new InetSocketAddress(github, 443));
                }
            }
            if (!upstream.isConnected()) {
                if (now - connectStart >= TimeUnit.SECONDS.toNanos(5)) {
                    sessionEnded("connect-timeout");
                    return false;
                }
                if (!upstream.finishConnect()) {
                    client.keyFor(selector).interestOps(0);
                    return true;
                }
            }
            synchronized (lease) {
                if (!live()) {
                    return false;
                }
                boolean sent = request.transfer(client, upstream);
                if (!live()) {
                    return false;
                }
                if (response.transfer(upstream, client) || sent) {
                    progress = now;
                }
            }
            client.keyFor(selector).interestOps(request.readOps() | response.writeOps());
            upstream.keyFor(selector).interestOps(response.readOps() | request.writeOps());
            return !request.done() || !response.done();
        }

        void close() {
            closeChannels(client, upstream);
        }
    }

    static final class Pipe {
        final ByteBuffer buffer = ByteBuffer.allocate(16384);
        private boolean eof;

        boolean clientHello() {
            int size = Short.toUnsignedInt(buffer.getShort(3));
            return buffer.get(0) == 22 && buffer.get(1) == 3 && (buffer.get(2) == 1 || buffer.get(2) == 3)
                    && size > 0 && size <= buffer.capacity() && buffer.get(5) == 1;
        }

        boolean transfer(SocketChannel source, SocketChannel target) throws IOException {
            if (done()) {
                return false;
            }
            int read = readOps() == 0 ? 0 : source.read(buffer);
            eof |= read < 0;
            buffer.flip();
            int written = buffer.hasRemaining() ? target.write(buffer) : 0;
            buffer.compact();
            if (done()) {
                target.shutdownOutput();
            }
            return read > 0 || written > 0;
        }

        int readOps() {
            return !eof && buffer.hasRemaining() ? SelectionKey.OP_READ : 0;
        }

        int writeOps() {
            return buffer.position() > 0 ? SelectionKey.OP_WRITE : 0;
        }

        boolean done() {
            return eof && buffer.position() == 0;
        }
    }
}
