package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.PersonalWorkerStreamRegistry;
import com.alibaba.qwen.code.managedagent.api.TerminalRelayHandler;
import com.alibaba.qwen.code.managedagent.api.TerminalRelayHandshakeInterceptor;
import com.alibaba.qwen.code.managedagent.api.TerminalTicketStore;
import com.alibaba.qwen.code.managedagent.personalworker.PersonalWorkerWorkspaceService;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceTerminalRelayService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceUserShellService;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean;

import java.net.http.HttpClient;
import java.util.concurrent.ExecutorService;

/**
 * The Managed Web Terminal endpoint. Registered only when the Runtime Broker
 * is enabled, because a terminal-capable binding only exists there. The full
 * terminal admission runs on the authenticated ticket endpoint; the upgrade
 * consumes the short-lived ticket, so the endpoint answers a typed refusal
 * until the opt-in is turned on and a valid ticket is offered.
 */
@Configuration
@EnableWebSocket
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
        name = "enabled", havingValue = "true")
public class TerminalWebSocketConfig implements WebSocketConfigurer {
    private final RuntimeBrokerService broker;
    private final ManagedAgentService sessions;
    private final ManagedAgentSettings settings;
    private final JdbcTemplate jdbc;
    private final PersonalWorkerStreamRegistry personalStreams;
    private final PersonalWorkerWorkspaceService personalWorkspaces;

    public TerminalWebSocketConfig(RuntimeBrokerService broker,
            ManagedAgentService sessions, ManagedAgentSettings settings,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this(broker, sessions, settings, jdbc, null, null);
    }

    @Autowired
    public TerminalWebSocketConfig(RuntimeBrokerService broker,
            ManagedAgentService sessions, ManagedAgentSettings settings,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            ObjectProvider<PersonalWorkerStreamRegistry> personalStreams,
            ObjectProvider<PersonalWorkerWorkspaceService> personalWorkspaces) {
        this.broker = broker;
        this.sessions = sessions;
        this.settings = settings;
        this.jdbc = jdbc;
        this.personalStreams = personalStreams == null ? null : personalStreams.getIfAvailable();
        this.personalWorkspaces =
                personalWorkspaces == null ? null : personalWorkspaces.getIfAvailable();
    }

    @Bean
    public TerminalTicketStore terminalTicketStore() {
        return new TerminalTicketStore(jdbc);
    }

    @Bean
    public WorkspaceTerminalRelayService workspaceTerminalRelayService() {
        return new WorkspaceTerminalRelayService(sessions, broker, settings, personalWorkspaces);
    }

    @Bean(destroyMethod = "close")
    @ConditionalOnMissingBean(WorkspaceUserShellService.class)
    public WorkspaceUserShellService workspaceUserShellService(
            WorkspaceTerminalRelayService terminal,
            @Qualifier("managedAgentObjectMapper") ObjectProvider<ObjectMapper> json,
            ObjectProvider<HttpClient> httpClient,
            @Qualifier("managedAgentExecutor") ObjectProvider<ExecutorService> executor) {
        return new WorkspaceUserShellService(sessions, broker, terminal,
                json.getIfAvailable(ObjectMapper::new), httpClient.getIfAvailable(),
                executor.getIfAvailable());
    }

    @Bean(destroyMethod = "close")
    public TerminalRelayHandler terminalRelayHandler() {
        return new TerminalRelayHandler(broker, personalStreams);
    }

    /**
     * The browser leg must accept a whole paste as one message. Tomcat's
     * default 8 KiB buffer would close a larger frame with 1009 before the
     * relay ever sees it. Raise the container ceiling to the relay's own
     * pending-byte bound (8 MiB); a larger buffer would only move the
     * rejection into the relay's send() accounting.
     */
    @Bean
    public ServletServerContainerFactoryBean terminalWebSocketContainer() {
        ServletServerContainerFactoryBean container =
                new ServletServerContainerFactoryBean();
        int maxMessageBytes = TerminalRelayHandler.MAX_TERMINAL_MESSAGE_BYTES;
        container.setMaxBinaryMessageBufferSize(maxMessageBytes);
        container.setMaxTextMessageBufferSize(maxMessageBytes);
        return container;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        // The intercepted @Bean calls return the singletons the ticket
        // controller also injects; mint and consume must share one store.
        registry.addHandler(terminalRelayHandler(),
                        PublicSurface
                                .TERMINAL_UPGRADE_PATH)
                .addInterceptors(new TerminalRelayHandshakeInterceptor(
                        terminalTicketStore(), workspaceTerminalRelayService()));
    }
}
