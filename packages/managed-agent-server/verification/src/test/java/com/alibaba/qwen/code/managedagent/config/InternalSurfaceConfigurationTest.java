package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.InternalSurfaceConfiguration.RoutingFilter;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.catalina.connector.Connector;
import org.apache.coyote.http11.AbstractHttp11Protocol;
import org.apache.tomcat.util.net.SSLHostConfig;
import org.junit.jupiter.api.Test;
import org.springframework.boot.ssl.DefaultSslBundleRegistry;
import org.springframework.boot.ssl.NoSuchSslBundleException;
import org.springframework.boot.ssl.SslBundle;
import org.springframework.boot.ssl.SslBundleKey;
import org.springframework.boot.ssl.SslOptions;
import org.springframework.boot.ssl.SslStoreBundle;
import org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.Ssl;
import org.springframework.core.Ordered;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.security.KeyStore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class InternalSurfaceConfigurationTest {
    private static final int INTERNAL = 4183;
    private static final int PUBLIC = 8080;

    @Test
    void staysInactiveWithoutADedicatedPort() throws Exception {
        RoutingFilter filter = new RoutingFilter(properties(0),
                new ObjectMapper());
        MockHttpServletRequest request = request(
                "/internal/managed-session-store/v1/sessions/s/restore",
                PUBLIC);
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request, new MockHttpServletResponse(), chain);
        assertThat(chain.getRequest()).isNotNull();
        assertThat(filter.getOrder()).isEqualTo(Ordered.HIGHEST_PRECEDENCE);
    }

    @Test
    void keepsEachSurfaceOnItsOwnListener() throws Exception {
        RoutingFilter filter = new RoutingFilter(properties(INTERNAL),
                new ObjectMapper());

        MockHttpServletResponse internalOnPublic = new MockHttpServletResponse();
        MockFilterChain first = new MockFilterChain();
        filter.doFilter(request(
                "/internal/managed-session-store/v1/sessions/s/restore",
                PUBLIC), internalOnPublic, first);
        assertThat(internalOnPublic.getStatus()).isEqualTo(404);
        assertThat(first.getRequest()).isNull();

        MockHttpServletResponse publicOnInternal = new MockHttpServletResponse();
        MockFilterChain second = new MockFilterChain();
        filter.doFilter(request("/v1/agents/sessions", INTERNAL),
                publicOnInternal, second);
        assertThat(publicOnInternal.getStatus()).isEqualTo(404);
        assertThat(second.getRequest()).isNull();

        MockHttpServletResponse internalOk = new MockHttpServletResponse();
        MockFilterChain third = new MockFilterChain();
        filter.doFilter(request(
                "/internal/managed-session-store/v1/sessions/s/restore",
                INTERNAL), internalOk, third);
        assertThat(internalOk.getStatus()).isEqualTo(200);
        assertThat(third.getRequest()).isNotNull();

        MockHttpServletResponse publicOk = new MockHttpServletResponse();
        MockFilterChain fourth = new MockFilterChain();
        filter.doFilter(request("/v1/agents/sessions", PUBLIC), publicOk,
                fourth);
        assertThat(publicOk.getStatus()).isEqualTo(200);
        assertThat(fourth.getRequest()).isNotNull();
    }

    @Test
    void classifiesNormalizedSpellingsOnTheRoutedPath() throws Exception {
        RoutingFilter filter = new RoutingFilter(properties(INTERNAL),
                new ObjectMapper());
        for (String spelling : new String[] {
                "/%69nternal/managed-session-store/v1/sessions/s/restore",
                "/internal;/managed-session-store/v1/sessions/s/restore",
                "/internal;x=1/managed-session-store/v1/sessions/s/restore",
                "/%69nternal/runtime-broker/v1/tool-sessions:acquire",
                "/internal;/runtime-broker/v1/tool-sessions:acquire",
                "/internal;x=1/runtime-broker/v1/tool-sessions:acquire"}) {
            MockHttpServletResponse onPublic = new MockHttpServletResponse();
            MockFilterChain publicChain = new MockFilterChain();
            filter.doFilter(request(spelling, PUBLIC), onPublic,
                    publicChain);
            assertThat(onPublic.getStatus()).as(spelling).isEqualTo(404);
            assertThat(publicChain.getRequest()).as(spelling).isNull();

            MockHttpServletResponse onInternal = new MockHttpServletResponse();
            MockFilterChain internalChain = new MockFilterChain();
            filter.doFilter(request(spelling, INTERNAL), onInternal,
                    internalChain);
            assertThat(internalChain.getRequest()).as(spelling).isNotNull();
        }
    }

    @Test
    void theClassifierIgnoresTheRequestContentCharset() throws Exception {
        // The router decodes the URI as UTF-8; a Content-Type charset must
        // not give the classifier a different view.
        RoutingFilter filter = new RoutingFilter(properties(INTERNAL),
                new ObjectMapper());
        MockHttpServletRequest encoded = request(
                "/%69%6Eternal/managed-session-store/v1/sessions/s/restore",
                PUBLIC);
        encoded.setCharacterEncoding("UTF-16");
        MockHttpServletResponse onPublic = new MockHttpServletResponse();
        MockFilterChain publicChain = new MockFilterChain();
        filter.doFilter(encoded, onPublic, publicChain);
        assertThat(onPublic.getStatus()).isEqualTo(404);
        assertThat(publicChain.getRequest()).isNull();

        MockHttpServletRequest internal = request(
                "/%69%6Eternal/managed-session-store/v1/sessions/s/restore",
                INTERNAL);
        internal.setCharacterEncoding("UTF-16");
        MockFilterChain internalChain = new MockFilterChain();
        filter.doFilter(internal, new MockHttpServletResponse(),
                internalChain);
        assertThat(internalChain.getRequest()).isNotNull();
    }

    @Test
    void warnsWhenTheInternalListenerLeavesLoopbackWithoutTls() {
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(InternalSurfaceConfiguration.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> appender =
                new ch.qos.logback.core.read.ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            ManagedAgentProperties properties = properties(INTERNAL);
            properties.getInternalServer().setAddress("10.0.0.8");
            new InternalSurfaceConfiguration(properties).customize(
                    new org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory());
            assertThat(appender.list).anySatisfy(event -> assertThat(
                    event.getFormattedMessage())
                    .contains("non-loopback")
                    .contains("cleartext"));
        } finally {
            logger.detachAppender(appender);
        }
    }

    @Test
    void warnsAboutCleartextCredentialsEvenWhenThePublicConnectorHasTls() {
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(InternalSurfaceConfiguration.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> appender =
                new ch.qos.logback.core.read.ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            ManagedAgentProperties properties = properties(INTERNAL);
            properties.getInternalServer().setAddress("10.0.0.8");
            var factory =
                    new org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory();
            var ssl = new org.springframework.boot.web.server.Ssl();
            ssl.setEnabled(true);
            factory.setSsl(ssl);
            new InternalSurfaceConfiguration(properties).customize(factory);
            assertThat(appender.list).anySatisfy(event -> assertThat(
                    event.getFormattedMessage())
                    .contains("non-loopback")
                    .contains("cleartext"));
        } finally {
            logger.detachAppender(appender);
        }
    }

    @Test
    void configuresTlsOnTheInternalConnectorWithoutCleartextWarnings()
            throws Exception {
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(InternalSurfaceConfiguration.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> appender =
                new ch.qos.logback.core.read.ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            KeyStore keyStore = emptyStore();
            KeyStore trustStore = emptyStore();
            DefaultSslBundleRegistry registry = new DefaultSslBundleRegistry();
            registry.registerBundle("internal", SslBundle.of(
                    SslStoreBundle.of(keyStore, "store-pass", trustStore),
                    SslBundleKey.of("key-pass", "server"),
                    SslOptions.of(
                            new String[] {
                                "TLS_AES_256_GCM_SHA384",
                                "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384"
                            },
                            new String[] {"TLSv1.3", "TLSv1.2"})));

            ManagedAgentProperties properties = properties(INTERNAL);
            properties.getInternalServer().setAddress("10.0.0.8");
            properties.getInternalServer().getSsl().setBundle("internal");
            properties.getInternalServer().getSsl().setClientAuth("need");

            TomcatServletWebServerFactory factory =
                    new TomcatServletWebServerFactory();
            Ssl publicSsl = new Ssl();
            publicSsl.setEnabled(true);
            factory.setSsl(publicSsl);

            new InternalSurfaceConfiguration(properties, () -> registry)
                    .customize(factory);

            assertThat(appender.list).noneSatisfy(event -> assertThat(
                    event.getFormattedMessage())
                    .containsAnyOf("cleartext", "serves plaintext"));
            assertThat(factory.getAdditionalTomcatConnectors()).hasSize(1);
            Connector connector = factory.getAdditionalTomcatConnectors().get(0);
            assertThat(connector.getScheme()).isEqualTo("https");
            assertThat(connector.getSecure()).isTrue();
            AbstractHttp11Protocol<?> protocol =
                    (AbstractHttp11Protocol<?>) connector.getProtocolHandler();
            assertThat(protocol.isSSLEnabled()).isTrue();
            SSLHostConfig[] configs = protocol.findSslHostConfigs();
            assertThat(configs).hasSize(1);
            SSLHostConfig config = configs[0];
            assertThat(config.getCertificateVerification())
                    .isEqualTo(SSLHostConfig.CertificateVerification.REQUIRED);
            assertThat(config.getProtocols())
                    .containsExactlyInAnyOrder("TLSv1.3", "TLSv1.2");
            assertThat(config.getCiphers())
                    .isEqualTo("ECDHE-RSA-AES256-GCM-SHA384");
            assertThat(config.getCipherSuites())
                    .isEqualTo("TLS_AES_256_GCM_SHA384");
            assertThat(config.getTruststore()).isSameAs(trustStore);
            assertThat(config.getCertificates()).hasSize(1);
            var certificate = config.getCertificates().iterator().next();
            assertThat(certificate.getCertificateKeystore()).isSameAs(keyStore);
            assertThat(certificate.getCertificateKeyAlias()).isEqualTo("server");
        } finally {
            logger.detachAppender(appender);
        }
    }

    @Test
    void reloadsInternalTlsBundleAndPreservesLiveConfigOnInvalidReload()
            throws Exception {
        KeyStore initialStore = emptyStore();
        KeyStore updatedStore = emptyStore();
        DefaultSslBundleRegistry registry = new DefaultSslBundleRegistry();
        registry.registerBundle("internal", SslBundle.of(
                SslStoreBundle.of(initialStore, "pass", null)));

        ManagedAgentProperties properties = properties(INTERNAL);
        properties.getInternalServer().getSsl().setBundle("internal");
        TomcatServletWebServerFactory factory =
                new TomcatServletWebServerFactory();
        new InternalSurfaceConfiguration(properties, () -> registry)
                .customize(factory);

        AbstractHttp11Protocol<?> protocol = (AbstractHttp11Protocol<?>)
                factory.getAdditionalTomcatConnectors().get(0)
                        .getProtocolHandler();
        assertThat(protocol.findSslHostConfigs()[0].getCertificates()
                .iterator().next().getCertificateKeystore())
                .isSameAs(initialStore);

        registry.updateBundle("internal", SslBundle.of(
                SslStoreBundle.of(updatedStore, "pass", null)));
        assertThat(protocol.findSslHostConfigs()[0].getCertificates()
                .iterator().next().getCertificateKeystore())
                .isSameAs(updatedStore);

        assertThatThrownBy(() -> registry.updateBundle("internal",
                SslBundle.of(SslStoreBundle.NONE)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("keystore");
        assertThat(protocol.findSslHostConfigs()[0].getCertificates()
                .iterator().next().getCertificateKeystore())
                .isSameAs(updatedStore);
    }

    @Test
    void refusesMissingOrIncompleteInternalTlsBundles() throws Exception {
        ManagedAgentProperties noProvider = properties(INTERNAL);
        noProvider.getInternalServer().getSsl().setBundle("internal");
        assertThatThrownBy(() -> new InternalSurfaceConfiguration(noProvider)
                .customize(new TomcatServletWebServerFactory()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Spring SSL bundles");

        DefaultSslBundleRegistry registry = new DefaultSslBundleRegistry();
        assertThatThrownBy(() -> new InternalSurfaceConfiguration(
                noProvider, () -> registry)
                .customize(new TomcatServletWebServerFactory()))
                .isInstanceOf(NoSuchSslBundleException.class);

        registry.registerBundle("no-keystore", SslBundle.of(SslStoreBundle.NONE));
        ManagedAgentProperties noKeystore = properties(INTERNAL);
        noKeystore.getInternalServer().getSsl().setBundle("no-keystore");
        assertThatThrownBy(() -> new InternalSurfaceConfiguration(
                noKeystore, () -> registry)
                .customize(new TomcatServletWebServerFactory()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("keystore");

        registry.registerBundle("no-trust", SslBundle.of(
                SslStoreBundle.of(emptyStore(), "pass", null)));
        for (String clientAuth : new String[] {"want", "need"}) {
            ManagedAgentProperties noTrust = properties(INTERNAL);
            noTrust.getInternalServer().getSsl().setBundle("no-trust");
            noTrust.getInternalServer().getSsl().setClientAuth(clientAuth);
            assertThatThrownBy(() -> new InternalSurfaceConfiguration(
                    noTrust, () -> registry)
                    .customize(new TomcatServletWebServerFactory()))
                    .as(clientAuth)
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("truststore");
        }

        ManagedAgentProperties noPort = properties(0);
        noPort.getInternalServer().getSsl().setBundle("no-trust");
        assertThatThrownBy(() -> new InternalSurfaceConfiguration(
                noPort, () -> registry)
                .customize(new TomcatServletWebServerFactory()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("internal-server.port");

        ManagedAgentProperties badClientAuth = properties(INTERNAL);
        badClientAuth.getInternalServer().getSsl().setBundle("no-trust");
        badClientAuth.getInternalServer().getSsl().setClientAuth("required");
        assertThatThrownBy(() -> new InternalSurfaceConfiguration(
                badClientAuth, () -> registry)
                .customize(new TomcatServletWebServerFactory()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("none, want or need");
    }

    private static KeyStore emptyStore() throws Exception {
        KeyStore store = KeyStore.getInstance("PKCS12");
        store.load(null, null);
        return store;
    }

    private static ManagedAgentProperties properties(int port) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getInternalServer().setPort(port);
        return properties;
    }

    private static MockHttpServletRequest request(String path, int port) {
        MockHttpServletRequest request = new MockHttpServletRequest("GET",
                path);
        request.setLocalPort(port);
        return request;
    }
}
