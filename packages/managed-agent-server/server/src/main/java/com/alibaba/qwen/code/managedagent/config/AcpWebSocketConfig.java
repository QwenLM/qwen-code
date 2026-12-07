package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.ManagedAcpController;
import com.alibaba.qwen.code.managedagent.api.ManagedAcpWebSocketHandler;
import jakarta.servlet.ServletContext;
import jakarta.websocket.server.ServerContainer;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.SmartInitializingSingleton;
import org.springframework.context.annotation.Bean;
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

    public AcpWebSocketConfig(ManagedAcpWebSocketHandler handler) {
        this.handler = handler;
    }

    @Bean
    public SmartInitializingSingleton acpWebSocketBufferInitializer(
            ObjectProvider<ServletContext> servletContextProvider) {
        return () -> {
            ServletContext servletContext = servletContextProvider.getIfAvailable();
            if (servletContext == null) {
                return;
            }
            Object attr = servletContext.getAttribute("jakarta.websocket.server.ServerContainer");
            if (attr instanceof ServerContainer container) {
                if (container.getDefaultMaxTextMessageBufferSize() < ManagedAcpController.MAX_REQUEST_BYTES) {
                    container.setDefaultMaxTextMessageBufferSize(ManagedAcpController.MAX_REQUEST_BYTES);
                }
                if (container.getDefaultMaxBinaryMessageBufferSize() < ManagedAcpController.MAX_REQUEST_BYTES) {
                    container.setDefaultMaxBinaryMessageBufferSize(ManagedAcpController.MAX_REQUEST_BYTES);
                }
            }
        };
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(handler, "/acp")
                .addInterceptors(new ManagedAcpWebSocketHandler.AcpHandshakeInterceptor());
    }
}
