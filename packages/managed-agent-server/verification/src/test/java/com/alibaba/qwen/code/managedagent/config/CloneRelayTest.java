package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Binding;
import com.alibaba.qwen.code.managedagent.config.CloneEgressLease.Proof;
import jdk.net.ExtendedSocketOptions;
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
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class CloneRelayTest {
    private static final Binding BASE = new Binding("t", "a", "v", "a".repeat(64), Path.of("/relay"),
            "1:2", "h", "b", "i", "b".repeat(64), 1);
    private static final long TTL = TimeUnit.SECONDS.toNanos(30);
    private static final UnixDomainPrincipal WORKER = new UnixDomainPrincipal(() -> "worker", () -> "group");
    private long now;
    private long sequence;

    private static Inet4Address address(int first, int second) throws IOException {
        return (Inet4Address) InetAddress.getByAddress("github.com", new byte[]{(byte) first, (byte) second, 0, 1});
    }

    @Test
    void refusesSpecialRangesBeforeDialing() throws IOException {
        assertThat(CloneRelay.publicAddress(null)).isFalse();
        for (int[] prefix : new int[][]{{0, 0}, {10, 0}, {100, 64}, {100, 127}, {127, 0}, {169, 254},
                {172, 31}, {192, 168}, {192, 0}, {192, 88}, {198, 18}, {198, 19}, {198, 51}, {203, 0},
                {224, 0}, {255, 255}}) {
            assertThat(CloneRelay.publicAddress(address(prefix[0], prefix[1]))).isFalse();
        }
        for (int[] prefix : new int[][]{{100, 63}, {100, 128}, {140, 82}, {198, 17},
                {198, 20}, {203, 1}, {223, 255}}) {
            assertThat(CloneRelay.publicAddress(address(prefix[0], prefix[1]))).isTrue();
        }
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void onlyLiveProofReachesListenerIdentityCheckAndExitLocksTheRelay() throws IOException {
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setProviderOptions(Map.of("git-clone-sha256", BASE.workerSha256()));
        for (String state : new String[]{"missing", "expired", "revoked", "replayed", "live"}) {
            var relay = new CloneRelay(BASE, settings, WORKER, address(140, 82));
            long start = System.nanoTime() - (state.equals("expired") ? TTL : 0);
            var proof = new Proof(BASE, 1, start, TTL);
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
            relay.renew(new Proof(BASE, 2, System.nanoTime(), TTL));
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
        pipe.buffer.clear().put(new byte[]{22, 3, 1, 64, 0, 1});
        assertThat(pipe.clientHello()).isTrue();
        pipe.buffer.clear().put(new byte[]{22, 3, 1, 0, 0, 1});
        assertThat(pipe.clientHello()).isFalse();
        pipe.buffer.clear().put(new byte[]{22, 3, 3, 0, 64, 1});
        assertThat(pipe.clientHello()).isTrue();
    }

    @Test
    void idleRefillNeverExceedsSixteenDials() throws IOException {
        var relay = liveRelay();
        advanceWithRenewals(relay, TimeUnit.MINUTES.toNanos(1));
        for (int i = 0; i < 16; i++) {
            assertThat(relay.dialAllowed()).isTrue();
        }
        assertThat(relay.dialAllowed()).isFalse();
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
            for (int i = 0; i < 16; i++) {
                assertThat(relay.dialAllowed()).isTrue();
            }
            assertThat(session.step(selector)).isTrue();
            now = TimeUnit.MILLISECONDS.toNanos(499);
            assertThat(session.step(selector)).isTrue();
            channels.verifyNoInteractions();
            verify(client).read(any(ByteBuffer.class));
            now = TimeUnit.MILLISECONDS.toNanos(500);
            assertThat(session.step(selector)).isTrue();
            verify(upstream).connect(new InetSocketAddress(address(140, 82), 443));
            verify(upstream, never()).write(any(ByteBuffer.class));
            now += TimeUnit.SECONDS.toNanos(5) - 1;
            assertThat(session.step(selector)).isTrue();
            assertThat(session.step(selector)).isTrue();
            assertThat(session.step(selector)).isFalse();
            var order = inOrder(upstream, client);
            order.verify(upstream).write(any(ByteBuffer.class));
            order.verify(upstream).shutdownOutput();
            order.verify(client).write(any(ByteBuffer.class));
            order.verify(client).shutdownOutput();
        }
    }

    @Test
    void pendingConnectionExpiresAtFiveSecondsWithoutForwarding() throws IOException {
        var selector = mock(Selector.class);
        var client = mock(SocketChannel.class);
        var upstream = mock(SocketChannel.class);
        var session = liveRelay().new Session(client);
        when(client.keyFor(selector)).thenReturn(mock(SelectionKey.class));
        when(client.read(any(ByteBuffer.class))).thenAnswer(call -> {
            call.<ByteBuffer>getArgument(0).put(new byte[]{22, 3, 1, 0, 1, 1});
            return 6;
        });
        try (var channels = mockStatic(SocketChannel.class)) {
            channels.when(() -> SocketChannel.open(StandardProtocolFamily.INET)).thenReturn(upstream);
            now = TimeUnit.SECONDS.toNanos(1);
            assertThat(session.step(selector)).isTrue();
            verify(upstream).connect(new InetSocketAddress(address(140, 82), 443));
            now += TimeUnit.SECONDS.toNanos(5) - 1;
            assertThat(session.step(selector)).isTrue();
            now++;
            assertThat(session.step(selector)).isFalse();
            verify(upstream, never()).write(any(ByteBuffer.class));
        }
    }

    @Test
    void partialHelloResetsIdleTimeOnlyWhenBytesArrive() throws IOException {
        var relay = liveRelay();
        var client = mock(SocketChannel.class);
        var session = relay.new Session(client);
        var selector = mock(Selector.class);
        when(client.read(any(ByteBuffer.class))).thenAnswer(call -> {
            call.<ByteBuffer>getArgument(0).put(new byte[]{22, 3});
            return 2;
        }).thenAnswer(call -> {
            call.<ByteBuffer>getArgument(0).put(new byte[]{1, 0, 3});
            return 3;
        }).thenReturn(0);
        advanceWithRenewals(relay, TimeUnit.SECONDS.toNanos(100));
        assertThat(session.step(selector)).isTrue();
        advanceWithRenewals(relay, TimeUnit.SECONDS.toNanos(200));
        assertThat(session.step(selector)).isTrue();
        advanceWithRenewals(relay, TimeUnit.SECONDS.toNanos(320) - 1);
        assertThat(session.step(selector)).isTrue();
        now++;
        assertThat(session.step(selector)).isFalse();
    }

    @Test
    void unrenewedLeaseEndsSessionBeforeIdleTimeout() throws IOException {
        var client = mock(SocketChannel.class);
        var session = liveRelay().new Session(client);
        var selector = mock(Selector.class);
        now = TTL - 1;
        assertThat(session.step(selector)).isTrue();
        now++;
        assertThat(session.step(selector)).isFalse();
        verify(client).read(any(ByteBuffer.class));
    }

    @Test
    void admissionRequiresCapacityMatchingPeerAndLiveProof() throws IOException {
        var relay = liveRelay();
        var client = mock(SocketChannel.class);
        var other = new UnixDomainPrincipal(() -> "other", WORKER.group());
        when(client.getOption(ExtendedSocketOptions.SO_PEERCRED))
                .thenReturn(other, other, WORKER);
        assertThat(relay.canAdmit(client, 8)).isFalse();
        assertThat(relay.canAdmit(client, 7)).isFalse();
        assertThat(relay.canAdmit(client, 8)).isFalse();
        assertThat(relay.canAdmit(client, 7)).isTrue();
        relay.revoke();
        assertThat(relay.canAdmit(client, 7)).isFalse();
    }

    @Test
    void unavailablePeerCredentialsRefuseOnlyThatAdmission() throws IOException {
        var relay = liveRelay();
        var client = mock(SocketChannel.class);
        when(client.getOption(ExtendedSocketOptions.SO_PEERCRED))
                .thenThrow(new IOException()).thenReturn(WORKER);
        assertThat(relay.canAdmit(client, 0)).isFalse();
        assertThat(relay.canAdmit(client, 0)).isTrue();
    }

    @Test
    void failedCloseLeavesOtherSessionsAndRenewalsIntact() throws IOException {
        var relay = liveRelay();
        var selector = mock(Selector.class);
        var healthy = relay.new Session(mock(SocketChannel.class));
        var broken = mock(SocketChannel.class);
        doThrow(new IOException()).when(broken).close();

        relay.new Session(broken).close();
        verify(broken).close();
        assertThat(healthy.step(selector)).isTrue();
        advanceWithRenewals(relay, TTL);
        assertThat(healthy.step(selector)).isTrue();
        relay.revoke();
        assertThat(healthy.step(selector)).isFalse();
    }

    @Test
    void activeSessionEndsAtLifetimeEvenWithRenewals() throws IOException {
        var relay = liveRelay();
        var client = mock(SocketChannel.class);
        var upstream = mock(SocketChannel.class);
        var selector = mock(Selector.class);
        var session = relay.new Session(client);
        when(client.keyFor(selector)).thenReturn(mock(SelectionKey.class));
        when(upstream.keyFor(selector)).thenReturn(mock(SelectionKey.class));
        when(upstream.isConnected()).thenReturn(true);
        when(client.read(any(ByteBuffer.class))).thenAnswer(call -> {
            call.<ByteBuffer>getArgument(0).put(new byte[]{22, 3, 1, 0, 1, 1});
            return 6;
        });
        when(upstream.write(any(ByteBuffer.class))).thenAnswer(call -> {
            ByteBuffer bytes = call.getArgument(0);
            int size = bytes.remaining();
            bytes.position(bytes.limit());
            return size;
        });
        try (var channels = mockStatic(SocketChannel.class)) {
            channels.when(() -> SocketChannel.open(StandardProtocolFamily.INET)).thenReturn(upstream);
            for (int minute = 0; minute < 20; minute++) {
                advanceWithRenewals(relay, TimeUnit.MINUTES.toNanos(minute));
                assertThat(session.step(selector)).isTrue();
            }
            advanceWithRenewals(relay, TimeUnit.MINUTES.toNanos(20) - 1);
            assertThat(session.step(selector)).isTrue();
            now++;
            assertThat(session.step(selector)).isFalse();
        }
    }

    private CloneRelay liveRelay() throws IOException {
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setProviderOptions(Map.of("git-clone-sha256", BASE.workerSha256()));
        var relay = new CloneRelay(BASE, settings, WORKER, address(140, 82), () -> now);
        relay.renew(new Proof(BASE, ++sequence, now, TTL));
        return relay;
    }

    private void advanceWithRenewals(CloneRelay relay, long target) {
        while (now < target) {
            now = Math.min(target, now + TTL / 2);
            relay.renew(new Proof(BASE, ++sequence, now, TTL));
        }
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
