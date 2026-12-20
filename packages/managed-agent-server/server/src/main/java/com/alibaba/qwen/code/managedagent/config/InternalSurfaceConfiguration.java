package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.apache.catalina.connector.Connector;
import org.apache.coyote.http11.AbstractHttp11Protocol;
import org.apache.tomcat.util.net.SSLHostConfig;
import org.apache.tomcat.util.net.SSLHostConfigCertificate;
import org.apache.tomcat.util.net.openssl.ciphers.OpenSSLCipherConfigurationParser;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.ssl.SslBundle;
import org.springframework.boot.ssl.SslBundleKey;
import org.springframework.boot.ssl.SslBundles;
import org.springframework.boot.ssl.SslOptions;
import org.springframework.boot.ssl.SslStoreBundle;
import org.springframework.boot.web.embedded.tomcat.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.Ssl;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.Ordered;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.Supplier;

/**
 * Binds the internal surface (/internal/**) to its own connector when
 * qwen.managed-agent.internal-server.port is set, and keeps each route on
 * its own listener: internal paths answer 404 on the public connector and
 * everything else answers 404 on the internal one. When
 * qwen.managed-agent.internal-server.ssl.bundle is configured, the internal
 * connector serves HTTPS independently of server.ssl.
 */
@Configuration
public class InternalSurfaceConfiguration
        implements WebServerFactoryCustomizer<TomcatServletWebServerFactory> {
    private static final Logger LOG = LoggerFactory.getLogger(
            InternalSurfaceConfiguration.class);
    private final ManagedAgentProperties properties;
    private final Supplier<SslBundles> sslBundles;

    public InternalSurfaceConfiguration(ManagedAgentProperties properties) {
        this(properties, () -> null);
    }

    @Autowired
    public InternalSurfaceConfiguration(ManagedAgentProperties properties,
            ObjectProvider<SslBundles> sslBundles) {
        this(properties, sslBundles == null ? () -> null
                : sslBundles::getIfAvailable);
    }

    InternalSurfaceConfiguration(ManagedAgentProperties properties,
            Supplier<SslBundles> sslBundles) {
        this.properties = properties;
        this.sslBundles = sslBundles;
    }

    @Override
    public void customize(TomcatServletWebServerFactory factory) {
        ManagedAgentProperties.InternalServer internal =
                properties.getInternalServer();
        Ssl.ClientAuth clientAuth =
                BrokerSecurity.validateInternalServerSsl(internal);
        int port = internal.getPort();
        if (port <= 0) {
            return;
        }
        boolean internalTls = internal.isTlsEnabled();
        // Additional connectors never inherit server.ssl.
        boolean publicTls = factory.getSsl() != null
                && factory.getSsl().isEnabled();
        boolean loopback = BrokerSecurity.isLoopback(internal.getAddress());
        if (!internalTls && publicTls) {
            LOG.warn("The internal listener on port {} serves plaintext;"
                    + " server.ssl applies to the public connector only.",
                    port);
        }
        if (!internalTls && !loopback) {
            LOG.warn("The internal listener on port {} binds a non-loopback"
                    + " address and never inherits TLS; the writer credential"
                    + " crosses in cleartext.", port);
        }
        Connector connector = new Connector(
                TomcatServletWebServerFactory.DEFAULT_PROTOCOL);
        connector.setPort(port);
        String address = internal.getAddress();
        String hostAddress;
        try {
            hostAddress = InetAddress.getByName(address)
                    .getHostAddress();
            if (!connector.setProperty("address", hostAddress)) {
                throw new IllegalStateException(
                        "qwen.managed-agent.internal-server.address was"
                                + " rejected by the connector: " + address);
            }
        } catch (UnknownHostException error) {
            throw new IllegalStateException(
                    "qwen.managed-agent.internal-server.address is invalid: "
                            + address, error);
        }
        if (internalTls) {
            String bundleName = internal.getSsl().getBundle().trim();
            configureTls(connector, bundleName, clientAuth);
            factory.addAdditionalTomcatConnectors(connector);
            LOG.info("The internal listener binds {}:{} with TLS bundle '{}'"
                            + " (clientAuth={})",
                    hostAddress, port, bundleName,
                    clientAuth.name().toLowerCase(Locale.ROOT));
            return;
        }
        factory.addAdditionalTomcatConnectors(connector);
        LOG.info("The internal listener binds {}:{}", hostAddress, port);
    }

    private void configureTls(Connector connector, String bundleName,
            Ssl.ClientAuth clientAuth) {
        SslBundles bundles = sslBundles.get();
        if (bundles == null) {
            throw new IllegalStateException(
                    "qwen.managed-agent.internal-server.ssl.bundle requires"
                            + " Spring SSL bundles support.");
        }
        SslBundle bundle = bundles.getBundle(bundleName);
        validateSslBundle(bundleName, bundle, clientAuth);
        if (!(connector.getProtocolHandler()
                instanceof AbstractHttp11Protocol<?> protocol)) {
            throw new IllegalStateException(
                    "Internal TLS requires an AbstractHttp11Protocol Tomcat"
                            + " connector.");
        }
        String verification = Ssl.ClientAuth.map(
                clientAuth, "none", "optional", "required");
        connector.setScheme("https");
        connector.setSecure(true);
        protocol.setSSLEnabled(true);
        applySslBundle(protocol, verification, bundle);
        bundles.addBundleUpdateHandler(bundleName, updated -> {
            validateSslBundle(bundleName, updated, clientAuth);
            applySslBundle(protocol, verification, updated);
            LOG.info("Reloaded TLS bundle '{}' for the internal listener on"
                    + " port {}", bundleName, connector.getPort());
        });
    }

    private static void validateSslBundle(String bundleName, SslBundle bundle,
            Ssl.ClientAuth clientAuth) {
        if (bundle == null || bundle.getStores() == null
                || bundle.getStores().getKeyStore() == null) {
            throw new IllegalStateException(
                    "qwen.managed-agent.internal-server.ssl.bundle '"
                            + bundleName + "' must configure a keystore.");
        }
        if (clientAuth != Ssl.ClientAuth.NONE
                && bundle.getStores().getTrustStore() == null) {
            throw new IllegalStateException(
                    "qwen.managed-agent.internal-server.ssl.bundle '"
                            + bundleName + "' must configure a truststore when"
                            + " client-auth is "
                            + clientAuth.name().toLowerCase(Locale.ROOT)
                            + ".");
        }
    }

    private static void applySslBundle(AbstractHttp11Protocol<?> protocol,
            String certificateVerification, SslBundle bundle) {
        SSLHostConfig sslHostConfig = new SSLHostConfig();
        sslHostConfig.setHostName(protocol.getDefaultSSLHostConfigName());
        sslHostConfig.setCertificateVerification(certificateVerification);
        sslHostConfig.setSslProtocol(bundle.getProtocol());
        SslBundleKey key = bundle.getKey();
        SslStoreBundle stores = bundle.getStores();
        SslOptions options = bundle.getOptions();
        SSLHostConfigCertificate certificate = new SSLHostConfigCertificate(
                sslHostConfig, SSLHostConfigCertificate.Type.UNDEFINED);
        certificate.setCertificateKeystore(stores.getKeyStore());
        certificate.setCertificateKeystorePassword(
                stores.getKeyStorePassword() != null
                        ? stores.getKeyStorePassword() : "");
        if (key != null && key.getPassword() != null) {
            certificate.setCertificateKeyPassword(key.getPassword());
        }
        if (key != null && key.getAlias() != null) {
            certificate.setCertificateKeyAlias(key.getAlias());
        }
        sslHostConfig.addCertificate(certificate);
        if (stores.getTrustStore() != null) {
            sslHostConfig.setTrustStore(stores.getTrustStore());
        }
        if (options != null && options.getEnabledProtocols() != null) {
            sslHostConfig.setProtocols(String.join("+",
                    options.getEnabledProtocols()));
        }
        if (options != null) {
            configureCiphers(options, sslHostConfig);
        }
        protocol.addSslHostConfig(sslHostConfig, true);
    }

    private static void configureCiphers(SslOptions options,
            SSLHostConfig sslHostConfig) {
        String[] ciphers = options.getCiphers();
        if (ciphers == null || ciphers.length == 0) {
            return;
        }
        List<String> tls12 = new ArrayList<>();
        List<String> tls13 = new ArrayList<>();
        for (String cipher : ciphers) {
            if (isTls13Cipher(cipher)) {
                tls13.add(cipher);
            } else {
                tls12.add(cipher);
            }
        }
        sslHostConfig.setCiphers(String.join(",", tls12));
        sslHostConfig.setCipherSuites(String.join(",", tls13));
    }

    private static boolean isTls13Cipher(String cipher) {
        try {
            return OpenSSLCipherConfigurationParser.isTls13Cipher(cipher);
        } catch (RuntimeException error) {
            LOG.debug("Treating cipher '{}' as non-TLS-1.3", cipher, error);
            return false;
        }
    }

    @Component
    public static class RoutingFilter extends OncePerRequestFilter
            implements Ordered {
        private final int internalPort;
        private final ObjectMapper objectMapper;

        public RoutingFilter(ManagedAgentProperties properties,
                @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper) {
            this.internalPort = properties.getInternalServer().getPort();
            this.objectMapper = objectMapper;
        }

        @Override
        public int getOrder() {
            return Ordered.HIGHEST_PRECEDENCE;
        }

        @Override
        protected boolean shouldNotFilter(HttpServletRequest request) {
            return internalPort <= 0;
        }

        @Override
        protected void doFilterInternal(HttpServletRequest request,
                HttpServletResponse response, FilterChain chain)
                throws ServletException, IOException {
            boolean internal = request.getLocalPort() == internalPort;
            // Classify on the routed path: raw-URI spellings such as
            // /%69nternal/... or /internal;/... map to internal handlers.
            if (internal != PublicSurface.internal(request)) {
                response.setStatus(HttpServletResponse.SC_NOT_FOUND);
                response.setContentType(MediaType.APPLICATION_JSON_VALUE);
                objectMapper.writeValue(response.getOutputStream(),
                        ApiExceptionHandler.envelope(request, "not_found",
                                "The requested endpoint does not exist on this listener."));
                return;
            }
            chain.doFilter(request, response);
        }
    }
}
