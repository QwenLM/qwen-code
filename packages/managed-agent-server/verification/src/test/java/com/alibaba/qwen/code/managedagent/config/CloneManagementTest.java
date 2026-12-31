package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Endpoint;
import com.alibaba.qwen.code.managedagent.config.CloneManagement.Role;
import jdk.net.ExtendedSocketOptions;
import jdk.net.UnixDomainPrincipal;
import org.junit.jupiter.api.Test;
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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIOException;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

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

    @Test
    void closeReleasesSocketBeforeCallbackAndConcurrentCloseIsNotBlocked() throws Exception {
        var socket = mock(SocketChannel.class);
        var activeField = CloneManagement.class.getDeclaredField("active");
        activeField.setAccessible(true);
        var revokeField = CloneManagement.class.getDeclaredField("revoke");
        revokeField.setAccessible(true);
        var enteredCallback = new CountDownLatch(1);
        var releaseCallback = new CountDownLatch(1);
        var channel = new CloneManagement(endpoint);
        activeField.set(channel, socket);
        revokeField.set(channel, (Runnable) () -> {
            enteredCallback.countDown();
            try {
                releaseCallback.await(5, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        var first = Thread.ofVirtual().start(channel::close);
        assertThat(enteredCallback.await(2, TimeUnit.SECONDS)).isTrue();
        verify(socket).close();
        var second = Thread.ofVirtual().start(channel::close);
        second.join(2000);
        assertThat(second.isAlive()).isFalse();
        releaseCallback.countDown();
        first.join(2000);
        assertThat(first.isAlive()).isFalse();
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void synchronousDeliveryIdleRenewalAndManagerLoss(@TempDir Path directory) throws Exception {
        Path path = directory.resolve("management");
        // Same-JVM transport fixture only; real distinct accounts and protected directories need deployment tests.
        var pin = spy(new Endpoint(Role.SERVER, PIN, path, 1, 3, manager, client));
        doNothing().when(pin).check();
        doNothing().when(pin).authenticate(any(), anyBoolean());
        var proofs = new LinkedBlockingQueue<Proof>();
        var lost = new CountDownLatch(1);
        var exits = new AtomicInteger();
        try (var listener = ServerSocketChannel.open(StandardProtocolFamily.UNIX);
                var issuer = new CloneManagement(pin); var subscriber = new CloneManagement(pin)) {
            listener.bind(UnixDomainSocketAddress.of(path), 1);
            var serving = Thread.ofVirtual().name("test-clone-management").start(() ->
                    issuer.serve(listener, ignored -> TimeUnit.SECONDS.toNanos(10), exits::incrementAndGet));
            assertThat(subscriber.subscribe(PIN, proofs::add, lost::countDown)).isSameAs(subscriber);
            assertThat(proofs.remove().sequence()).isOne();
            assertThat(proofs.poll(4, TimeUnit.SECONDS).sequence()).isEqualTo(2);
            issuer.close();
            assertThat(lost.await(3, TimeUnit.SECONDS)).isTrue();
            serving.join(3000);
            assertThat(serving.isAlive()).isFalse();
            assertThat(listener.isOpen()).isFalse();
            assertThat(exits.get()).isOne();
        }
    }
}
