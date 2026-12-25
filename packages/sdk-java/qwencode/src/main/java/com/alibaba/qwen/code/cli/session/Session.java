package com.alibaba.qwen.code.cli.session;

import java.io.IOException;
import java.util.Locale;
import java.util.Optional;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONReader.Feature;
import com.alibaba.fastjson2.TypeReference;
import com.alibaba.qwen.code.cli.protocol.data.Capabilities;
import com.alibaba.qwen.code.cli.protocol.data.PermissionMode;
import com.alibaba.qwen.code.cli.protocol.message.SDKResultMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKSystemMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKUserMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKPartialAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInitializeRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInitializeResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInterruptRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlSetModelRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlSetPermissionModeRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlRequestPayload;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventConsumers;
import com.alibaba.qwen.code.cli.session.exception.SessionControlException;
import com.alibaba.qwen.code.cli.session.exception.SessionSendPromptException;
import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.MyConcurrentUtils;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Manages a session with the Qwen Code CLI, handling communication, sending prompts, and processing responses.
 *
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class Session {
    private static final Logger log = LoggerFactory.getLogger(Session.class);
    private final Transport transport;
    private final SdkMcpServer[] servers;
    private volatile McpRuntime mcp;
    private CLIControlInitializeResponse lastCliControlInitializeResponse;
    private SDKSystemMessage lastSdkSystemMessage;
    private final Timeout defaultEventTimeout = Timeout.TIMEOUT_60_SECONDS;

    /**
     * Checks if the session is configured for streaming.
     *
     * @return true if streaming is enabled, false otherwise
     */
    public boolean isStreaming() {
        return Optional.ofNullable(transport)
                .map(Transport::getTransportOptions)
                .map(TransportOptions::getIncludePartialMessages)
                .orElse(false);
    }

    /**
     * Constructs a new session with the specified transport.
     *
     * @param transport The transport layer to use for communication
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the transport is not available
     */
    public Session(Transport transport) throws SessionControlException {
        this(transport, new SdkMcpServer[0]);
    }

    /** Registers local tools before the CLI initialization handshake. */
    public Session(Transport transport, SdkMcpServer... servers) throws SessionControlException {
        this.servers = servers.clone();
        if (transport == null || !transport.isAvailable()) {
            throw new SessionControlException("Transport is not available");
        }
        this.transport = transport;
        start();
    }

    /**
     * Starts the session by initializing communication with the CLI.
     *
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if initialization fails
     */
    public void start() throws SessionControlException {
        // A live CLI discovers SDK servers only once, during its first initialization.
        if (mcp != null && !mcp.isClosed() && transport.isAvailable()) {
            return;
        }
        try {
            if (!transport.isAvailable()) {
                transport.start();
                lastSdkSystemMessage = null;
            }
            if (mcp != null) {
                mcp.close();
                mcp = null;
            }
            mcp = servers.length == 0 ? null : new McpRuntime(transport, servers);
            String request = CLIControlRequest.create(new CLIControlInitializeRequest()).toString();
            String response = mcp == null ? transport.inputWaitForOneLine(request) : mcp.exchange(request, true);
            CLIControlResponse<CLIControlInitializeResponse> cliControlResponse = JSON.parseObject(response,
                    new TypeReference<CLIControlResponse<CLIControlInitializeResponse>>() {});
            this.lastCliControlInitializeResponse = cliControlResponse.getResponse().getResponse();
        } catch (Exception e) {
            if (mcp != null) {
                mcp.close();
                mcp = null;
            }
            if (servers.length > 0) {
                try {
                    transport.close();
                } catch (Exception cleanup) {
                    e.addSuppressed(cleanup);
                }
            }
            throw new SessionControlException("Failed to initialize the session", e);
        }
    }

    /**
     * Closes the session and releases resources.
     *
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if closing fails
     */
    public void close() throws SessionControlException {
        try {
            McpRuntime active = mcp;
            mcp = null;
            if (active != null) {
                active.close();
            }
            transport.close();
        } catch (Exception e) {
            throw new SessionControlException("Failed to close the session", e);
        }
    }

    /**
     * Interrupts the current operation in the CLI.
     *
     * @return An optional boolean indicating success of the interrupt operation
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     */
    public Optional<Boolean> interrupt() throws SessionControlException {
        checkAvailable();
        if (mcp != null) {
            mcp.cancelAll();
        }
        return processControlRequest(new CLIControlRequest<CLIControlInterruptRequest>().setRequest(new CLIControlInterruptRequest()).toString());
    }

    /**
     * Sets the model to be used in the session.
     *
     * @param modelName The name of the model to use
     * @return An optional boolean indicating success of the operation
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     */
    public Optional<Boolean> setModel(String modelName) throws SessionControlException {
        checkAvailable();
        CLIControlSetModelRequest cliControlSetModelRequest = new CLIControlSetModelRequest();
        cliControlSetModelRequest.setModel(modelName);
        return processControlRequest(new CLIControlRequest<CLIControlSetModelRequest>().setRequest(cliControlSetModelRequest).toString());
    }

    /**
     * Sets the permission mode for the session.
     *
     * @param permissionMode The permission mode to use
     * @return An optional boolean indicating success of the operation
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     */
    public Optional<Boolean> setPermissionMode(PermissionMode permissionMode) throws SessionControlException {
        checkAvailable();
        CLIControlSetPermissionModeRequest cliControlSetPermissionModeRequest = new CLIControlSetPermissionModeRequest();
        cliControlSetPermissionModeRequest.setMode(permissionMode.getValue());
        return processControlRequest(
                new CLIControlRequest<CLIControlSetPermissionModeRequest>().setRequest(cliControlSetPermissionModeRequest).toString());
    }

    private Optional<Boolean> processControlRequest(String request) throws SessionControlException {
        try {
            if (transport.isReading()) {
                transport.inputNoWaitResponse(request);
                return Optional.empty();
            } else {
                String response = mcp == null ? transport.inputWaitForOneLine(request) : mcp.exchange(request, false);
                CLIControlResponse<?> cliControlResponse = JSON.parseObject(response, new TypeReference<CLIControlResponse<?>>() {});
                return Optional.of("success".equals(cliControlResponse.getResponse().getSubtype()));
            }
        } catch (Exception e) {
            throw new SessionControlException("Failed to set model", e);
        }
    }

    /**
     * Continues the current session.
     *
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     */
    public void continueSession() throws SessionControlException {
        resumeSession(getSessionId());
    }

    /**
     * Resumes a session with the specified ID.
     *
     * @param sessionId The ID of the session to resume
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if the operation fails
     */
    public void resumeSession(String sessionId) throws SessionControlException {
        if (StringUtils.isNotBlank(sessionId)) {
            if (mcp != null && !mcp.isClosed() && transport.isAvailable() && !sessionId.equals(getSessionId())) {
                close();
            }
            transport.getTransportOptions().setResumeSessionId(sessionId);
        }
        this.start();
    }

    /**
     * Sends a prompt to the CLI and processes the response.
     *
     * @param prompt The prompt to send to the CLI
     * @param sessionEventConsumers Consumers for handling different types of events
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionSendPromptException if sending the prompt fails
     * @throws com.alibaba.qwen.code.cli.session.exception.SessionControlException if a control operation fails
     */
    public void sendPrompt(String prompt, SessionEventConsumers sessionEventConsumers) throws SessionSendPromptException, SessionControlException {
        checkAvailable();
        McpRuntime active = mcp;
        AtomicBoolean finished = new AtomicBoolean();
        try {
            transport.inputWaitForTurn(new SDKUserMessage().setContent(prompt).toString(), (line) -> {
                JSONObject jsonObject = JSON.parseObject(line);
                if (active != null && active.dispatch(jsonObject)) {
                    return false;
                }
                String messageType = jsonObject.getString("type");
                if ("system".equals(messageType)) {
                    lastSdkSystemMessage = jsonObject.to(SDKSystemMessage.class);
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onSystemMessage(this, lastSdkSystemMessage),
                            Optional.ofNullable(sessionEventConsumers.onSystemMessageTimeout(this, lastSdkSystemMessage))
                                    .orElse(defaultEventTimeout));
                    return false;
                } else if ("assistant".equals(messageType)) {
                    SDKAssistantMessage assistantMessage = jsonObject.to(SDKAssistantMessage.class);
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onAssistantMessage(this, assistantMessage),
                            Optional.ofNullable(sessionEventConsumers.onAssistantMessageTimeout(this, assistantMessage)).orElse(defaultEventTimeout));
                    return false;
                } else if ("stream_event".equals(messageType)) {
                    SDKPartialAssistantMessage sdkPartialAssistantMessage = jsonObject.to(SDKPartialAssistantMessage.class);
                    MyConcurrentUtils.runAndWait(
                            () -> sessionEventConsumers.onPartialAssistantMessage(this, sdkPartialAssistantMessage),
                            Optional.ofNullable(sessionEventConsumers.onPartialAssistantMessageTimeout(this, sdkPartialAssistantMessage))
                                    .orElse(defaultEventTimeout));
                    return false;
                } else if ("user".equals(messageType)) {
                    SDKUserMessage sdkUserMessage = jsonObject.to(SDKUserMessage.class, Feature.FieldBased);
                    MyConcurrentUtils.runAndWait(
                            () -> sessionEventConsumers.onUserMessage(this, sdkUserMessage),
                            Optional.ofNullable(sessionEventConsumers.onUserMessageTimeout(this, sdkUserMessage)).orElse(defaultEventTimeout));
                    return false;
                } else if ("result".equals(messageType)) {
                    finished.set(true);
                    SDKResultMessage sdkResultMessage = jsonObject.to(SDKResultMessage.class);
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onResultMessage(this, sdkResultMessage),
                            Optional.ofNullable(sessionEventConsumers.onResultMessageTimeout(this, sdkResultMessage)).orElse(defaultEventTimeout));
                    return true;
                } else if ("control_response".equals(messageType)) {
                    CLIControlResponse<? extends ControlResponsePayload> controlResponse = jsonObject.to(
                            new TypeReference<CLIControlResponse<? extends ControlResponsePayload>>() {});
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onControlResponse(this, controlResponse),
                            Optional.ofNullable(sessionEventConsumers.onControlResponseTimeout(this, controlResponse)).orElse(defaultEventTimeout));
                    if ("error".equals(getControlResponseSubtype(jsonObject))) {
                        log.warn("control_response error: {}", jsonObject.toJSONString());
                    }
                    return false;
                } else if ("control_request".equals(messageType)) {
                    String requestId = jsonObject.getString("request_id");
                    CLIControlResponse<? extends ControlResponsePayload> controlResponse = null;
                    Timeout controlRequestTimeout = defaultEventTimeout;
                    String error = null;
                    try {
                        CLIControlRequest<? extends ControlRequestPayload> controlRequest = jsonObject.to(
                                new TypeReference<CLIControlRequest<? extends ControlRequestPayload>>() {});
                        controlRequestTimeout = Optional.ofNullable(sessionEventConsumers.onControlRequestTimeout(this, controlRequest))
                                .orElse(defaultEventTimeout);
                        controlResponse = MyConcurrentUtils.runAndWait(
                                () -> sessionEventConsumers.onControlRequest(this, controlRequest), controlRequestTimeout);
                    } catch (Exception e) {
                        Throwable cause = e;
                        if (cause instanceof ExecutionException && cause.getCause() != null) {
                            cause = cause.getCause();
                            // MyConcurrentUtils adds one RuntimeException below ExecutionException.
                            if (cause.getClass() == RuntimeException.class && cause.getCause() != null) {
                                cause = cause.getCause();
                            }
                        }
                        error = e instanceof TimeoutException
                                ? "Control request handler timed out after " + controlRequestTimeout.getValue() + " "
                                        + controlRequestTimeout.getUnit().name().toLowerCase(Locale.ROOT)
                                : "Control request handler failed (" + cause.getClass().getSimpleName() + "); see SDK logs for details";
                        log.error(error, e);
                    }
                    if (error == null) {
                        if (controlResponse == null || controlResponse.getResponse() == null) {
                            error = "Control request handler returned no response";
                        } else {
                            CLIControlResponse.Response<? extends ControlResponsePayload> response = controlResponse.getResponse();
                            if (response.getRequestId() == null || !response.getRequestId().equals(requestId)) {
                                error = "Control request handler returned an uncorrelated response: expected request_id="
                                        + requestId + ", got " + response.getRequestId();
                            } else if ("success".equals(response.getSubtype()) && response.getResponse() == null) {
                                error = "Control request handler returned success without a response payload";
                            } else if (!"success".equals(response.getSubtype()) && !"error".equals(response.getSubtype())) {
                                error = "Control request handler returned an unknown response subtype; expected success or error";
                            }
                        }
                        if (error != null) {
                            log.error(error);
                        }
                    }
                    if (error != null) {
                        controlResponse = new CLIControlResponse<>();
                        controlResponse.createResponse()
                                .setRequestId(requestId)
                                .setSubtype("error")
                                .setError(error);
                    }
                    try {
                        transport.inputNoWaitResponse(controlResponse.toString());
                    } catch (Exception e) {
                        throw new RuntimeException("Failed to send control response", e);
                    }
                    return false;
                } else {
                    log.warn("unknown message type: {}", messageType);
                    MyConcurrentUtils.runAndWait(() -> sessionEventConsumers.onOtherMessage(this, line),
                            Optional.ofNullable(sessionEventConsumers.onOtherMessageTimeout(this, line)).orElse(defaultEventTimeout));
                    return false;
                }
            }, () -> active != null && active.hasPending());
            if (active != null) {
                active.checkWrite();
            }
            if (active != null && !finished.get()) {
                throw new IOException("CLI stream ended without a result");
            }
        } catch (Exception e) {
            // A late result has no turn correlation ID and must never reach a retry.
            if (active != null || e.getCause() instanceof TimeoutException || e.getCause() instanceof InterruptedException) {
                if (active != null) {
                    active.close();
                    if (mcp == active) {
                        mcp = null;
                    }
                }
                try {
                    transport.close();
                } catch (Exception cleanup) {
                    e.addSuppressed(cleanup);
                }
            }
            throw new SessionSendPromptException("Failed to send prompt", e);
        } finally {
            if (active != null) {
                active.cancelAll();
            }
        }
    }

    /**
     * Gets the current session ID.
     *
     * @return The session ID, or null if not available
     */
    public String getSessionId() {
        return Optional.ofNullable(lastSdkSystemMessage).map(SDKSystemMessage::getSessionId).orElse(null);
    }

    /**
     * Checks if the session is available for operations.
     *
     * @return true if the session is available, false otherwise
     */
    public boolean isAvailable() {
        return transport.isAvailable();
    }

    /**
     * Gets the capabilities of the CLI.
     *
     * @return A Capabilities object representing the CLI's capabilities
     */
    public Capabilities getCapabilities() {
        return Optional.ofNullable(lastCliControlInitializeResponse).map(CLIControlInitializeResponse::getCapabilities).orElse(new Capabilities());
    }

    private String getControlResponseSubtype(JSONObject jsonObject) {
        JSONObject responseObject = jsonObject.getJSONObject("response");
        if (responseObject != null && responseObject.containsKey("subtype")) {
            return responseObject.getString("subtype");
        }
        return jsonObject.getString("subtype");
    }

    private void checkAvailable() throws SessionControlException {
        if (!isAvailable()) {
            throw new SessionControlException("Session is not available");
        }
    }
}
