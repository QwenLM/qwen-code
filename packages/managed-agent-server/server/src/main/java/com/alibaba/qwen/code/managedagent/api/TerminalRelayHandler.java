package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.SubProtocolCapable;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.AbstractWebSocketHandler;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;

/**
 * Relays a Managed Web Terminal between the browser and the Runtime worker.
 * The handshake has already admitted the caller and resolved a
 * terminal-capable READY binding; this handler opens the worker's terminal
 * upgrade with the binding's bearer/lease identity and forwards frames
 * verbatim in both directions. Terminal I/O is live, keystroke-volume data:
 * it is never journaled, exported or retained. Closing either side closes
 * the other.
 */
public final class TerminalRelayHandler extends AbstractWebSocketHandler
        implements SubProtocolCapable, AutoCloseable {
    /** The non-secret marker the handshake selects; never the bearer ticket. */
    private static final String WS_SUBPROTOCOL = "qwen-ws";
    private static final String WORKER_TERMINAL_PATH =
            "/internal/managed-runtime/v3/terminal";
    private static final String RELAY_ATTRIBUTE =
            TerminalRelayHandler.class.getName() + ".relay";
    private static final String PERSONAL_CHANNEL_ATTRIBUTE =
            TerminalRelayHandler.class.getName() + ".personalChannel";
    private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(10);
    /**
     * The relay-owned non-retryable close code for irretrievable worker loss.
     * Kept in sync with NON_RETRYABLE_CLOSE_CODES in the Web Shell's
     * terminal-protocol.ts; the daemon's own terminal never sends 4003, so the
     * shared local panel is unaffected. Reserved wire codes (1005/1006/1015),
     * transport errors, attach failures and post-attach send failures map here
     * so the panel renders the terminal-lost notice instead of reconnecting
     * forever into a replacement worker's empty PTY. Note: Live Voice also uses
     * 4003 on its own disjoint routes (/live/web, /live/host); the terminal
     * panels never connect to those, so the overlap is benign.
     */
    private static final int TERMINAL_LOST_CLOSE_CODE = 4003;

    /** The terminal's whole-message ceiling (8 MiB), shared by the container
     * buffer configuration and the relay's pending-byte accounting so the
     * two cannot drift apart. */
    public static final int MAX_TERMINAL_MESSAGE_BYTES = 8 * 1024 * 1024;

    private final HttpClient client;
    private final boolean ownsClient;
    private final RuntimeBrokerOperations broker;
    private final PersonalWorkerStreamRegistry personalStreams;

    public TerminalRelayHandler(RuntimeBrokerOperations broker) {
        this(broker, HttpClient.newBuilder().connectTimeout(CONNECT_TIMEOUT).build(), true, null);
    }

    public TerminalRelayHandler(
            RuntimeBrokerOperations broker, PersonalWorkerStreamRegistry personalStreams) {
        this(
                broker,
                HttpClient.newBuilder().connectTimeout(CONNECT_TIMEOUT).build(),
                true,
                personalStreams);
    }

    TerminalRelayHandler(RuntimeBrokerOperations broker, HttpClient client) {
        this(broker, client, false, null);
    }

    TerminalRelayHandler(
            RuntimeBrokerOperations broker,
            HttpClient client,
            PersonalWorkerStreamRegistry personalStreams) {
        this(broker, client, false, personalStreams);
    }

    private TerminalRelayHandler(
            RuntimeBrokerOperations broker,
            HttpClient client,
            boolean ownsClient,
            PersonalWorkerStreamRegistry personalStreams) {
        this.broker = broker;
        this.client = client;
        this.ownsClient = ownsClient;
        this.personalStreams = personalStreams;
    }

    @Override
    public void close() {
        if (ownsClient) {
            client.close();
        }
    }

    @Override
    public List<String> getSubProtocols() {
        return List.of(WS_SUBPROTOCOL);
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        RuntimeBindingRecord binding = (RuntimeBindingRecord) session.getAttributes()
                .get(TerminalRelayHandshakeInterceptor.BINDING_ATTRIBUTE);
        String sessionId = (String) session.getAttributes()
                .get(TerminalRelayHandshakeInterceptor.SESSION_ATTRIBUTE);
        String terminalId = (String) session.getAttributes()
                .get(TerminalRelayHandshakeInterceptor.TERMINAL_ATTRIBUTE);
        if (binding == null || sessionId == null || terminalId == null) {
            closeQuietly(session, CloseStatus.SERVER_ERROR);
            return;
        }
        RuntimeLease lease = binding.getLease();
        Relay relay = new Relay(session);
        session.getAttributes().put(RELAY_ATTRIBUTE, relay);
        URI workerUri = workerUri(lease.getEndpoint(), sessionId, terminalId);
        // Admit the durable hold before the worker terminal exists, so a close
        // racing the attach can never release the Runtime out from under it.
        try {
            broker.admitTerminalHold(sessionId, terminalId).whenComplete((admission, holdError) -> {
                if (holdError != null) {
                    relay.fail();
                    closeQuietly(session, CloseStatus.SERVER_ERROR);
                    return;
                }
                // The browser may have closed while admission was in flight; do
                // not open a worker terminal for a gone client, and discharge the
                // hold this attempt created so it never wedges. A reconnect's
                // reused hold (created=false) belongs to the live PTY and stays.
                if (!session.isOpen()) {
                    relay.fail();
                    if (admission.created()) {
                        broker.abandonTerminalHold(sessionId, terminalId,
                                admission.hold().getExecutionCallId());
                    }
                    closeQuietly(session, CloseStatus.SERVER_ERROR);
                    return;
                }
                if (isPersonalWorkerLease(lease)) {
                    openPersonalWorkerTerminal(
                            session,
                            relay,
                            binding,
                            lease,
                            sessionId,
                            terminalId,
                            admission.created(),
                            admission.hold().getExecutionCallId());
                    return;
                }
                openWorker(session, relay, lease, workerUri, sessionId, terminalId,
                        admission.created(), admission.hold().getExecutionCallId());
            });
        } catch (RuntimeException error) {
            // admit validates synchronously (requireOpen / requirePathSafe); a
            // throw here would otherwise escape the container callback after the
            // 101, leaving the browser leg an abrupt 1006 with no server close.
            relay.fail();
            closeQuietly(session, CloseStatus.SERVER_ERROR);
        }
    }

    private void openWorker(WebSocketSession session, Relay relay,
            RuntimeLease lease, URI workerUri, String sessionId, String terminalId,
            boolean createdHold, String holdCallId) {
        try {
            client.newWebSocketBuilder()
                    .header("Authorization", "Bearer " + lease.getToken())
                    .header("Cache-Control", "no-store")
                    .header("X-Qwen-Managed-Lease-Id", lease.getLeaseId())
                    .header("X-Qwen-Managed-Lease-Epoch", Long.toString(lease.getEpoch()))
                    .connectTimeout(CONNECT_TIMEOUT)
                    .buildAsync(workerUri, relay)
                    .whenComplete((worker, error) -> {
                        if (error != null) {
                            relay.fail();
                            abandonHold(sessionId, terminalId, createdHold, holdCallId);
                            closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
                            return;
                        }
                        // A reused hold only protects a live PTY once this
                        // attach's worker terminal actually connected. Record
                        // that so a failed concurrent attach spares the hold;
                        // a reuse that never connects must leave it
                        // dischargeable (D9-1). Best-effort: the drain backstops.
                        if (!createdHold) {
                            try {
                                broker.markTerminalPtyEstablished(sessionId, terminalId);
                            } catch (RuntimeException ignored) {
                                // The drain remains the backstop.
                            }
                        }
                    });
        } catch (RuntimeException error) {
            relay.fail();
            abandonHold(sessionId, terminalId, createdHold, holdCallId);
            closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
        }
    }

    /** A failed attach may only discharge the hold this attempt newly admitted.
     * A reconnect reuses a live PTY's hold, so a transient failed reconnect must
     * retain it; the broker additionally settles only the named hold. Best-effort:
     * a failure here leaves the hold to the drain, never masks the refused upgrade. */
    private void abandonHold(String sessionId, String terminalId,
            boolean createdHold, String holdCallId) {
        if (!createdHold) {
            return;
        }
        try {
            broker.abandonTerminalHold(sessionId, terminalId, holdCallId)
                    .whenComplete((ignored, error) -> {
                        // The drain remains the backstop if this cannot settle.
                    });
        } catch (RuntimeException ignored) {
            // The drain remains the backstop.
        }
    }

    private static URI workerUri(URI endpoint, String sessionId, String terminalId) {
        String scheme = "https".equalsIgnoreCase(endpoint.getScheme()) ? "wss" : "ws";
        String query = "terminalId=" + encode(terminalId)
                + "&cwd=" + encode(sessionId) + "&replay=1";
        return URI.create(scheme + "://" + endpoint.getRawAuthority()
                + WORKER_TERMINAL_PATH + "?" + query);
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    private static boolean isPersonalWorkerLease(RuntimeLease lease) {
        return lease != null
                && lease.getEndpoint() != null
                && lease.getEndpoint().getHost() != null
                && lease.getEndpoint()
                        .getHost()
                        .toLowerCase(java.util.Locale.ROOT)
                        .endsWith(PersonalWorkerHttpAdapter.HOST_SUFFIX);
    }

    private void openPersonalWorkerTerminal(
            WebSocketSession session,
            Relay relay,
            RuntimeBindingRecord binding,
            RuntimeLease lease,
            String sessionId,
            String terminalId,
            boolean createdHold,
            String holdCallId) {
        String tenantId = binding.getRequest().getScope().getTenantId();
        Object rawNodeId =
                binding.getResourceHandle() == null || binding.getResourceHandle().getValue() == null
                        ? null
                        : binding.getResourceHandle().getValue().get("nodeId");
        String nodeId = rawNodeId instanceof String s && !s.isBlank() ? s : null;
        if (personalStreams == null || nodeId == null) {
            relay.fail();
            abandonHold(sessionId, terminalId, createdHold, holdCallId);
            closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
            return;
        }
        String channelId =
                personalStreams.openTerminalChannel(
                        tenantId,
                        nodeId,
                        lease.getRuntimeInstanceId(),
                        lease.getToken(),
                        lease.getLeaseId(),
                        lease.getEpoch(),
                        sessionId,
                        terminalId,
                        new PersonalWorkerStreamRegistry.TerminalChannelListener() {
                            @Override
                            public void onOpened() {
                                if (!createdHold) {
                                    try {
                                        broker.markTerminalPtyEstablished(sessionId, terminalId);
                                    } catch (RuntimeException ignored) {
                                        // Drain remains the backstop.
                                    }
                                }
                            }

                            @Override
                            public void onText(String text) {
                                sendToBrowser(session, new TextMessage(text));
                            }

                            @Override
                            public void onBinary(byte[] bytes) {
                                sendToBrowser(session, new BinaryMessage(bytes));
                            }

                            @Override
                            public void onClosed(int code, String reason) {
                                session.getAttributes().remove(PERSONAL_CHANNEL_ATTRIBUTE);
                                closeQuietly(session, browserCloseFor(code));
                            }
                        });
        if (channelId == null) {
            relay.fail();
            abandonHold(sessionId, terminalId, createdHold, holdCallId);
            CloseStatus status =
                    personalStreams.hasActiveStream(tenantId, nodeId)
                            ? new CloseStatus(TERMINAL_LOST_CLOSE_CODE)
                            : new CloseStatus(
                                    TERMINAL_LOST_CLOSE_CODE,
                                    "personal_worker_stream_not_on_replica");
            closeQuietly(session, status);
            return;
        }
        if (!relay.handoffToPersonalChannel(session, channelId, personalStreams)) {
            personalStreams.closeTerminalChannel(
                    channelId, CloseStatus.NORMAL.getCode(), "browser_closed_before_attach");
            closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
        }
    }

    private static void sendToBrowser(WebSocketSession session, WebSocketMessage<?> message) {
        synchronized (session) {
            if (!session.isOpen()) {
                return;
            }
            try {
                session.sendMessage(message);
            } catch (Exception ignored) {
                closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
            }
        }
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        Relay relay = relay(session);
        if (relay != null) {
            relay.toWorkerText(message.getPayload());
            return;
        }
        String channelId = personalChannel(session);
        if (channelId != null && personalStreams != null) {
            if (!personalStreams.sendTerminalText(channelId, message.getPayload())) {
                closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
            }
        }
    }

    @Override
    protected void handleBinaryMessage(WebSocketSession session, BinaryMessage message) {
        Relay relay = relay(session);
        if (relay != null) {
            relay.toWorkerBinary(message.getPayload());
            return;
        }
        String channelId = personalChannel(session);
        if (channelId != null && personalStreams != null) {
            ByteBuffer payload = message.getPayload();
            byte[] copy = new byte[payload.remaining()];
            payload.slice().get(copy);
            if (!personalStreams.sendTerminalBinary(channelId, copy)) {
                closeQuietly(session, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
            }
        }
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        int code = status == null ? CloseStatus.NORMAL.getCode() : status.getCode();
        String reason = status == null ? null : status.getReason();
        String channelId = (String) session.getAttributes().remove(PERSONAL_CHANNEL_ATTRIBUTE);
        Relay relay = relay(session);
        if (relay != null) {
            String relayChannel = relay.detachPersonalChannelForClose();
            if (channelId == null) {
                channelId = relayChannel;
            }
            relay.closeWorker();
        }
        if (channelId != null && personalStreams != null) {
            personalStreams.closeTerminalChannel(channelId, code, reason);
        }
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) {
        String channelId = (String) session.getAttributes().remove(PERSONAL_CHANNEL_ATTRIBUTE);
        Relay relay = relay(session);
        if (relay != null) {
            String relayChannel = relay.detachPersonalChannelForClose();
            if (channelId == null) {
                channelId = relayChannel;
            }
            relay.fail();
        }
        if (channelId != null && personalStreams != null) {
            personalStreams.closeTerminalChannel(
                    channelId, TERMINAL_LOST_CLOSE_CODE, "browser_transport_error");
        }
        closeQuietly(session, CloseStatus.SERVER_ERROR);
    }

    private static String personalChannel(WebSocketSession session) {
        return (String) session.getAttributes().get(PERSONAL_CHANNEL_ATTRIBUTE);
    }

    private static Relay relay(WebSocketSession session) {
        return (Relay) session.getAttributes().get(RELAY_ATTRIBUTE);
    }

    /** Maps a worker close code to the browser leg. Reserved codes that RFC
     * 6455 forbids on the wire (the JDK client reports them when the worker dies
     * without a Close frame) become the relay-owned terminal-lost code; genuine
     * peer codes pass through verbatim. */
    private static CloseStatus browserCloseFor(int workerCode) {
        if (workerCode == 1005 || workerCode == 1006 || workerCode == 1015) {
            return new CloseStatus(TERMINAL_LOST_CLOSE_CODE);
        }
        return new CloseStatus(workerCode);
    }

    private static void closeQuietly(WebSocketSession session, CloseStatus status) {
        try {
            if (session.isOpen()) {
                session.close(status);
            }
        } catch (Exception ignored) {
            // The browser side is already gone.
        }
    }

    /** One browser connection's pipe to its worker terminal. */
    private static final class Relay implements WebSocket.Listener {
        /** Mirrors the worker's 8 MiB socket backpressure ceiling. */
        private static final long MAX_PENDING_BYTES = MAX_TERMINAL_MESSAGE_BYTES;
        /** The byte ceiling alone lets tiny frames amplify heap ~124x per
         * queued entry; bound the entry count too so the pre-attach queue
         * cannot exhaust memory under a flood of 1-byte frames. */
        private static final int MAX_PENDING_ENTRIES = 8192;
        private final WebSocketSession browser;
        private final AtomicReference<WebSocket> worker = new AtomicReference<>();
        private final AtomicLong pendingBytes =
                new AtomicLong();
        // The byte ceiling alone lets a flood of 1-byte frames pile up ~124x
        // their bytes in chained-send entries once the worker is attached;
        // bound the live chain's entry count too, not just the pre-attach list.
        private final AtomicInteger chainedEntries =
                new AtomicInteger();
        // The JDK listener may deliver one worker message across several
        // callbacks; reassemble to the message boundary before the browser
        // decodes it, or a multibyte character split across callbacks corrupts.
        private final ByteArrayOutputStream binaryBuffer =
                new ByteArrayOutputStream();
        private final StringBuilder textBuffer = new StringBuilder();
        // JDK sends are asynchronous and reject a second send while one is
        // pending; chain them so backpressured input queues instead of closing.
        private final Object sendLock = new Object();
        private CompletionStage<WebSocket> sendTail =
                CompletableFuture.completedFuture(null);
        // The browser socket is open on 101 before the worker upgrade completes
        // (hold admission + handshake). Frames sent in that window — the initial
        // resize and early keystrokes — must queue, not be silently dropped.
        private final List<PendingSend> preAttach = new ArrayList<>();
        private String personalChannelId;
        private PersonalWorkerStreamRegistry personalStreams;
        private volatile boolean failed;

        private record PendingSend(
                Function<WebSocket, CompletionStage<WebSocket>> op,
                int bytes,
                String textPayload,
                byte[] binaryPayload) {
        }

        boolean handoffToPersonalChannel(
                WebSocketSession target,
                String channelId,
                PersonalWorkerStreamRegistry streams) {
            synchronized (sendLock) {
                if (failed || !target.isOpen()) {
                    return false;
                }
                for (PendingSend pending : preAttach) {
                    boolean sent =
                            pending.textPayload() != null
                                    ? streams.sendTerminalText(channelId, pending.textPayload())
                                    : streams.sendTerminalBinary(
                                            channelId, pending.binaryPayload());
                    if (!sent) {
                        preAttach.clear();
                        pendingBytes.set(0);
                        failed = true;
                        return false;
                    }
                }
                preAttach.clear();
                pendingBytes.set(0);
                if (failed || !target.isOpen()) {
                    return false;
                }
                this.personalChannelId = channelId;
                this.personalStreams = streams;
                target.getAttributes().put(PERSONAL_CHANNEL_ATTRIBUTE, channelId);
                return true;
            }
        }

        private String detachPersonalChannelForClose() {
            synchronized (sendLock) {
                failed = true;
                String channelId = this.personalChannelId;
                this.personalChannelId = null;
                this.personalStreams = null;
                return channelId;
            }
        }

        Relay(WebSocketSession browser) {
            this.browser = browser;
        }

        @Override
        public void onOpen(WebSocket webSocket) {
            // The liveness test and the registration must share one critical
            // section with closeWorker(): a browser close landing between the
            // test and the store would otherwise pin a worker socket that
            // nothing ever closes.
            boolean overflow = false;
            synchronized (sendLock) {
                // The browser may have closed while the worker upgrade was in
                // flight; do not pin a worker terminal to a dead browser.
                if (failed || !browser.isOpen()) {
                    // The worker just opened, so it is alive: drain the frames
                    // the browser already delivered — notably a release sent
                    // just before its close — before closing the worker leg,
                    // or the PTY and its durable hold leak. chainSend skips
                    // when failed, so chain the accepted ops directly here.
                    long flushedBytes = 0;
                    CompletionStage<WebSocket> tail =
                            CompletableFuture.completedFuture(webSocket);
                    for (PendingSend pending : preAttach) {
                        flushedBytes += pending.bytes();
                        tail = tail.thenCompose(pending.op());
                    }
                    preAttach.clear();
                    final long accounted = flushedBytes;
                    tail.whenComplete((ignored, error) -> {
                        pendingBytes.addAndGet(-accounted);
                        try {
                            webSocket.sendClose(WebSocket.NORMAL_CLOSURE, "");
                        } catch (RuntimeException ignoredClose) {
                            // The worker leg is already gone.
                        }
                    });
                    return;
                }
                worker.set(webSocket);
                for (PendingSend pending : preAttach) {
                    if (chainSend(webSocket, pending.op(), pending.bytes())) {
                        overflow = true;
                        break;
                    }
                }
                preAttach.clear();
            }
            if (overflow) {
                closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
                return;
            }
            webSocket.request(1);
        }

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data,
                boolean last) {
            textBuffer.append(data);
            if (textBuffer.length() > MAX_PENDING_BYTES) {
                fail();
                closeWorker();
                closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
                return null;
            }
            if (last) {
                String message = textBuffer.toString();
                textBuffer.setLength(0);
                sendToBrowser(new TextMessage(message));
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onBinary(WebSocket webSocket, ByteBuffer data,
                boolean last) {
            byte[] chunk = new byte[data.remaining()];
            data.get(chunk);
            binaryBuffer.writeBytes(chunk);
            if (binaryBuffer.size() > MAX_PENDING_BYTES) {
                fail();
                closeWorker();
                closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
                return null;
            }
            if (last) {
                byte[] message = binaryBuffer.toByteArray();
                binaryBuffer.reset();
                sendToBrowser(new BinaryMessage(message));
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode,
                String reason) {
            // Forward genuine peer close codes: the panel's non-retryable policy
            // keys on them (e.g. 4001 fatal failure). Rewriting every close to
            // 1000 would make a fatally failed terminal reconnect forever. But
            // the reserved codes the JDK client reports when the worker dies
            // without a Close frame (1005/1006/1015) must map to the relay-owned
            // terminal-lost code, or the panel would retry forever.
            fail();
            closeQuietly(browser, browserCloseFor(statusCode));
            return null;
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            fail();
            closeQuietly(browser, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
        }

        void toWorkerText(String payload) {
            send(webSocket -> webSocket.sendText(payload, true),
                    payload.getBytes(StandardCharsets.UTF_8).length, payload, null);
        }

        void toWorkerBinary(ByteBuffer payload) {
            int bytes = payload.remaining();
            // The container owns the incoming buffer and may reuse it once
            // handleBinaryMessage returns; a queued (pre-attach or chained)
            // send runs later, so snapshot the bytes now.
            byte[] copy = new byte[bytes];
            payload.get(copy);
            ByteBuffer owned = ByteBuffer.wrap(copy);
            send(webSocket -> webSocket.sendBinary(owned, true), bytes, null, copy);
        }

        /** Bounds the browser-to-worker queue at the worker's ceiling and
         * serializes the asynchronous JDK sends, which reject a second send
         * while one is pending; queued input waits its turn instead of closing
         * the connection. */
        private void send(Function<WebSocket,
                CompletionStage<WebSocket>> op, int bytes,
                String textPayload, byte[] binaryPayload) {
            boolean overflow = false;
            boolean personalLost = false;
            synchronized (sendLock) {
                if (failed) {
                    return;
                }
                if (personalChannelId != null && personalStreams != null) {
                    boolean sent =
                            textPayload != null
                                    ? personalStreams.sendTerminalText(
                                            personalChannelId, textPayload)
                                    : personalStreams.sendTerminalBinary(
                                            personalChannelId, binaryPayload);
                    if (!sent) {
                        failed = true;
                        personalLost = true;
                    }
                    if (!personalLost) {
                        return;
                    }
                } else if (pendingBytes.addAndGet(bytes) > MAX_PENDING_BYTES) {
                    pendingBytes.addAndGet(-bytes);
                    fail();
                    closeWorker();
                    overflow = true;
                } else {
                    WebSocket webSocket = worker.get();
                    if (webSocket == null) {
                        // The worker upgrade is still in flight; hold the frame
                        // (already accounted) until onOpen or handoff flushes it.
                        if (preAttach.size() >= MAX_PENDING_ENTRIES) {
                            pendingBytes.addAndGet(-bytes);
                            fail();
                            closeWorker();
                            overflow = true;
                        } else {
                            preAttach.add(new PendingSend(op, bytes, textPayload, binaryPayload));
                        }
                    } else {
                        overflow = chainSend(webSocket, op, bytes);
                    }
                }
            }
            if (personalLost) {
                closeQuietly(browser, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
            } else if (overflow) {
                closeQuietly(browser, CloseStatus.TOO_BIG_TO_PROCESS);
            }
        }

        /** Chains one already-accounted send onto the pending tail; the caller
         * holds {@code sendLock}. Returns {@code true} when backpressure overflowed. */
        private boolean chainSend(WebSocket webSocket,
                Function<WebSocket, CompletionStage<WebSocket>> op,
                int bytes) {
            if (failed) {
                return false;
            }
            if (chainedEntries.incrementAndGet() > MAX_PENDING_ENTRIES) {
                chainedEntries.decrementAndGet();
                pendingBytes.addAndGet(-bytes);
                fail();
                closeWorker();
                return true;
            }
            sendTail = sendTail.thenCompose(ignored -> {
                if (failed) {
                    return CompletableFuture.completedFuture(webSocket);
                }
                return op.apply(webSocket);
            }).whenComplete((ignored, error) -> {
                chainedEntries.decrementAndGet();
                pendingBytes.addAndGet(-bytes);
                if (error != null) {
                    fail();
                    // The worker is already attached and a send to it failed:
                    // the worker is gone. Close with the terminal-lost code so
                    // the panel ends instead of reconnecting into a replacement
                    // worker's empty PTY.
                    closeQuietly(browser, new CloseStatus(TERMINAL_LOST_CLOSE_CODE));
                }
            });
            return false;
        }

        private void sendToBrowser(WebSocketMessage<?> message) {
            try {
                if (browser.isOpen()) {
                    browser.sendMessage(message);
                }
            } catch (Exception error) {
                fail();
                closeWorker();
            }
        }

        void fail() {
            synchronized (sendLock) {
                failed = true;
            }
        }

        void closeWorker() {
            // Same monitor as onOpen's registration so a close can never slip
            // between the liveness test and the store (reentrant: send() already
            // holds sendLock when it calls this).
            synchronized (sendLock) {
                WebSocket webSocket = worker.get();
                if (webSocket != null) {
                    webSocket.sendClose(WebSocket.NORMAL_CLOSURE, "");
                }
            }
        }
    }
}
