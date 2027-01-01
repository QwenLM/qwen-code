package com.alibaba.qwen.code.managedagent.config;

import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.boot.autoconfigure.web.servlet.WebMvcProperties;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.mock.env.MockEnvironment;

import java.net.InetAddress;
import java.util.HashMap;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class BrokerSecurityTest {
    private static final String KEY =
            "0123456789abcdef0123456789abcdef";

    @Test
    void rejectsUnsupportedProfilesWithoutEchoingInput() {
        for (String profile : new String[] {"", "synthetic-secret", "enterprise", "untrusted-saas"}) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.setEnvironment(new MockEnvironment()
                    .withProperty("QWEN_MANAGED_AGENT_SECURITY_PROFILE", profile));
            assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                    .hasMessage(profile.equals("enterprise") || profile.equals("untrusted-saas")
                            ? "Shared Managed security profiles are not supported."
                            : "Unknown Managed security profile.");
        }
    }

    @Test
    void rejectsConflictingSecurityProfiles() {
        for (String[] values : new String[][] {
                {"trusted-local", "enterprise"},
                {"enterprise", "trusted-local"},
                {"trusted-local", "untrusted-saas"},
                {"untrusted-saas", "trusted-local"}
        }) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getSecurity().setProfile(values[0]);
            properties.setEnvironment(new MockEnvironment()
                    .withProperty("QWEN_MANAGED_AGENT_SECURITY_PROFILE", values[1]));
            assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessage("Conflicting Managed security profiles.");
        }
    }

    @Test
    void requiresLauncherAndSignedLocalListenersTogether() throws Exception {
        Map<String, Object> launcher = new HashMap<>();
        MockEnvironment env = new MockEnvironment() {
            @Override
            public Map<String, Object> getSystemEnvironment() {
                return launcher;
            }
        };
        env.setProperty("qwen.managed-agent.security.profile", "trusted-local");
        ManagedAgentProperties properties = Binder.get(env)
                .bind("qwen.managed-agent", ManagedAgentProperties.class).get();
        properties.setEnvironment(env);
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        env.setActiveProfiles("managed-local");
        assertThatThrownBy(() -> security(properties, "127.0.0.1")).hasMessageContaining("launcher");
        env.setProperty("QWEN_MANAGED_LOCAL_LOOPBACK_ADMISSION", "v1");
        assertThatThrownBy(() -> security(properties, "127.0.0.1")).hasMessageContaining("launcher");
        launcher.put("QWEN_MANAGED_LOCAL_LOOPBACK_ADMISSION", "v1");
        assertThat(security(properties, "127.0.0.1").getMode()).isEqualTo(BrokerSecurity.Mode.SIGNED);
        assertThatThrownBy(() -> security(properties, "0.0.0.0")).hasMessageContaining("launcher");
        properties.getAuth().setSigningKey("short");
        assertThatThrownBy(() -> security(properties, "127.0.0.1")).hasMessageContaining("32 bytes");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setMode("auto");
        assertThatThrownBy(() -> security(properties, "127.0.0.1")).hasMessageContaining("launcher");
        properties.getAuth().setMode("signed");
        properties.getAuth().setAllowInsecureBind(true);
        assertThatThrownBy(() -> security(properties, "127.0.0.1")).hasMessageContaining("launcher");
        properties.getAuth().setAllowInsecureBind(false);
        properties.getInternalServer().setPort(9080);
        assertThatThrownBy(() -> security(properties, "127.0.0.1")).hasMessageContaining("launcher");
        properties.getInternalServer().setPort(0);
        env.setProperty("management.server.port", "9081");
        assertThatThrownBy(() -> security(properties, "127.0.0.1")).hasMessageContaining("launcher");
    }

    @Test
    void localDirectoryImportRequiresExplicitTrustedLoopbackAuthority() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .hasMessageContaining("trusted actor header");
        properties.setTrustedActorHeader("X-Qwen-Actor-Id");
        assertThatCode(() -> security(properties, "127.0.0.1")).doesNotThrowAnyException();
        properties.getAuth().setAllowInsecureBind(true);
        assertThatThrownBy(() -> security(properties, "0.0.0.0")).hasMessageContaining("single-user");
    }

    @Test
    void localDirectoryImportAcceptsSignedLoopbackAuthority() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        for (String address : new String[] {"127.0.0.1", "::1"}) {
            assertThat(security(properties, address).getMode())
                    .as(address).isEqualTo(BrokerSecurity.Mode.SIGNED);
        }
    }

    @Test
    void localDirectoryImportRefusesSignedRemoteListenersEvenWithInsecureOverride() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setLocalDirectoryImportEnabled(true);
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setAllowInsecureBind(true);
        for (String address : new String[] {"0.0.0.0", "10.0.0.8", null}) {
            assertThatThrownBy(() -> security(properties, address))
                    .as(address).hasMessageContaining("single-user");
        }
    }

    @Test
    void autoResolvesOpenOnLoopback() throws Exception {
        BrokerSecurity security = security(new ManagedAgentProperties(),
                "127.0.0.1");
        assertThat(security.getMode()).isEqualTo(BrokerSecurity.Mode.OPEN);
    }

    @Test
    void autoHonorsTheInsecureBindOverride() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setAllowInsecureBind(true);
        assertThat(security(properties, "0.0.0.0").getMode())
                .isEqualTo(BrokerSecurity.Mode.OPEN);
    }

    @Test
    void runtimeBrokerRequiresAnInternalPortOnANonLoopbackPublicListener() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();

        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getAuth().setAllowInsecureBind(true);
        assertThatThrownBy(() -> security(properties, "10.0.0.8"))
                .hasMessageContaining("internal-server.port");
        properties.getInternalServer().setPort(8081);
        assertThatCode(() -> security(properties, "10.0.0.8"))
                .doesNotThrowAnyException();
    }

    @Test
    void refusesAContextPathThatWouldBypassThePathFilters()
            throws Exception {
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        server.getServlet().setContextPath("/broker");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        assertThatThrownBy(() -> new BrokerSecurity(properties, server, new WebMvcProperties()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("context-path");
    }

    @Test
    void refusesANonRootServletPathThatWouldBypassThePathFilters()
            throws Exception {
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        WebMvcProperties mvc = new WebMvcProperties();
        mvc.getServlet().setPath("/broker");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        assertThatThrownBy(() -> new BrokerSecurity(properties, server, mvc))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("servlet.path");
    }

    @Test
    void refusesAPlaintextStoreUrlEveryHarnessWouldReject()
            throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore()
                .setBaseUrl("http://broker.internal:4183");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allow-insecure-http");
        properties.getSessionStore()
                .setBaseUrl("http://127.example.com:4183");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allow-insecure-http");
        // A bare "127" is not loopback either: WHATWG URL parsing maps it
        // to 0.0.0.127, which the client refuses.
        properties.getSessionStore().setBaseUrl("http://127:4183");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allow-insecure-http");
        properties.getSessionStore().setAllowInsecureHttp(true);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
        properties.getSessionStore().setAllowInsecureHttp(false);
        properties.getSessionStore()
                .setBaseUrl("https://broker.internal:4183");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
        for (String loopback : new String[] {"http://127.0.0.1:4183",
                "http://localhost:4183", "http://broker.localhost:4183",
                "http://[::1]:4183", "http://127.1:4183"}) {
            properties.getSessionStore().setBaseUrl(loopback);
            assertThatCode(() -> security(properties, "127.0.0.1"))
                    .as(loopback)
                    .doesNotThrowAnyException();
        }
    }

    @Test
    void refusesAPlaintextNonLoopbackPublicationUrl() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getToolPublication().setEnabled(true);
        properties.getToolPublication()
                .setServiceBaseUrl("http://publication.internal:4184");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("service-base-url");
        properties.getAuth().setAllowInsecureBind(true);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
        properties.getAuth().setAllowInsecureBind(false);
        properties.getToolPublication()
                .setServiceBaseUrl("https://publication.internal:4184");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();

        // The consumer resolves /internal/... against the base, so a path
        // prefix or a loopback spelling outside its literal set is refused
        // even with TLS.
        for (String bad : new String[] {
                "https://publication.internal:4184/broker/",
                "http://127.0.0.2:4184"}) {
            properties.getToolPublication().setServiceBaseUrl(bad);
            assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                    .as(bad)
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("service-base-url");
        }
        for (String good : new String[] {"http://127.0.0.1:4184",
                "http://localhost:4184", "http://[::1]:4184"}) {
            properties.getToolPublication().setServiceBaseUrl(good);
            assertThatCode(() -> security(properties, "127.0.0.1"))
                    .as(good)
                    .doesNotThrowAnyException();
        }
    }

    @Test
    void theInsecureBindOverrideNamesEveryGuardItSkips() throws Exception {
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(BrokerSecurity.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> appender =
                new ch.qos.logback.core.read.ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getAuth().setAllowInsecureBind(true);
            properties.getSessionStore().setEnabled(true);
            properties.getToolPublication().setEnabled(true);
            properties.getToolPublication()
                    .setServiceBaseUrl("http://10.0.0.10:4184");
            BrokerSecurity security = security(properties, "10.0.0.8");
            assertThat(security.getMode()).isEqualTo(BrokerSecurity.Mode.OPEN);
            assertThat(appender.list).anySatisfy(event -> assertThat(
                    event.getFormattedMessage())
                    .contains("skipped=")
                    .contains("public-bind")
                    .contains("internal-binding-key")
                    .contains("publication-transport"));
        } finally {
            logger.detachAppender(appender);
        }
    }

    @Test
    void autoRefusesNonLoopbackAndWildcardAddresses() throws Exception {
        for (String address : new String[] {"0.0.0.0", "10.0.0.8"}) {
            assertThatThrownBy(
                            () -> security(new ManagedAgentProperties(),
                                    address))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("auth.mode");
        }
        assertThatThrownBy(() -> security(new ManagedAgentProperties(), null))
                .isInstanceOf(IllegalStateException.class);
    }

    @Test
    void openRequiresLoopbackUnlessExplicitlyOverridden() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("open");
        assertThatThrownBy(() -> security(properties, "10.0.0.8"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allow-insecure-bind");
        properties.getAuth().setAllowInsecureBind(true);
        assertThat(security(properties, "10.0.0.8").getMode())
                .isEqualTo(BrokerSecurity.Mode.OPEN);
    }

    @Test
    void signedRequiresAdequateKeyAndNoHeaderStandIn() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("signing-key");
        properties.getAuth().setSigningKey("short");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class);
        properties.getAuth().setSigningKey(KEY);
        properties.setTrustedActorHeader("X-E2E-Trusted-Actor");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("trusted-actor-header");
        properties.setTrustedActorHeader("");
        BrokerSecurity security = security(properties, "10.0.0.8");
        assertThat(security.getMode()).isEqualTo(BrokerSecurity.Mode.SIGNED);
        assertThat(security.getSigningKey()).hasSize(32);
    }

    @Test
    void rejectsAnUnknownMode() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("mtls");
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("auto, open or signed");
    }

    @Test
    void internalSurfaceLeavingLoopbackRequiresTheBindingKey()
            throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getSessionStore().setEnabled(true);
        assertThatThrownBy(() -> security(properties, "10.0.0.8"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-key");
        properties.getSessionStore().setBindingKey(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assertThatCode(() -> security(properties, "10.0.0.8"))
                .doesNotThrowAnyException();

        ManagedAgentProperties dedicated = new ManagedAgentProperties();
        dedicated.getInternalServer().setPort(4183);
        dedicated.getInternalServer().setAddress("0.0.0.0");
        assertThatThrownBy(() -> security(dedicated, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-key");
        dedicated.getInternalServer().setAddress("127.0.0.1");
        assertThatCode(() -> security(dedicated, "127.0.0.1"))
                .doesNotThrowAnyException();
        // A blank address (unset template variable) binds loopback, exactly
        // as the connector resolves it.
        dedicated.getInternalServer().setAddress("");
        assertThatCode(() -> security(dedicated, "127.0.0.1"))
                .doesNotThrowAnyException();

        ManagedAgentProperties publications = new ManagedAgentProperties();
        publications.getAuth().setMode("signed");
        publications.getAuth().setSigningKey(KEY);
        publications.getToolPublication().setEnabled(true);
        assertThatThrownBy(() -> security(publications, "10.0.0.8"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-key");
    }

    @Test
    void refusesAnInternalPortEqualToThePublicPort() throws Exception {
        // Equal port numbers on different addresses bind two sockets, and
        // the port-based routing filter would serve /internal/** on the
        // public address.
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getInternalServer().setPort(8080);
        properties.getInternalServer().setAddress("127.0.0.1");
        ServerProperties server = new ServerProperties();
        server.setAddress(InetAddress.getByName("10.0.0.8"));
        server.setPort(8080);
        properties.getAuth().setAllowInsecureBind(true);
        assertThatThrownBy(() -> new BrokerSecurity(properties, server, new WebMvcProperties()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("internal-server.port");
        // An unset server.port is the Spring Boot default 8080.
        server.setPort(null);
        assertThatThrownBy(() -> new BrokerSecurity(properties, server, new WebMvcProperties()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("internal-server.port");
        properties.getInternalServer().setPort(8081);
        assertThatCode(() -> new BrokerSecurity(properties, server, new WebMvcProperties()))
                .doesNotThrowAnyException();
    }

    @Test
    void refusesASubSecondSignatureDrift() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setAllowedDrift(
                java.time.Duration.ofMillis(500));
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("allowed-drift");
    }

    @Test
    void refusesALoopbackStoreUrlMissingTheInternalPort() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        properties.getInternalServer().setPort(4183);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base-url");
        properties.getSessionStore()
                .setBaseUrl("http://127.0.0.1:4183");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    @Test
    void validatesInternalServerTlsAndSessionStoreSchemeAlignment()
            throws Exception {
        ManagedAgentProperties noPort = new ManagedAgentProperties();
        noPort.getInternalServer().getSsl().setBundle("internal");
        assertThatThrownBy(() -> security(noPort, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("internal-server.port");

        for (String mode : new String[] {"want", "need"}) {
            ManagedAgentProperties clientAuthWithoutBundle =
                    new ManagedAgentProperties();
            clientAuthWithoutBundle.getInternalServer().setPort(4183);
            clientAuthWithoutBundle.getInternalServer().getSsl()
                    .setClientAuth(mode);
            assertThatThrownBy(() -> security(clientAuthWithoutBundle,
                    "127.0.0.1"))
                    .as(mode)
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("internal-server.ssl.bundle");
        }

        ManagedAgentProperties invalidClientAuth = new ManagedAgentProperties();
        invalidClientAuth.getInternalServer().setPort(4183);
        invalidClientAuth.getInternalServer().getSsl().setBundle("internal");
        invalidClientAuth.getInternalServer().getSsl()
                .setClientAuth("required");
        assertThatThrownBy(() -> security(invalidClientAuth, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("none, want or need");

        ManagedAgentProperties loopbackHttpOnTls = new ManagedAgentProperties();
        loopbackHttpOnTls.getInternalServer().setPort(4183);
        loopbackHttpOnTls.getInternalServer().getSsl().setBundle("internal");
        loopbackHttpOnTls.getSessionStore().setEnabled(true);
        loopbackHttpOnTls.getSessionStore()
                .setBaseUrl("http://127.0.0.1:4183");
        assertThatThrownBy(() -> security(loopbackHttpOnTls, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("plaintext http")
                .hasMessageContaining("TLS internal listener");

        loopbackHttpOnTls.getSessionStore()
                .setBaseUrl("https://127.0.0.1:4183");
        assertThatCode(() -> security(loopbackHttpOnTls, "127.0.0.1"))
                .doesNotThrowAnyException();

        loopbackHttpOnTls.getInternalServer().setAddress("0.0.0.0");
        loopbackHttpOnTls.getSessionStore().setBindingKey(KEY);
        loopbackHttpOnTls.getSessionStore()
                .setBaseUrl("https://managed-agent-internal:4183");
        assertThatCode(() -> security(loopbackHttpOnTls, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    @Test
    void harnessRequiresEnabledSessionStoreAndBindingKey() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Session Store and binding key");
        properties.getSessionStore().setEnabled(true);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding key");
        properties.getAuth().setAllowInsecureBind(true);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding key");
        properties.getAuth().setAllowInsecureBind(false);
        properties.getSessionStore().setBindingKey("a".repeat(32));
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    @Test
    void refusesChannelsEnabledWithoutAnIsolatedInternalListener()
            throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getChannels().setEnabled(true);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("internal-server.port");
        properties.getInternalServer().setPort(4183);
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    @Test
    void refusesReusingTheSigningKeyAsTheBindingKey() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey(KEY);
        properties.getSessionStore().setBindingKey(KEY);
        assertThatThrownBy(() -> security(properties, "127.0.0.1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("must differ");
        properties.getSessionStore().setBindingKey(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assertThatCode(() -> security(properties, "127.0.0.1"))
                .doesNotThrowAnyException();
    }

    @Test
    void classifiesLoopbackAddresses() {
        for (String loopback : new String[] {"127.0.0.1", "127.1.2.3",
                "localhost", "LOCALHOST", "::1", "[::1]",
                "0:0:0:0:0:0:0:1"}) {
            assertThat(BrokerSecurity.isLoopback(loopback)).isTrue();
        }
        // Only resolver-independent negatives: a hostname lookup answers
        // whatever the runner's resolver says (a catch-all resolver maps
        // anything to loopback, which is then genuinely loopback).
        for (String remote : new String[] {"0.0.0.0", "10.0.0.8",
                "192.168.1.1", "", " "}) {
            assertThat(BrokerSecurity.isLoopback(remote)).isFalse();
        }
        assertThat(BrokerSecurity.isLoopback(null)).isFalse();
    }

    private static BrokerSecurity security(ManagedAgentProperties properties,
            String address) throws Exception {
        ServerProperties server = new ServerProperties();
        server.setAddress(address == null ? null
                : InetAddress.getByName(address));
        return new BrokerSecurity(properties, server, new WebMvcProperties());
    }
}
