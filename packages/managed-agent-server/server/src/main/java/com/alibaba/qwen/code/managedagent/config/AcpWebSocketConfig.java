package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.AcpTicketStore;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpWebSocketHandler;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;

/**
 * Registers the multiplexed ACP v1 WebSocket endpoint at {@code /acp},
 * coexisting with the HTTP POST + SSE surface.
 */
@Configuration
@EnableWebSocket
public class AcpWebSocketConfig implements WebSocketConfigurer {
    private final ManagedAcpWebSocketHandler handler;
    private final AcpTicketStore tickets;

    public AcpWebSocketConfig(ManagedAcpWebSocketHandler handler, AcpTicketStore tickets) {
        this.handler = handler;
        this.tickets = tickets;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(handler, "/acp")
                .addInterceptors(new ManagedAcpWebSocketHandler.AcpHandshakeInterceptor(handler, tickets));
    }
}
