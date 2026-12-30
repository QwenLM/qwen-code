package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import jdk.net.UnixDomainPrincipal;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;

import java.io.IOException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.StandardProtocolFamily;
import java.nio.ByteBuffer;
import java.nio.channels.SelectionKey;
import java.nio.channels.Selector;
import java.nio.channels.ServerSocketChannel;
import java.nio.channels.SocketChannel;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class CloneRelayTest {
    private static final Binding BASE = new Binding("t", "a", "v", "a".repeat(64), Path.of("/relay"),
            "1:2", "h", "b", "i", "b".repeat(64), 1);

    private static Inet4Address address(int first, int second) throws IOException {
        return (Inet4Address) InetAddress.getByAddress("github.com", new byte[]{(byte) first, (byte) second, 0, 1});
    }

    @Test
    void refusesSpecialRangesBeforeDialing() throws IOException {
        assertThat(CloneRelay.publicAddress(null)).isFalse();
        for (int[] prefix : new int[][]{{0, 0}, {10, 0}, {100, 64}, {100, 127}, {127, 0}, {169, 254},
                {172, 31}, {192, 168}, {192, 0}, {198, 19}, {198, 51}, {203, 0}, {224, 0}, {255, 255}}) {
            assertThat(CloneRelay.publicAddress(address(prefix[0], prefix[1]))).isFalse();
        }
        assertThat(CloneRelay.publicAddress(address(140, 82))).isTrue();
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void onlyLiveProofReachesListenerIdentityCheckAndExitLocksTheRelay() throws IOException {
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setProviderOptions(Map.of("git-clone-sha256", BASE.workerSha256()));
        var worker = new UnixDomainPrincipal(() -> "worker", () -> "group");
        for (String state : new String[]{"missing", "expired", "revoked", "replayed", "live"}) {
            var relay = new CloneRelay(BASE, settings, worker, address(140, 82));
            long ttl = TimeUnit.SECONDS.toNanos(30);
            long start = System.nanoTime() - (state.equals("expired") ? ttl : 0);
            var proof = new Proof(BASE, 1, start, ttl);
            if (!state.equals("missing")) {
                relay.renew(proof);
            }
            if (state.equals("revoked")) {
                relay.revoke();
            }
            if (state.equals("replayed")) {
                relay.renew(proof);
            }
            var listener = mock(ServerSocketChannel.class);
            relay.run(listener);
            verify(listener).close();
            verify(listener, never()).accept();
            if (state.equals("live")) {
                verify(listener).getLocalAddress();
            } else {
                verify(listener, never()).getLocalAddress();
            }
            relay.renew(new Proof(BASE, 2, System.nanoTime(), ttl));
            var replacement = mock(ServerSocketChannel.class);
            relay.run(replacement);
            verify(replacement, never()).getLocalAddress();
            verify(replacement).close();
        }
    }

    @Test
    void requiresHandshakeRecordAndClientHelloBeforeOpeningUpstream() {
        var pipe = new CloneRelay.Pipe();
        pipe.buffer.put(new byte[]{'C', 'O', 'N', 'N', 'E', 'C'});
        assertThat(pipe.clientHello()).isFalse();
        pipe.buffer.clear().put(new byte[]{22, 3, 1, 0, 64, 1});
        assertThat(pipe.clientHello()).isTrue();
        pipe.buffer.put(5, (byte) 2);
        assertThat(pipe.clientHello()).isFalse();
        pipe.buffer.put(5, (byte) 1).put(3, (byte) 65);
        assertThat(pipe.clientHello()).isFalse();
    }

    @Test
    void queuedHalfCloseDrainsAfterTokenRefillAndAllowsReply() throws IOException {
        var relay = liveRelay();
        var selector = mock(Selector.class);
        var client = mock(SocketChannel.class);
        var upstream = mock(SocketChannel.class);
        var session = relay.new Session(client);
        when(client.keyFor(selector)).thenReturn(mock(SelectionKey.class));
        when(upstream.keyFor(selector)).thenReturn(mock(SelectionKey.class));
        when(upstream.isConnected()).thenReturn(false, false, true);
        when(upstream.finishConnect()).thenReturn(false, true);
        byte[] hello = {22, 3, 1, 0, 3, 1, 2, 3};
        when(client.read(any(ByteBuffer.class))).thenAnswer(call -> {
            call.<ByteBuffer>getArgument(0).put(hello);
            return hello.length;
        }).thenReturn(-1);
        when(upstream.write(any(ByteBuffer.class))).thenAnswer(call -> {
            ByteBuffer bytes = call.getArgument(0);
            assertThat(bytes).isEqualTo(ByteBuffer.wrap(hello));
            bytes.position(bytes.limit());
            return hello.length;
        });
        when(upstream.read(any(ByteBuffer.class))).thenReturn(0).thenAnswer(call -> {
            call.<ByteBuffer>getArgument(0).put((byte) 9);
            return 1;
        }).thenReturn(-1);
        when(client.write(any(ByteBuffer.class))).thenAnswer(call -> {
            assertThat(call.<ByteBuffer>getArgument(0).get()).isEqualTo((byte) 9);
            return 1;
        });
        try (var channels = mockStatic(SocketChannel.class)) {
            channels.when(() -> SocketChannel.open(StandardProtocolFamily.INET)).thenReturn(upstream);
            long now = System.nanoTime();
            for (int i = 0; i < 16; i++) {
                assertThat(relay.dialAllowed(now)).isTrue();
            }
            assertThat(session.step(selector, now)).isTrue();
            assertThat(session.step(selector, now + TimeUnit.MILLISECONDS.toNanos(499))).isTrue();
            channels.verifyNoInteractions();
            verify(client).read(any(ByteBuffer.class));
            assertThat(session.step(selector, now + TimeUnit.MILLISECONDS.toNanos(500))).isTrue();
            verify(upstream).connect(new InetSocketAddress(address(140, 82), 443));
            verify(upstream, never()).write(any(ByteBuffer.class));
            assertThat(session.step(selector, now + TimeUnit.MILLISECONDS.toNanos(5499))).isTrue();
            assertThat(session.step(selector, now + TimeUnit.MILLISECONDS.toNanos(5550))).isTrue();
            assertThat(session.step(selector, now + TimeUnit.MILLISECONDS.toNanos(5600))).isFalse();
            var order = inOrder(upstream, client);
            order.verify(upstream).write(any(ByteBuffer.class));
            order.verify(upstream).shutdownOutput();
            order.verify(client).write(any(ByteBuffer.class));
            order.verify(client).shutdownOutput();
        }
    }

    @Test
    void partialHelloResetsIdleTimeOnlyWhenBytesArrive() throws IOException {
        var client = mock(SocketChannel.class);
        var session = liveRelay().new Session(client);
        var selector = mock(Selector.class);
        when(client.read(any(ByteBuffer.class))).thenAnswer(call -> {
            call.<ByteBuffer>getArgument(0).put(new byte[]{22, 3});
            return 2;
        }).thenAnswer(call -> {
            call.<ByteBuffer>getArgument(0).put(new byte[]{1, 0, 3});
            return 3;
        }).thenReturn(0);
        long now = System.nanoTime();
        assertThat(session.step(selector, now + TimeUnit.SECONDS.toNanos(100))).isTrue();
        assertThat(session.step(selector, now + TimeUnit.SECONDS.toNanos(200))).isTrue();
        assertThat(session.step(selector, now + TimeUnit.SECONDS.toNanos(319))).isTrue();
        assertThat(session.step(selector, now + TimeUnit.SECONDS.toNanos(320))).isFalse();
    }

    private static CloneRelay liveRelay() throws IOException {
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setProviderOptions(Map.of("git-clone-sha256", BASE.workerSha256()));
        var relay = new CloneRelay(BASE, settings, new UnixDomainPrincipal(() -> "worker", () -> "group"), address(140, 82));
        relay.renew(new Proof(BASE, 1, System.nanoTime(), TimeUnit.SECONDS.toNanos(30)));
        return relay;
    }

    @Test
    void halfCloseWaitsForPendingBytesAndLeavesReverseStreamOpen() throws IOException {
        var client = mock(SocketChannel.class);
        var upstream = mock(SocketChannel.class);
        var request = new CloneRelay.Pipe();
        request.buffer.put(new byte[]{1, 2, 3});
        when(client.read(any(ByteBuffer.class))).thenReturn(-1);
        when(upstream.write(any(ByteBuffer.class))).thenAnswer(call -> {
            ByteBuffer bytes = call.getArgument(0);
            assertThat(bytes.get()).isEqualTo((byte) 1);
            return 1;
        }).thenReturn(0).thenAnswer(call -> {
            ByteBuffer bytes = call.getArgument(0);
            assertThat(bytes.get()).isEqualTo((byte) 2);
            assertThat(bytes.get()).isEqualTo((byte) 3);
            return 2;
        });
        assertThat(request.transfer(client, upstream)).isTrue();
        assertThat(request.readOps()).isZero();
        assertThat(request.writeOps()).isNotZero();
        assertThat(request.transfer(client, upstream)).isFalse();
        verify(upstream, never()).shutdownOutput();
        assertThat(request.transfer(client, upstream)).isTrue();
        assertThat(request.done()).isTrue();
        verify(upstream).shutdownOutput();
        verify(client, never()).close();
        verify(upstream, never()).close();
        var response = new CloneRelay.Pipe();
        when(upstream.read(any(ByteBuffer.class))).thenAnswer(call -> {
            ByteBuffer bytes = call.getArgument(0);
            bytes.put((byte) 9);
            return 1;
        }).thenReturn(-1);
        when(client.write(any(ByteBuffer.class))).thenAnswer(call -> {
            ByteBuffer bytes = call.getArgument(0);
            assertThat(bytes.get()).isEqualTo((byte) 9);
            return 1;
        });
        assertThat(response.transfer(upstream, client)).isTrue();
        verify(client, never()).shutdownOutput();
        response.transfer(upstream, client);
        verify(client).shutdownOutput();
    }
}
