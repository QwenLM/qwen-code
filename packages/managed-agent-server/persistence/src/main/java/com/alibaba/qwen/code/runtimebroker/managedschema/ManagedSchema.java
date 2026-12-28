package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.io.Resource;
import org.springframework.core.io.support.PathMatchingResourcePatternResolver;

import javax.sql.DataSource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Explicit initializer and migration-chain validator for the Managed database. */
public final class ManagedSchema {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedSchema.class);
    public static final String FLYWAY_LOCATION = "classpath:db/managed-schema";
    public static final String RESOURCE = "/db/managed-schema/V1__managed_schema.sql";
    // Do not edit V1 in place; add incremental V2+ migrations so shipped H2/MySQL catalogs upgrade cleanly.
    public static final String FROZEN_V1_SHA256 =
            "6042773fcd44c7d73bb144e8e868061b21494531e12120805021cb15e35a7c66";

    private static final String MIGRATION_PATTERN = "classpath*:db/managed-schema/**";
    private static final Pattern MIGRATION_NAME =
            Pattern.compile("^V(\\d+(?:[._]\\d+)*)__.+\\.[sS][qQ][lL]$");
    private static final Comparator<MigrationScript> VERSION_ORDER =
            (left, right) -> compareVersionStrings(left.version(), right.version());
    private static volatile List<MigrationScript> cachedMigrations;

    private ManagedSchema() {}

    public record MigrationScript(String version, String fileName, String sql) {
        public MigrationScript {
            Objects.requireNonNull(version, "version");
            Objects.requireNonNull(fileName, "fileName");
            Objects.requireNonNull(sql, "sql");
            if (version.isBlank()) {
                throw new IllegalArgumentException("Migration version must not be blank");
            }
        }

        public String normalizedVersion() {
            return normalizeVersion(version);
        }

        public int majorVersion() {
            String normalized = normalizedVersion();
            int dot = normalized.indexOf('.');
            return Integer.parseInt(dot < 0 ? normalized : normalized.substring(0, dot));
        }
    }

    public static void requireApplicationCatalog(Connection connection) throws SQLException {
        ManagedSchemaCatalog.requireApplicationCatalog(connection);
    }

    public static void initialize(DataSource source) {
        List<MigrationScript> scripts = migrations();
        initialize(source, scripts, canonicalTargetTables(scripts));
    }

    public static void initialize(
            DataSource source, List<MigrationScript> scripts, Set<String> expectedTables) {
        Objects.requireNonNull(source, "source");
        List<MigrationScript> ordered = requireNonEmptyOrdered(scripts);
        Objects.requireNonNull(expectedTables, "expectedTables");
        try (Connection connection = source.getConnection()) {
            var parsed = parseScripts(ordered);
            var catalog = ManagedSchemaCatalog.catalogTables(connection);
            if (!catalog.tables().isEmpty()) {
                validateCatalog(connection, ordered, parsed, expectedTables, catalog);
                return;
            }
            if (catalog.hasHistory()) {
                throw new SQLException("A history-only catalog is not a fresh Managed database");
            }
            for (MigrationScript script : ordered) {
                execute(connection, script.sql());
            }
            ManagedSchemaCatalog.validate(connection, parsed, expectedTables, false);
        } catch (SQLException exception) {
            throw new IllegalStateException(
                    "Fresh Managed schema initialization failed", exception);
        }
    }

    public static void validate(DataSource source) {
        List<MigrationScript> scripts = migrations();
        validate(source, scripts, canonicalTargetTables(scripts));
    }

    public static void validate(
            DataSource source, List<MigrationScript> scripts, Set<String> expectedTables) {
        Objects.requireNonNull(source, "source");
        try (Connection connection = source.getConnection()) {
            validate(connection, scripts, expectedTables);
        } catch (SQLException exception) {
            throw new IllegalStateException("Managed schema validation failed", exception);
        }
    }

    public static void validate(Connection connection) throws SQLException {
        List<MigrationScript> scripts = migrations();
        validate(connection, scripts, canonicalTargetTables(scripts));
    }

    public static void validate(
            Connection connection, List<MigrationScript> scripts, Set<String> expectedTables)
            throws SQLException {
        Objects.requireNonNull(connection, "connection");
        List<MigrationScript> ordered = requireNonEmptyOrdered(scripts);
        Objects.requireNonNull(expectedTables, "expectedTables");
        validateCatalog(
                connection,
                ordered,
                parseScripts(ordered),
                expectedTables,
                ManagedSchemaCatalog.catalogTables(connection));
    }

    /**
     * Whether history records migrations newer than {@code latestVersion} and every one of them
     * succeeded and is marked compatible ({@code V<n>__compat_<description>.sql}).
     */
    public static boolean newerMigrationsCompatible(Connection connection, String latestVersion)
            throws SQLException {
        return ManagedSchemaCatalog.newerMigrationsCompatible(
                Objects.requireNonNull(connection, "connection"),
                Objects.requireNonNull(latestVersion, "latestVersion"));
    }

    /** Returns whether newer compatible migrations were admitted. */
    public static boolean validatePreMigrationCatalog(
            Connection connection,
            Set<String> allowedTables,
            Set<String> knownVersions,
            String latestVersion)
            throws SQLException {
        return ManagedSchemaCatalog.validatePreMigrationCatalog(
                Objects.requireNonNull(connection, "connection"),
                Objects.requireNonNull(allowedTables, "allowedTables"),
                Objects.requireNonNull(knownVersions, "knownVersions"),
                Objects.requireNonNull(latestVersion, "latestVersion"));
    }

    public static Set<String> canonicalTargetTables(List<MigrationScript> scripts) {
        List<MigrationScript> ordered = requireNonEmptyOrdered(scripts);
        Set<String> baselineTables = targetTables(List.of(ordered.getFirst()));
        if (!baselineTables.equals(ManagedSchemaContract.TABLES_V1)) {
            throw new IllegalStateException(
                    "V1 baseline table declarations differ from ManagedSchemaContract.TABLES_V1");
        }
        return ordered.size() == 1 ? ManagedSchemaContract.TABLES_V1 : targetTables(ordered);
    }

    public static Set<String> targetTables(List<MigrationScript> scripts) {
        try {
            return Set.copyOf(parseScripts(requireNonEmptyOrdered(scripts)).tables().keySet());
        } catch (SQLException exception) {
            throw new IllegalStateException("Managed schema DDL parsing failed", exception);
        }
    }

    public static List<MigrationScript> migrations() {
        List<MigrationScript> loaded = cachedMigrations;
        if (loaded != null) {
            return loaded;
        }
        List<MigrationScript> discovered = discoverMigrations(ManagedSchema.class.getClassLoader());
        cachedMigrations = discovered;
        return discovered;
    }

    public static String latestVersion() {
        return latestVersion(migrations());
    }

    public static String latestVersion(List<MigrationScript> scripts) {
        List<MigrationScript> ordered = requireNonEmptyOrdered(scripts);
        return ordered.getLast().normalizedVersion();
    }

    public static String ddl() {
        return read(RESOURCE);
    }

    public static String baselineDigest() {
        return DigestUtils.sha256Hex(ddl());
    }

    public static void requireFrozenBaseline(List<MigrationScript> scripts) {
        List<MigrationScript> ordered = requireNonEmptyOrdered(scripts);
        MigrationScript baseline = ordered.getFirst();
        if (!"1".equals(baseline.normalizedVersion())) {
            throw new IllegalStateException(
                    "Managed schema migration chain must begin with V1__managed_schema.sql");
        }
        String actual = DigestUtils.sha256Hex(baseline.sql());
        if (!FROZEN_V1_SHA256.equals(actual)) {
            throw new IllegalStateException(
                    "Frozen V1 Managed schema baseline digest mismatch: expected "
                            + FROZEN_V1_SHA256
                            + ", got "
                            + actual
                            + ". Do not edit V1__managed_schema.sql in place; add an incremental"
                            + " V<next>__*.sql migration instead (an intentional reset requires"
                            + " the breaking-managed-schema-reset PR label and re-pinning"
                            + " FROZEN_V1_SHA256).");
        }
    }

    public record MigrationHistory(String latestAppliedVersion, String incompatibleFutureVersion) {}

    public static MigrationHistory migrationHistory(Connection connection, String latestVersion)
            throws SQLException {
        if (!ManagedSchemaCatalog.hasHistory(connection)) {
            return new MigrationHistory(null, null);
        }
        var report = ManagedSchemaCatalog.readHistory(connection, latestVersion);
        String applied = report.applied().stream()
                .max(ManagedSchema::compareVersionStrings)
                .map(ManagedSchema::normalizeVersion)
                .orElse(null);
        return new MigrationHistory(applied, report.incompatibleFutureVersion());
    }

    public static int schemaVersion(DataSource source) {
        List<MigrationScript> scripts = migrations();
        return schemaVersion(source, scripts, canonicalTargetTables(scripts));
    }

    public static int schemaVersion(
            DataSource source, List<MigrationScript> scripts, Set<String> expectedTables) {
        List<MigrationScript> ordered = requireNonEmptyOrdered(scripts);
        validate(source, ordered, expectedTables);
        try (Connection connection = source.getConnection()) {
            String normalized = migrationHistory(connection, ordered.getLast().normalizedVersion())
                    .latestAppliedVersion();
            if (normalized != null) {
                int dot = normalized.indexOf('.');
                return Integer.parseInt(dot < 0 ? normalized : normalized.substring(0, dot));
            }
        } catch (SQLException exception) {
            throw new IllegalStateException("Managed schema version lookup failed", exception);
        }
        return ordered.getLast().majorVersion();
    }

    public static String normalizeVersion(String rawVersion) {
        Objects.requireNonNull(rawVersion, "rawVersion");
        String[] parts = rawVersion.trim().split("[._]");
        List<String> normalized = new ArrayList<>(parts.length);
        for (String part : parts) {
            if (part.isEmpty() || !part.chars().allMatch(Character::isDigit)) {
                throw new IllegalArgumentException("Invalid migration version: " + rawVersion);
            }
            String trimmed = part.replaceFirst("^0+(?=\\d)", "");
            normalized.add(trimmed);
        }
        while (normalized.size() > 1 && "0".equals(normalized.getLast())) {
            normalized.removeLast();
        }
        return String.join(".", normalized);
    }

    public static int compareVersionStrings(String left, String right) {
        String[] leftParts = normalizeVersion(left).split("\\.");
        String[] rightParts = normalizeVersion(right).split("\\.");
        int len = Math.max(leftParts.length, rightParts.length);
        for (int i = 0; i < len; i++) {
            long l = i < leftParts.length ? Long.parseLong(leftParts[i]) : 0L;
            long r = i < rightParts.length ? Long.parseLong(rightParts[i]) : 0L;
            if (l != r) {
                return Long.compare(l, r);
            }
        }
        return 0;
    }

    private static void validateCatalog(
            Connection connection,
            List<MigrationScript> ordered,
            ManagedSchemaDdlParser.ParsedDdl parsed,
            Set<String> expectedTables,
            ManagedSchemaCatalog.CatalogTables catalog)
            throws SQLException {
        String latest = latestVersion(ordered);
        var future = catalog.hasHistory()
                ? ManagedSchemaCatalog.inspectFutureHistory(connection, latest)
                : ManagedSchemaCatalog.FutureHistory.NONE;
        if (future.incompatible()) {
            throw new SQLException(future.message());
        }
        ManagedSchemaCatalog.validate(
                connection, parsed, expectedTables, future.compatible(), catalog.tables());
        if (future.compatible()) {
            LOG.warn("Managed schema has compatible migrations newer than {}; validated only the"
                    + " schema this distribution ships", latest);
        }
    }

    private static ManagedSchemaDdlParser.ParsedDdl parseScripts(List<MigrationScript> scripts)
            throws SQLException {
        return ManagedSchemaDdlParser.parse(scripts.stream().map(MigrationScript::sql).toList());
    }

    private static List<MigrationScript> requireNonEmptyOrdered(List<MigrationScript> scripts) {
        Objects.requireNonNull(scripts, "scripts");
        if (scripts.isEmpty()) {
            throw new IllegalArgumentException("Managed schema migration list must not be empty");
        }
        List<MigrationScript> sorted = new ArrayList<>(scripts);
        sorted.sort(VERSION_ORDER);
        Map<String, MigrationScript> unique = new LinkedHashMap<>();
        for (MigrationScript script : sorted) {
            String key = script.normalizedVersion();
            MigrationScript previous = unique.putIfAbsent(key, script);
            if (previous != null) {
                throw new IllegalStateException(
                        "Duplicate Managed schema migration version "
                                + key
                                + ": "
                                + previous.fileName()
                                + " and "
                                + script.fileName());
            }
        }
        return List.copyOf(unique.values());
    }

    static List<MigrationScript> discoverMigrations(ClassLoader classLoader) {
        PathMatchingResourcePatternResolver resolver =
                new PathMatchingResourcePatternResolver(
                        Objects.requireNonNull(classLoader, "classLoader"));
        Map<String, MigrationScript> byVersion = new LinkedHashMap<>();
        Map<String, String> relativePathByVersion = new LinkedHashMap<>();
        try {
            Resource[] resources = resolver.getResources(MIGRATION_PATTERN);
            for (Resource resource : resources) {
                if (!resource.isReadable()) {
                    continue;
                }
                if (resource.isFile() && resource.getFile().isDirectory()) {
                    continue;
                }
                String fileName = resource.getFilename();
                if (fileName == null) {
                    continue;
                }
                Matcher matcher = MIGRATION_NAME.matcher(fileName);
                if (!matcher.matches()) {
                    continue;
                }
                String version = normalizeVersion(matcher.group(1));
                String sql;
                try (var stream = resource.getInputStream()) {
                    sql = new String(stream.readAllBytes(), StandardCharsets.UTF_8);
                }
                String relativePath = relativeMigrationPath(resource, fileName);
                MigrationScript candidate = new MigrationScript(version, fileName, sql);
                MigrationScript existing = byVersion.putIfAbsent(version, candidate);
                if (existing != null) {
                    String existingPath = relativePathByVersion.get(version);
                    if (Objects.equals(existingPath, relativePath)
                            && existing.sql().equals(candidate.sql())) {
                        continue;
                    }
                    throw new IllegalStateException(
                            "Duplicate Managed schema migration version "
                                    + version
                                    + ": "
                                    + existingPath
                                    + " and "
                                    + relativePath);
                }
                relativePathByVersion.put(version, relativePath);
            }
        } catch (IOException exception) {
            throw new IllegalStateException(
                    "Failed to discover Managed schema migrations", exception);
        }
        if (byVersion.isEmpty()) {
            String baseline = read(RESOURCE);
            List<MigrationScript> fallback =
                    List.of(new MigrationScript("1", "V1__managed_schema.sql", baseline));
            requireFrozenBaseline(fallback);
            return fallback;
        }
        List<MigrationScript> ordered = new ArrayList<>(byVersion.values());
        ordered.sort(VERSION_ORDER);
        if (!"1".equals(ordered.getFirst().normalizedVersion())
                || !"v1__managed_schema.sql"
                        .equals(ordered.getFirst().fileName().toLowerCase(Locale.ROOT))) {
            throw new IllegalStateException(
                    "Managed schema migration chain must begin with V1__managed_schema.sql");
        }
        requireFrozenBaseline(ordered);
        return List.copyOf(ordered);
    }

    private static String relativeMigrationPath(Resource resource, String fileName) {
        try {
            String url = resource.getURL().toString().replace('\\', '/');
            String marker = "/db/managed-schema/";
            int idx = url.lastIndexOf(marker);
            if (idx >= 0) {
                return url.substring(idx + marker.length());
            }
        } catch (IOException ignored) {
            // Fall back to fileName when a non-URL resource is supplied.
        }
        return fileName;
    }

    private static void execute(Connection connection, String ddl) throws SQLException {
        try (var statement = connection.createStatement()) {
            for (String command : ManagedSchemaDdlParser.splitStatements(ddl)) {
                if (!command.isBlank()) {
                    statement.execute(command);
                }
            }
        }
    }

    private static String read(String resource) {
        try (var stream = ManagedSchema.class.getResourceAsStream(resource)) {
            if (stream == null) {
                throw new IllegalStateException("Canonical Managed schema resource is missing");
            }
            return new String(stream.readAllBytes(), StandardCharsets.UTF_8);
        } catch (IOException exception) {
            throw new IllegalStateException(
                    "Canonical Managed schema resource cannot be read", exception);
        }
    }
}
