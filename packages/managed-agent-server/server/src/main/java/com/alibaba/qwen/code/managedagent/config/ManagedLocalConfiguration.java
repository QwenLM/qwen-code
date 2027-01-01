package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import org.apache.commons.lang3.StringUtils;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.EnumerablePropertySource;
import org.springframework.core.env.Environment;
import org.springframework.core.env.PropertySource;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

@Configuration
@Profile("managed-local")
public class ManagedLocalConfiguration {
    static final String H2_DRIVER = "org.h2.Driver";
    static final String H2_USERNAME = "qwen";
    static final String MYSQL_DRIVER = "com.mysql.cj.jdbc.Driver";

    private static final List<String> MYSQL_URL_PREFIXES = List.of("jdbc:mysql://", "jdbc:mysql+srv://");
    private static final String H2_DATABASE = "database/managed";
    private static final Set<String> SYSTEM_CATALOGS =
            Set.of("mysql", "sys", "information_schema", "performance_schema");
    static final Set<String> DISALLOWED_MYSQL_QUERY_PARAMS = Set.of(
            "user",
            "password",
            "autodeserialize",
            "queryinterceptors",
            "statementinterceptors",
            "allowloadlocalinfile",
            "allowurlinlocalinfile",
            "allowloadlocalinfileinpath",
            "socketfactory",
            "authenticationplugins",
            "defaultauthenticationplugin",
            "authenticationwebauthncallbackhandler",
            "authenticationopenidconnectcallbackhandler",
            "logger",
            "profilereventhandler",
            "clientinfoprovider",
            "serverconfigcachefactory",
            "parseinfocachefactory",
            "queryinfocachefactory",
            "exceptioninterceptors",
            "connectionlifecycleinterceptors",
            "propertiestransform",
            "loadbalanceexceptionchecker",
            "loadbalancestrategy",
            "ha.loadbalancestrategy",
            "haloadbalancestrategy",
            "serverrsapublickeyfile",
            "trustcertificatekeystoreurl",
            "clientcertificatekeystoreurl",
            "ociconfigfile",
            "idtokenfile",
            "password1",
            "password2",
            "password3",
            "protocol",
            "path",
            "namedpipepath",
            "host",
            "port",
            "dbname",
            "address",
            "dnssrv");
    private static final Pattern HOST_PORT_PATTERN = Pattern.compile("^[A-Za-z0-9._-]+(?::([0-9]{1,5}))?$");
    private static final Pattern IPV6_PORT_PATTERN = Pattern.compile("^\\[[0-9A-Fa-f:.]+\\](?::([0-9]{1,5}))?$");

    @Bean(name = "managedAgentDataSource", destroyMethod = "close")
    DruidDataSource managedLocalDataSource(DataSourceProperties source,
            ServerProperties server, ManagedAgentProperties properties,
            Environment environment) throws IOException {
        Path directory = Path.of(environment.getRequiredProperty(
                "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY"));
        requirePrivateDirectory(directory);
        String url = source.getUrl();
        boolean mysql = isMySqlUrlPrefix(url);
        if (mysql) {
            rejectUnresolvedSpringPlaceholders(environment);
            validateMySqlUrl(url);
            if (StringUtils.isNotBlank(source.getDriverClassName())
                    && !MYSQL_DRIVER.equals(source.getDriverClassName())) {
                throw new IllegalStateException("Managed local MySQL database requires " + MYSQL_DRIVER);
            }
            if (StringUtils.isBlank(source.getUsername())) {
                throw new IllegalStateException("Managed local MySQL database requires a non-blank username");
            }
        } else {
            if (directory.toString().contains(";")) {
                throw new IllegalStateException("Managed local data directory cannot contain ';'");
            }
            if (!jdbcUrl(directory).equals(url)) {
                throw new IllegalStateException(
                        "Managed local requires its private file H2 database or a MySQL JDBC URL");
            }
            if (StringUtils.isNotBlank(source.getDriverClassName())
                    && !H2_DRIVER.equals(source.getDriverClassName())) {
                throw new IllegalStateException("Managed local H2 database requires " + H2_DRIVER);
            }
        }
        if (environment.getProperty("spring.h2.console.enabled", Boolean.class, false)) {
            throw new IllegalStateException("Managed local does not expose an H2 Web console");
        }
        if (server.getAddress() == null || !server.getAddress().isLoopbackAddress()
                || !BrokerSecurity.isLoopback(properties.getInternalServer().getAddress())) {
            throw new IllegalStateException("Managed local listeners must use loopback addresses");
        }
        requireLoopbackUrl(properties.getSessionStore().getBaseUrl());
        var broker = properties.getRuntimeBroker();
        if (!"signed".equals(properties.getAuth().getMode())
                || !"local-process".equals(broker.getProvisioner())
                || !broker.isDurableLocalProcess() || !broker.isVerifiedWorkspaceRecoveryEnabled()
                || broker.getSsh().isEnabled() || !broker.getSsh().getNodes().isEmpty()
                || !broker.getWorkspaceMounts().isEmpty()
                || !directory.resolve("runtime").toString().equals(broker.getStateDirectory())
                || !directory.resolve("legacy").toString().equals(broker.getWorkspaceCwd())
                || !directory.resolve("workspaces").toString().equals(broker.getWorkspaceCreationRoot())) {
            throw new IllegalStateException("Managed local requires signed authentication and private local Workspaces");
        }
        if (properties.getEventTransport().isEnabled()
                || properties.getObjectStorage().isEnabled()
                || properties.getSessionResourceGc().isEnabled()) {
            throw new IllegalStateException(
                    "Managed local does not support RocketMQ event transport, OSS object storage, or session resource GC");
        }
        if (properties.getToolPublication().isEnabled()) {
            requireLoopbackUrl(properties.getToolPublication().getServiceBaseUrl());
        }
        List<String> directories = mysql
                ? List.of("runtime", "workspaces", "legacy")
                : List.of("database", "runtime", "workspaces", "legacy");
        for (String name : directories) {
            ensurePrivateChildDirectory(directory, name);
        }
        if (properties.getToolPublication().isEnabled()) {
            ensurePrivateChildDirectory(directory, "tool-publications");
        }
        if (!mysql) {
            try (var files = Files.list(directory.resolve("database"))) {
                if (files.anyMatch(Files::isSymbolicLink)) {
                    throw new IllegalStateException("Managed local database files cannot be symbolic links");
                }
            }
        }
        DruidDataSource dataSource = new DruidDataSource();
        dataSource.setUrl(url);
        dataSource.setUsername(mysql ? source.getUsername()
                : StringUtils.defaultIfBlank(source.getUsername(), H2_USERNAME));
        dataSource.setPassword(source.getPassword() == null ? "" : source.getPassword());
        dataSource.setMaxActive(20);
        dataSource.setMaxWait(30_000);
        dataSource.setValidationQuery("SELECT 1");
        if (mysql) {
            dataSource.setDriverClassName(MYSQL_DRIVER);
            dataSource.setTestWhileIdle(true);
            ManagedDataSourceDefaults.applyMySqlDefaults(dataSource);
        } else {
            dataSource.setDriverClassName(H2_DRIVER);
            dataSource.setInitialSize(1);
            dataSource.setMinIdle(1);
            dataSource.setKeepAlive(true);
            if (properties.getTelemetry().isMetricsExportEnabled()) {
                dataSource.getProxyFilters().add(new ManagedLocalDbDiagnostics(h2File(directory)));
            }
        }
        return dataSource;
    }

    @Bean
    @ConditionalOnProperty(prefix = "qwen.managed-agent.tool-publication",
            name = "enabled", havingValue = "true")
    @ConditionalOnMissingBean(ToolPublicationObjectStore.class)
    public ToolPublicationObjectStore managedLocalToolPublicationObjectStore(
            Environment environment, ManagedAgentProperties properties) throws IOException {
        Path root = Path.of(environment.getRequiredProperty(
                "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY"));
        if (!root.isAbsolute()) {
            throw new IllegalStateException("Managed local data directory must be absolute");
        }
        requirePrivateDirectory(root);
        Path storeRoot = ensurePrivateChildDirectory(root, "tool-publications");
        var store = new ManagedLocalToolPublicationObjectStore(storeRoot);
        store.removeStaleStagingFiles(properties.getToolPublication().getDeletionGrace());
        return store;
    }

    private static Path ensurePrivateChildDirectory(Path parent, String name) throws IOException {
        Path child = parent.resolve(name);
        if (!Files.exists(child, LinkOption.NOFOLLOW_LINKS)) {
            Files.createDirectory(child, PosixFilePermissions.asFileAttribute(
                    PosixFilePermissions.fromString("rwx------")));
        }
        requirePrivateDirectory(child);
        return child;
    }

    static String jdbcUrl(Path directory) {
        return "jdbc:h2:file:" + directory.resolve(H2_DATABASE)
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_ON_EXIT=FALSE;WRITE_DELAY=0";
    }

    private static Path h2File(Path directory) {
        return directory.resolve(H2_DATABASE + ".mv.db");
    }

    static boolean isMySqlUrlPrefix(String url) {
        return url != null && MYSQL_URL_PREFIXES.stream().anyMatch(url::startsWith);
    }

    private static void rejectUnresolvedSpringPlaceholders(Environment environment) {
        if (!(environment instanceof ConfigurableEnvironment configurable)) {
            return;
        }
        for (PropertySource<?> propertySource : configurable.getPropertySources()) {
            if (!(propertySource instanceof EnumerablePropertySource<?> enumerable)) {
                continue;
            }
            boolean matched = false;
            for (String name : enumerable.getPropertyNames()) {
                if (!isSpringDataSourceUrlProperty(name)) {
                    continue;
                }
                Object rawValue = enumerable.getProperty(name);
                if (rawValue == null) {
                    continue;
                }
                matched = true;
                if (rawValue instanceof String value && value.contains("${")) {
                    throw new IllegalStateException(
                            "Managed local MySQL URL cannot contain unresolved Spring placeholders");
                }
            }
            if (matched) {
                return;
            }
        }
    }

    private static boolean isSpringDataSourceUrlProperty(String name) {
        StringBuilder normalized = new StringBuilder(name.length());
        for (int i = 0; i < name.length(); i++) {
            char ch = name.charAt(i);
            normalized.append(ch == '.' ? '_' : Character.toUpperCase(ch));
        }
        return "SPRING_DATASOURCE_URL".contentEquals(normalized);
    }

    static void validateMySqlUrl(String url) {
        if (url == null || url.isEmpty()) {
            throw new IllegalStateException("Managed local MySQL URL must not be empty");
        }
        for (int i = 0; i < url.length(); i++) {
            char ch = url.charAt(i);
            if (ch <= 0x20 || ch == 0x7F) {
                throw new IllegalStateException(
                        "Managed local MySQL URL cannot contain whitespace or control characters");
            }
        }
        if (url.contains("${")) {
            throw new IllegalStateException(
                    "Managed local MySQL URL cannot contain unresolved Spring placeholders");
        }
        String prefix = MYSQL_URL_PREFIXES.stream()
                .filter(url::startsWith)
                .findFirst()
                .orElseThrow(() -> new IllegalStateException(
                        "Managed local MySQL URL must start with jdbc:mysql:// or jdbc:mysql+srv://"));
        String rest = url.substring(prefix.length());
        if (rest.indexOf('#') >= 0) {
            throw new IllegalStateException("Managed local MySQL URL cannot contain a '#' fragment");
        }
        int queryIndex = rest.indexOf('?');
        String authorityAndPath = queryIndex < 0 ? rest : rest.substring(0, queryIndex);
        String query = queryIndex < 0 ? "" : rest.substring(queryIndex + 1);
        int slashIndex = authorityAndPath.indexOf('/');
        if (slashIndex <= 0) {
            throw new IllegalStateException("Managed local MySQL URL must include both host and database name");
        }
        String authority = authorityAndPath.substring(0, slashIndex);
        String rawCatalog = authorityAndPath.substring(slashIndex + 1);
        validateMySqlAuthority(authority, "jdbc:mysql+srv://".equals(prefix));
        validateMySqlCatalog(rawCatalog);
        if (queryIndex >= 0) {
            validateMySqlQuery(query);
        }
    }

    private static void validateMySqlAuthority(String authority, boolean srv) {
        if (authority.indexOf('@') >= 0) {
            throw new IllegalStateException(
                    "Managed local MySQL URL must not embed credentials; configure username and password separately");
        }
        String[] hosts = authority.split(",", -1);
        if (srv && hosts.length != 1) {
            throw new IllegalStateException("Managed local jdbc:mysql+srv:// URL accepts a single SRV host");
        }
        for (String host : hosts) {
            var matcher = host.startsWith("[")
                    ? IPV6_PORT_PATTERN.matcher(host)
                    : HOST_PORT_PATTERN.matcher(host);
            if (!matcher.matches()) {
                throw new IllegalStateException("Managed local MySQL URL contains an invalid host specification");
            }
            String portGroup = matcher.group(1);
            if (portGroup != null) {
                if (srv) {
                    throw new IllegalStateException("Managed local jdbc:mysql+srv:// URL cannot include a port");
                }
                int port = Integer.parseInt(portGroup);
                if (port < 1 || port > 65_535) {
                    throw new IllegalStateException("Managed local MySQL URL port must be between 1 and 65535");
                }
            }
        }
    }

    private static void validateMySqlCatalog(String rawCatalog) {
        if (rawCatalog.isEmpty() || rawCatalog.indexOf('/') >= 0) {
            throw new IllegalStateException("Managed local MySQL URL must specify a single non-empty database name");
        }
        if (rawCatalog.indexOf('+') >= 0) {
            throw new IllegalStateException("Managed local MySQL URL database name cannot contain a raw '+'"
                    + " because Connector/J decodes it as a space; use %2B for a literal plus");
        }
        String decoded = decodePercentStrict(rawCatalog, "database name");
        if (decoded.isEmpty()
                || decoded.indexOf('/') >= 0
                || decoded.indexOf('?') >= 0
                || decoded.indexOf('#') >= 0
                || containsControlOrWhitespace(decoded)) {
            throw new IllegalStateException(
                    "Managed local MySQL URL database name cannot be empty or contain '/', '?', '#', whitespace, or control characters");
        }
        if (SYSTEM_CATALOGS.contains(decoded.toLowerCase(Locale.ROOT))) {
            throw new IllegalStateException("Managed local MySQL URL cannot target a MySQL system catalog");
        }
    }

    private static boolean containsControlOrWhitespace(String value) {
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch <= 0x20 || (ch >= 0x7F && ch <= 0x9F)) {
                return true;
            }
        }
        return false;
    }

    private static void validateMySqlQuery(String query) {
        if (query.isEmpty()) {
            return;
        }
        for (String pair : query.split("&", -1)) {
            if (pair.isEmpty()) {
                continue;
            }
            int eq = pair.indexOf('=');
            String rawKey = eq < 0 ? pair : pair.substring(0, eq);
            String decodedKey = decodePercentStrict(rawKey, "query parameter");
            String normalizedRaw = rawKey.trim().toLowerCase(Locale.ROOT);
            String normalizedDecoded = decodedKey.trim().toLowerCase(Locale.ROOT);
            if (DISALLOWED_MYSQL_QUERY_PARAMS.contains(normalizedRaw)
                    || DISALLOWED_MYSQL_QUERY_PARAMS.contains(normalizedDecoded)) {
                throw new IllegalStateException(
                        "Managed local MySQL URL disallows query parameter: " + normalizedDecoded);
            }
        }
    }

    private static String decodePercentStrict(String value, String label) {
        StringBuilder out = new StringBuilder(value.length());
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch != '%') {
                flushPercentBytes(bytes, out, label);
                out.append(ch);
                continue;
            }
            if (i + 2 >= value.length()) {
                throw invalidPercentEncoding(label, null);
            }
            int high = hexValue(value.charAt(i + 1));
            int low = hexValue(value.charAt(i + 2));
            if (high < 0 || low < 0) {
                throw invalidPercentEncoding(label, null);
            }
            bytes.write((high << 4) | low);
            i += 2;
        }
        flushPercentBytes(bytes, out, label);
        return out.toString();
    }

    private static void flushPercentBytes(ByteArrayOutputStream bytes,
            StringBuilder out, String label) {
        if (bytes.size() == 0) {
            return;
        }
        try {
            out.append(StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes.toByteArray())));
        } catch (CharacterCodingException invalid) {
            throw invalidPercentEncoding(label, invalid);
        }
        bytes.reset();
    }

    private static int hexValue(char ch) {
        if (ch >= '0' && ch <= '9') {
            return ch - '0';
        }
        if (ch >= 'a' && ch <= 'f') {
            return ch - 'a' + 10;
        }
        if (ch >= 'A' && ch <= 'F') {
            return ch - 'A' + 10;
        }
        return -1;
    }

    private static IllegalStateException invalidPercentEncoding(String label, Throwable cause) {
        return new IllegalStateException(
                "Managed local MySQL URL has invalid percent-encoding in " + label, cause);
    }

    private static void requirePrivateDirectory(Path directory) throws IOException {
        if (!directory.isAbsolute() || !directory.equals(directory.toRealPath())
                || !Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)
                || !Files.getOwner(directory).getName().equals(System.getProperty("user.name"))
                || !Files.getPosixFilePermissions(directory).equals(
                        PosixFilePermissions.fromString("rwx------"))) {
            throw new IllegalStateException("Managed local data directories must be canonical owner-only directories");
        }
    }

    private static void requireLoopbackUrl(String value) {
        URI uri;
        try {
            uri = value == null ? null : URI.create(value);
        } catch (IllegalArgumentException malformed) {
            uri = null;
        }
        if (uri == null || !"http".equals(uri.getScheme())
                || uri.getHost() == null
                || !Set.of("127.0.0.1", "localhost", "[::1]").contains(uri.getHost())
                || uri.getPort() < 1 || uri.getUserInfo() != null
                || uri.getQuery() != null || uri.getFragment() != null
                || !(uri.getPath().isEmpty() || "/".equals(uri.getPath()))) {
            throw new IllegalStateException("Managed local service URLs must use loopback HTTP endpoints");
        }
    }
}
