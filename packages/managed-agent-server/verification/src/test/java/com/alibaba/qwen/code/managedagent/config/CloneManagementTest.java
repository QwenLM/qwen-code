package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Endpoint;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Role;
import jdk.net.ExtendedSocketOptions;
import jdk.net.UnixDomainPrincipal;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.StandardProtocolFamily;
import java.net.UnixDomainSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.ServerSocketChannel;
import java.nio.channels.SocketChannel;
import java.nio.file.Path;
import java.nio.file.attribute.GroupPrincipal;
import java.nio.file.attribute.UserPrincipal;
import java.util.ArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIOException;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@Timeout(value = 15, unit = TimeUnit.SECONDS)
class CloneManagementTest {
    private static final Binding PIN = new Binding("t", "a", "v", "a".repeat(64), Path.of("/data"), "1:2",
            "host", "boot", "instance", "b".repeat(64), 3);
    private final UnixDomainPrincipal manager = new UnixDomainPrincipal(mock(UserPrincipal.class), mock(GroupPrincipal.class));
    private final UnixDomainPrincipal client = new UnixDomainPrincipal(mock(UserPrincipal.class), mock(GroupPrincipal.class));
    private final Endpoint endpoint = new Endpoint(Role.SERVER, PIN, Path.of("/management"), 1, 3, manager, client);

    @Test
    void eachSideRequiresItsOwnPeerAndPrimaryGroup() throws IOException {
        var socket = mock(SocketChannel.class);
        when(socket.getOption(ExtendedSocketOptions.SO_PEERCRED)).thenReturn(manager, manager, client, client,
                new UnixDomainPrincipal(client.user(), manager.group()));
        endpoint.authenticate(socket, false);
        assertThatIOException().isThrownBy(() -> endpoint.authenticate(socket, true));
        endpoint.authenticate(socket, true);
        assertThatIOException().isThrownBy(() -> endpoint.authenticate(socket, false));
        assertThatIOException().isThrownBy(() -> endpoint.authenticate(socket, true));
    }

    @Test
    void exactRoundAndChallengeOnly() throws IOException {
        byte[] prefix = endpoint.prefix(1);
        byte[] request = ByteBuffer.allocate(prefix.length + 16).put(prefix).putLong(42).putLong(7).array();
        var answer = ByteBuffer.allocate(request.length + 8).put(request).putLong(100).flip();
        assertThat(CloneManagement.reply(PIN, 1, 40, request, answer)).isEqualTo(new Proof(PIN, 1, 40, 100));
        for (int i = 0; i < request.length; i++) {
            byte[] changed = request.clone();
            changed[i] ^= 1;
            assertThatIOException().isThrownBy(() -> CloneManagement.reply(PIN, 1, 40, changed, answer));
        }
        assertThat(endpoint.prefix(2)).isNotEqualTo(prefix);
        assertThatIOException().isThrownBy(() -> endpoint.prefix(0));
        for (long ttl : new long[]{0, -1, 30_000_000_001L}) {
            answer.putLong(request.length, ttl);
            assertThatIOException().isThrownBy(() -> CloneManagement.reply(PIN, 1, 40, request, answer));
        }
    }

    @Test
    void differentGenerationConsumesSubscriptionWithoutDelivery() {
        var channel = new CloneManagement(endpoint);
        var stale = new Binding("t", "a", "v", "a".repeat(64), Path.of("/data"), "1:2",
                "host", "boot", "instance", "b".repeat(64), 2);
        var losses = new AtomicInteger();
        var proofs = new LinkedBlockingQueue<Proof>();
        assertThat(channel.subscribe(stale, proofs::add, losses::incrementAndGet)).isNull();
        channel.close();
        assertThat(losses.get()).isOne();
        assertThat(channel.subscribe(PIN, proofs::add, losses::incrementAndGet)).isNull();
        assertThat(losses.get()).isEqualTo(2);
        assertThat(proofs).isEmpty();
    }

    private static Endpoint stubbedPin(Path path) throws IOException {
        var pin = spy(new Endpoint(Role.SERVER, PIN, path, 1, 3,
                new UnixDomainPrincipal(mock(UserPrincipal.class), mock(GroupPrincipal.class)),
                new UnixDomainPrincipal(mock(UserPrincipal.class), mock(GroupPrincipal.class))));
        doNothing().when(pin).check();
        doNothing().when(pin).authenticate(any(), anyBoolean());
        return pin;
    }

    private static void readFully(SocketChannel socket, ByteBuffer buffer) throws IOException {
        while (buffer.hasRemaining()) {
            assertThat(socket.read(buffer)).isPositive();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void synchronousDeliveryIdleRenewalAndManagerLoss(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        var proofs = new LinkedBlockingQueue<Proof>();
        var lost = new CountDownLatch(1);
        var exits = new AtomicInteger();
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin); var subscriber = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 1);
            var serving = Thread.ofVirtual().name("test-clone-management").start(() ->
                    issuer.serve(listener, ignored -> TimeUnit.SECONDS.toNanos(10), exits::incrementAndGet));
            assertThat(subscriber.subscribe(PIN, proofs::add, lost::countDown)).isSameAs(subscriber);
            assertThat(proofs.remove().sequence()).isOne();
            Proof second = proofs.poll(4, TimeUnit.SECONDS);
            assertThat(second).isNotNull();
            assertThat(second.sequence()).isEqualTo(2);
            verify(pin, atLeastOnce()).check();
            verify(pin, atLeastOnce()).authenticate(any(), eq(false));
            verify(pin, atLeastOnce()).authenticate(any(), eq(true));
            issuer.close();
            assertThat(lost.await(3, TimeUnit.SECONDS)).isTrue();
            serving.join(3000);
            assertThat(serving.isAlive()).isFalse();
            assertThat(listener.isOpen()).isFalse();
            assertThat(exits.get()).isOne();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void shortenedAuthorityDeadlineClosesBeforeOldWatchdogExpiry(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        var exited = new CountDownLatch(1);
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 2);
            var serving = Thread.ofVirtual().start(() ->
                    issuer.serve(listener, ignored -> 200_000_000L, exited::countDown));
            try (SocketChannel raw = SocketChannel.open(UnixDomainSocketAddress.of(pin.path()))) {
                byte[] prefix = pin.prefix(1);
                byte[] request = ByteBuffer.allocate(prefix.length + 16).put(prefix).putLong(1).putLong(2).array();
                raw.write(ByteBuffer.wrap(request));
                ByteBuffer response = ByteBuffer.allocate(request.length + 8);
                readFully(raw, response);
                assertThat(response.getLong(request.length)).isEqualTo(200_000_000L);
                assertThat(exited.await(2, TimeUnit.SECONDS)).isTrue();
            }
            serving.join(3000);
            assertThat(serving.isAlive()).isFalse();
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void firstLeaseCannotExtendManagerStartupDeadline(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        var starting = new CountDownLatch(1);
        var checkedAuthority = new AtomicBoolean();
        var proofs = new LinkedBlockingQueue<Proof>();
        doAnswer(invocation -> {
            starting.countDown();
            return null;
        }).when(pin).check();
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin); var subscriber = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 1);
            var serving = Thread.ofVirtual().start(() -> issuer.serve(listener, ignored -> {
                checkedAuthority.set(true);
                try {
                    Thread.sleep(3000);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return 0;
                }
                return TimeUnit.SECONDS.toNanos(10);
            }, () -> {}));
            try {
                assertThat(starting.await(2, TimeUnit.SECONDS)).isTrue();
                Thread.sleep(2500);
                assertThat(subscriber.subscribe(PIN, proofs::add, () -> {})).isNull();
                assertThat(checkedAuthority.get()).isTrue();
                assertThat(proofs).isEmpty();
            } finally {
                subscriber.close();
                issuer.close();
                serving.join(3000);
            }
            assertThat(serving.isAlive()).isFalse();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void unauthenticatedCandidateDoesNotBlockAuthenticatedSubscriber(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        doThrow(IOException.class).doNothing().when(pin).authenticate(any(), eq(true));
        var proofs = new LinkedBlockingQueue<Proof>();
        var losses = new AtomicInteger();
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin); var subscriber = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 2);
            var serving = Thread.ofVirtual().start(() ->
                    issuer.serve(listener, ignored -> TimeUnit.SECONDS.toNanos(10), losses::incrementAndGet));
            try (SocketChannel intruder = SocketChannel.open(UnixDomainSocketAddress.of(pin.path()))) {
                assertThat(subscriber.subscribe(PIN, proofs::add, () -> {})).isSameAs(subscriber);
                assertThat(intruder.read(ByteBuffer.allocate(1))).isEqualTo(-1);
            }
            assertThat(listener.isOpen()).isFalse();
            assertThat(proofs.remove().sequence()).isOne();
            subscriber.close();
            serving.join(3000);
            assertThat(serving.isAlive()).isFalse();
            assertThat(losses.get()).isOne();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void tamperedRolePrefixRefusedPromptlyAndDisconnectsOnce(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        var losses = new AtomicInteger();
        var exited = new CountDownLatch(1);
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 2);
            var serving = Thread.ofVirtual().start(() ->
                    issuer.serve(listener, ignored -> TimeUnit.SECONDS.toNanos(10), () -> {
                        losses.incrementAndGet();
                        exited.countDown();
                    }));
            byte[] serverPrefix = pin.prefix(1);
            int roleOffset = indexOf(serverPrefix, new byte[]{'S', 'E', 'R', 'V', 'E', 'R'});
            assertThat(roleOffset).isPositive();
            byte[] bad = ByteBuffer.allocate(serverPrefix.length + 16).put(serverPrefix).putLong(9).putLong(9).array();
            bad[roleOffset] = 'X';
            try (SocketChannel raw = SocketChannel.open(UnixDomainSocketAddress.of(pin.path()))) {
                raw.write(ByteBuffer.wrap(bad));
                assertThat(raw.read(ByteBuffer.allocate(64))).isEqualTo(-1);
            }
            assertThat(exited.await(1, TimeUnit.SECONDS)).isTrue();
            serving.join(3000);
            assertThat(serving.isAlive()).isFalse();
            assertThat(listener.isOpen()).isFalse();
            assertThat(losses.get()).isOne();
        }
    }

    private static int indexOf(byte[] haystack, byte[] needle) {
        for (int i = 0; i <= haystack.length - needle.length; i++) {
            boolean match = true;
            for (int j = 0; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) {
                    match = false;
                    break;
                }
            }
            if (match) {
                return i;
            }
        }
        return -1;
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void secondServeRejectionKeepsFirstSessionAlive(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("first"));
        var proofs = new LinkedBlockingQueue<Proof>();
        var firstLosses = new AtomicInteger();
        var secondLosses = new AtomicInteger();
        try (var listener1 = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var listener2 = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin); var subscriber = new CloneManagement(pin)) {
            listener1.bind(UnixDomainSocketAddress.of(pin.path()), 1);
            listener2.bind(UnixDomainSocketAddress.of(directory.resolve("second")), 1);
            var firstServe = Thread.ofVirtual().start(() ->
                    issuer.serve(listener1, ignored -> TimeUnit.SECONDS.toNanos(10), firstLosses::incrementAndGet));
            assertThat(subscriber.subscribe(PIN, proofs::add, () -> {})).isSameAs(subscriber);
            assertThat(proofs.poll(2, TimeUnit.SECONDS)).isNotNull();
            issuer.serve(listener2, ignored -> TimeUnit.SECONDS.toNanos(10), secondLosses::incrementAndGet);
            assertThat(secondLosses.get()).isOne();
            assertThat(listener2.isOpen()).isFalse();
            assertThat(firstLosses.get()).isZero();
            assertThat(proofs.poll(2, TimeUnit.SECONDS)).isNotNull();
            assertThat(firstLosses.get()).isZero();
            subscriber.close();
            firstServe.join(3000);
            assertThat(firstServe.isAlive()).isFalse();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void replayedSequenceRefusedAndDisconnectsOnce(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        var losses = new AtomicInteger();
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 2);
            var serving = Thread.ofVirtual().start(() ->
                    issuer.serve(listener, ignored -> TimeUnit.SECONDS.toNanos(10), losses::incrementAndGet));
            try (SocketChannel raw = SocketChannel.open(UnixDomainSocketAddress.of(pin.path()))) {
                byte[] prefix = pin.prefix(1);
                byte[] first = ByteBuffer.allocate(prefix.length + 16).put(prefix).putLong(7).putLong(8).array();
                raw.write(ByteBuffer.wrap(first));
                ByteBuffer answer = ByteBuffer.allocate(first.length + 8);
                readFully(raw, answer);
                answer.flip();
                assertThat(CloneManagement.reply(PIN, 1, 10, first, answer).sequence()).isOne();
                raw.write(ByteBuffer.wrap(first));
                assertThat(raw.read(ByteBuffer.allocate(64))).isEqualTo(-1);
            }
            serving.join(3000);
            assertThat(serving.isAlive()).isFalse();
            assertThat(losses.get()).isOne();
        }
    }

    @Test
    void crossSequenceReplyRejected() throws Exception {
        byte[] p1 = endpoint.prefix(1);
        byte[] p2 = endpoint.prefix(2);
        byte[] r1 = ByteBuffer.allocate(p1.length + 16).put(p1).putLong(1).putLong(2).array();
        byte[] r2 = ByteBuffer.allocate(p2.length + 16).put(p2).putLong(1).putLong(2).array();
        var answer1 = ByteBuffer.allocate(r1.length + 8).put(r1).putLong(100).flip();
        assertThatIOException().isThrownBy(() -> CloneManagement.reply(PIN, 1, 5, r2, answer1));
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void reentrantCloseFromRevokeReturnsImmediately(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        var losses = new AtomicInteger();
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 1);
            var serving = Thread.ofVirtual().start(() -> issuer.serve(listener,
                    ignored -> TimeUnit.SECONDS.toNanos(10), () -> {
                        issuer.close();
                        losses.incrementAndGet();
                    }));
            try (SocketChannel raw = SocketChannel.open(UnixDomainSocketAddress.of(pin.path()))) {
                Thread.sleep(100);
            }
            Thread closer = new Thread(issuer::close);
            closer.start();
            closer.join(2000);
            assertThat(closer.isAlive()).isFalse();
            serving.join(2000);
            assertThat(serving.isAlive()).isFalse();
            assertThat(losses.get()).isOne();
        }
    }

    @Test
    @EnabledOnOs({OS.LINUX, OS.MAC})
    void closeDuringAuthenticationClosesListenerBeforeRevocation(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        var authenticating = new LinkedBlockingQueue<SocketChannel>();
        var finishAuthentication = new CountDownLatch(1);
        var listenerOpenAtRevocation = new AtomicBoolean(true);
        doAnswer(invocation -> {
            authenticating.add(invocation.getArgument(0));
            finishAuthentication.await(5, TimeUnit.SECONDS);
            return null;
        }).when(pin).authenticate(any(), eq(true));
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 1);
            var serving = Thread.ofVirtual().start(() -> issuer.serve(listener, ignored -> 0,
                    () -> listenerOpenAtRevocation.set(listener.isOpen())));
            try (SocketChannel peer = SocketChannel.open(UnixDomainSocketAddress.of(pin.path()))) {
                var candidate = authenticating.poll(2, TimeUnit.SECONDS);
                assertThat(candidate).isNotNull();
                issuer.close();
                assertThat(candidate.isOpen()).isFalse();
                assertThat(listenerOpenAtRevocation.get()).isFalse();
                assertThat(listener.isOpen()).isFalse();
            } finally {
                finishAuthentication.countDown();
                serving.join(2000);
            }
            assertThat(serving.isAlive()).isFalse();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void concurrentCloseWaitsForRevokeAndRunsItOnce(@TempDir Path directory) throws Exception {
        var pin = stubbedPin(directory.resolve("management"));
        var revokeStarted = new CountDownLatch(1);
        var finishRevoke = new CountDownLatch(1);
        var losses = new AtomicInteger();
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(pin.path()), 2);
            var serving = Thread.ofVirtual().start(() -> issuer.serve(listener, ignored -> TimeUnit.SECONDS.toNanos(10), () -> {
                revokeStarted.countDown();
                try {
                    finishRevoke.await();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                losses.incrementAndGet();
            }));
            var threads = new ArrayList<Thread>();
            try (SocketChannel raw = SocketChannel.open(UnixDomainSocketAddress.of(pin.path()))) {
                byte[] prefix = pin.prefix(1);
                byte[] request = ByteBuffer.allocate(prefix.length + 16).put(prefix).putLong(3).putLong(4).array();
                raw.write(ByteBuffer.wrap(request));
                readFully(raw, ByteBuffer.allocate(request.length + 8));
                for (int i = 0; i < 4; i++) {
                    var thread = Thread.ofVirtual().start(issuer::close);
                    threads.add(thread);
                }
                assertThat(revokeStarted.await(2, TimeUnit.SECONDS)).isTrue();
                Thread.sleep(100);
                assertThat(threads).allMatch(Thread::isAlive);
                finishRevoke.countDown();
            } finally {
                finishRevoke.countDown();
            }
            for (var thread : threads) {
                thread.join(2000);
                assertThat(thread.isAlive()).isFalse();
            }
            serving.join(2000);
            assertThat(serving.isAlive()).isFalse();
            assertThat(losses.get()).isOne();
        }
    }
}
