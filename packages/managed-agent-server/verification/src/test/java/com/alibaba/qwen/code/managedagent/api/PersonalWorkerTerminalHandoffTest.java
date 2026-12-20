package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.TerminalHoldAdmission;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.junit.jupiter.api.Test;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class PersonalWorkerTerminalHandoffTest {
    @Test
    void concurrentInputDuringPersonalChannelHandoffIsNeverDroppedOrReordered() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        PersonalWorkerStreamRegistry streams = mock(PersonalWorkerStreamRegistry.class);

        CompletableFuture<TerminalHoldAdmission> holdFuture =
                new CompletableFuture<>();
        when(broker.admitTerminalHold("sess-t", "term-t")).thenReturn(holdFuture);

        List<String> delivered = new CopyOnWriteArrayList<>();
        CountDownLatch resizeEntered = new CountDownLatch(1);
        CountDownLatch releaseResize = new CountDownLatch(1);

        when(streams.openTerminalChannel(
                        eq("tenant-t"),
                        eq("pwn_node_1"),
                        eq("rt-1"),
                        eq("tok-1"),
                        eq("lease-1"),
                        eq(1L),
                        eq("sess-t"),
                        eq("term-t"),
                        any()))
                .thenReturn("pwt_chan_1");
        when(streams.sendTerminalText(eq("pwt_chan_1"), anyString()))
                .thenAnswer(
                        inv -> {
                            String payload = inv.getArgument(1, String.class);
                            if ("resize".equals(payload)) {
                                resizeEntered.countDown();
                                assertThat(releaseResize.await(5, TimeUnit.SECONDS)).isTrue();
                            }
                            delivered.add(payload);
                            return true;
                        });

        RuntimeScope scope =
                new RuntimeScope(
                        "tenant-t",
                        "ws-t",
                        "1",
                        "/repo",
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                        "session");
        RuntimeProvisionRequest req =
                new RuntimeProvisionRequest(
                        scope, "iso-1", RuntimeProviderKinds.PERSONAL_WORKER, "pw_t");
        RuntimeLease personalLease =
                new RuntimeLease(
                        "rt-1",
                        PersonalWorkerHttpAdapter.syntheticOrigin("rt-1"),
                        "tok-1",
                        "lease-1",
                        1L);
        RuntimeResourceHandle handle =
                new RuntimeResourceHandle(
                        RuntimeProviderKinds.PERSONAL_WORKER, 1, Map.of("nodeId", "pwn_node_1"));
        RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
        when(binding.getRequest()).thenReturn(req);
        when(binding.getLease()).thenReturn(personalLease);
        when(binding.getResourceHandle()).thenReturn(handle);

        Map<String, Object> attrs = new ConcurrentHashMap<>();
        attrs.put(TerminalRelayHandshakeInterceptor.BINDING_ATTRIBUTE, binding);
        attrs.put(TerminalRelayHandshakeInterceptor.SESSION_ATTRIBUTE, "sess-t");
        attrs.put(TerminalRelayHandshakeInterceptor.TERMINAL_ATTRIBUTE, "term-t");

        WebSocketSession browser = mock(WebSocketSession.class);
        when(browser.getAttributes()).thenReturn(attrs);
        when(browser.isOpen()).thenReturn(true);

        ToolExecutionRecord hold = mock(ToolExecutionRecord.class);
        when(hold.getExecutionCallId()).thenReturn("hold-1");

        try (TerminalRelayHandler handler = new TerminalRelayHandler(broker, streams);
                ExecutorService pool = Executors.newFixedThreadPool(2)) {
            handler.afterConnectionEstablished(browser);

            // 1. Pre-attach frame queued before personal channel attaches
            handler.handleTextMessage(browser, new TextMessage("resize"));

            // 2. Complete hold admission on background thread; handoff holds sendLock and pauses on "resize"
            Future<?> handoffFuture =
                    pool.submit(
                            () -> holdFuture.complete(new TerminalHoldAdmission(hold, true)));
            assertThat(resizeEntered.await(5, TimeUnit.SECONDS)).isTrue();

            // 3. Concurrently send "release" while handoff holds sendLock — must block and forward after "resize"
            Future<?> concurrentSend =
                    pool.submit(
                            () -> {
                                try {
                                    handler.handleTextMessage(browser, new TextMessage("release"));
                                } catch (Exception error) {
                                    throw new RuntimeException(error);
                                }
                            });
            Thread.sleep(100);
            releaseResize.countDown();

            handoffFuture.get(5, TimeUnit.SECONDS);
            concurrentSend.get(5, TimeUnit.SECONDS);

            // 4. Send post-handoff frame
            handler.handleTextMessage(browser, new TextMessage("after"));

            assertThat(delivered).containsExactly("resize", "release", "after");
        }
    }

    @Test
    void browserCloseDuringPersonalChannelHandoffClosesWorkerChannelExactlyOnce() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        PersonalWorkerStreamRegistry streams = mock(PersonalWorkerStreamRegistry.class);

        CompletableFuture<TerminalHoldAdmission> holdFuture = new CompletableFuture<>();
        when(broker.admitTerminalHold("sess-t", "term-t")).thenReturn(holdFuture);

        List<String> delivered = new CopyOnWriteArrayList<>();
        CountDownLatch resizeEntered = new CountDownLatch(1);
        CountDownLatch releaseResize = new CountDownLatch(1);

        when(streams.openTerminalChannel(
                        eq("tenant-t"),
                        eq("pwn_node_1"),
                        eq("rt-1"),
                        eq("tok-1"),
                        eq("lease-1"),
                        eq(1L),
                        eq("sess-t"),
                        eq("term-t"),
                        any()))
                .thenReturn("pwt_chan_1");
        when(streams.sendTerminalText(eq("pwt_chan_1"), anyString()))
                .thenAnswer(
                        inv -> {
                            String payload = inv.getArgument(1, String.class);
                            if ("resize".equals(payload)) {
                                resizeEntered.countDown();
                                assertThat(releaseResize.await(5, TimeUnit.SECONDS)).isTrue();
                            }
                            delivered.add(payload);
                            return true;
                        });

        RuntimeScope scope =
                new RuntimeScope(
                        "tenant-t",
                        "ws-t",
                        "1",
                        "/repo",
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                        "session");
        RuntimeProvisionRequest req =
                new RuntimeProvisionRequest(
                        scope, "iso-1", RuntimeProviderKinds.PERSONAL_WORKER, "pw_t");
        RuntimeLease personalLease =
                new RuntimeLease(
                        "rt-1",
                        PersonalWorkerHttpAdapter.syntheticOrigin("rt-1"),
                        "tok-1",
                        "lease-1",
                        1L);
        RuntimeResourceHandle handle =
                new RuntimeResourceHandle(
                        RuntimeProviderKinds.PERSONAL_WORKER, 1, Map.of("nodeId", "pwn_node_1"));
        RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
        when(binding.getRequest()).thenReturn(req);
        when(binding.getLease()).thenReturn(personalLease);
        when(binding.getResourceHandle()).thenReturn(handle);

        Map<String, Object> attrs = new ConcurrentHashMap<>();
        attrs.put(TerminalRelayHandshakeInterceptor.BINDING_ATTRIBUTE, binding);
        attrs.put(TerminalRelayHandshakeInterceptor.SESSION_ATTRIBUTE, "sess-t");
        attrs.put(TerminalRelayHandshakeInterceptor.TERMINAL_ATTRIBUTE, "term-t");

        WebSocketSession browser = mock(WebSocketSession.class);
        when(browser.getAttributes()).thenReturn(attrs);
        when(browser.isOpen()).thenReturn(true);

        ToolExecutionRecord hold = mock(ToolExecutionRecord.class);
        when(hold.getExecutionCallId()).thenReturn("hold-1");

        try (TerminalRelayHandler handler = new TerminalRelayHandler(broker, streams);
                ExecutorService pool = Executors.newFixedThreadPool(2)) {
            handler.afterConnectionEstablished(browser);
            handler.handleTextMessage(browser, new TextMessage("resize"));

            Future<?> handoffFuture =
                    pool.submit(() -> holdFuture.complete(new TerminalHoldAdmission(hold, true)));
            assertThat(resizeEntered.await(5, TimeUnit.SECONDS)).isTrue();

            // Browser disconnects while handoff holds sendLock and is flushing preAttach
            Future<?> closeFuture =
                    pool.submit(
                            () ->
                                    handler.afterConnectionClosed(
                                            browser, new CloseStatus(1000, "browser_closed")));
            Thread.sleep(100);
            releaseResize.countDown();

            handoffFuture.get(5, TimeUnit.SECONDS);
            closeFuture.get(5, TimeUnit.SECONDS);

            assertThat(delivered).containsExactly("resize");
            verify(streams, times(1))
                    .closeTerminalChannel(eq("pwt_chan_1"), eq(1000), eq("browser_closed"));
        }
    }
}
