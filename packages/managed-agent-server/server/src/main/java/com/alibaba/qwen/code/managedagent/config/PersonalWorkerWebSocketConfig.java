package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.PersonalWorkerStreamHandler;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;

/**
 * Registers the Personal NAT Worker multiplexed WebSocket stream at
 * {@code /v1/worker/v1/stream}, coexisting with HTTPS long-poll fallback.
 */
@Configuration
@EnableWebSocket
public class PersonalWorkerWebSocketConfig implements WebSocketConfigurer {
    private final PersonalWorkerStreamHandler handler;

    public PersonalWorkerWebSocketConfig(PersonalWorkerStreamHandler handler) {
        this.handler = handler;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(handler, PersonalWorkerStreamHandler.STREAM_PATH)
                .addInterceptors(handler.handshakeInterceptor());
    }
}
