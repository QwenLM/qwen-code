package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.engine.SessionLocal;
import org.h2.jdbc.JdbcConnection;
import org.h2.jdbcx.JdbcDataSource;
import org.h2.mvstore.MVStore;
import org.h2.mvstore.MVStoreTool;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.HashMap;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

@EnabledIfSystemProperty(named = "qwen.h2.reuse", matches = "true")
class ManagedLocalStorageReuseTest {
    private static final int STREAMS = 8;
    private static final int BATCH = 128;
    private static final String PAYLOAD = "{\"text\":\"" + "x".repeat(1013) + "\"}";
    private int events;

    @Test
    void measureReuse(@TempDir Path root) throws Exception {
        Path file = Files.createDirectory(root.resolve("database")).resolve("managed.mv.db");
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(ManagedLocalConfiguration.jdbcUrl(root));
        long start;
        try (Connection connection = source.getConnection()) {
            ManagedSchema.initialize(source);
            try (var statement = connection.createStatement()) {
                for (int i = 0; i < STREAMS; i++) {
                    statement.executeUpdate("INSERT INTO ma_event_stream"
                            + " (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                            + " VALUES ('local', 's" + i + "', 'SESSION', '', 0)");
                }
            }
            MVStore store = store(connection);
            System.out.printf("H5 H2=%s retentionMs=%d reuse=%s versions=%d%n",
                    connection.getMetaData().getDatabaseProductVersion(), store.getRetentionTime(),
                    store.isSpaceReused(), store.getVersionsToKeep());
            assertTrue(store.getRetentionTime() > 0 && store.getRetentionTime() <= 60000);
            sample("seed", file, store);
            write(connection, file, "burst1");
            write(connection, file, "burst2");
            idle(file, store);
            write(connection, file, "aged1");
            idle(file, store);
            write(connection, file, "aged2");
            var pin = store.registerVersionUsage();
            try {
                write(connection, file, "pin1");
                idle(file, store);
                write(connection, file, "pin2");
            } finally {
                store.deregisterVersionUsage(pin);
            }
            idle(file, store);
            write(connection, file, "released");
            verify(connection);
            start = System.nanoTime();
        }
        elapsed("close", file, start);
        start = System.nanoTime();
        try (Connection connection = source.getConnection()) {
            elapsed("open", file, start);
            verify(connection);
            sample("reopened", file, store(connection));
            write(connection, file, "resumed");
            verify(connection);
            start = System.nanoTime();
        }
        elapsed("close2", file, start);
        Path copy = Files.createDirectory(root.resolve("copy"));
        Path target = Files.createDirectory(copy.resolve("database")).resolve("managed.mv.db");
        Files.copy(file, target);
        start = System.nanoTime();
        MVStoreTool.compact(target.toString(), false);
        elapsed("offline", target, start);
        source.setURL(ManagedLocalConfiguration.jdbcUrl(copy));
        try (Connection connection = source.getConnection()) {
            verify(connection);
            sample("checked", target, store(connection));
        }
    }

    private static MVStore store(Connection connection) throws SQLException {
        var session = (SessionLocal) connection.unwrap(JdbcConnection.class).getSession();
        return session.getDatabase().getStore().getMvStore();
    }

    private void write(Connection connection, Path file, String phase) throws Exception {
        connection.setAutoCommit(false);
        long start = System.nanoTime();
        try (var append = connection.prepareStatement("""
                INSERT INTO ma_public_event (tenant_id, session_id, sequence_id, event_id,
                    event_type, data_json, is_terminal, gmt_create)
                VALUES ('local', ?, ?, ?, 'delta', ?, 0, ?)
                """);
                var advance = connection.prepareStatement("""
                        UPDATE ma_event_stream SET last_sequence = ?, gmt_modified = ?
                        WHERE tenant_id = 'local' AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''
                        """)) {
            for (int i = 0; i < BATCH; i++) {
                String session = "s" + events % STREAMS;
                int sequence = events / STREAMS + 1;
                append.setString(1, session);
                append.setInt(2, sequence);
                append.setString(3, "e" + events);
                append.setString(4, PAYLOAD);
                append.setInt(5, events);
                assertEquals(1, append.executeUpdate());
                advance.setInt(1, sequence);
                advance.setInt(2, events);
                advance.setString(3, session);
                assertEquals(1, advance.executeUpdate());
                connection.commit();
                events++;
            }
        }
        elapsed(phase, file, start);
        sample(phase, file, store(connection));
    }

    private void idle(Path file, MVStore store) throws Exception {
        Thread.sleep(store.getRetentionTime() + 2000L);
        sample("idle", file, store);
    }

    private void sample(String phase, Path file, MVStore store) throws Exception {
        var info = new HashMap<String, String>();
        store.populateInfo(info::put);
        store.getFileStore().populateInfo(info::put);
        System.out.printf("H5 %s events=%d bytes=%d live=%s pages=%s chunks=%s oldest=%s version=%d written=%s%n",
                phase, events, Files.size(file), info.get("info.PAGE_COUNT_LIVE"), info.get("info.PAGE_COUNT"),
                info.get("info.CHUNK_COUNT"), info.get("info.OLDEST_VERS_TO_KEEP"), store.getCurrentVersion(),
                info.get("info.FILE_WRITE_BYTES"));
        assertTrue(Files.size(file) < 192L * 1024 * 1024);
    }

    private static void elapsed(String phase, Path file, long start) throws Exception {
        long millis = (System.nanoTime() - start) / 1_000_000;
        System.out.printf("H5 %s ms=%d bytes=%d%n", phase, millis, Files.size(file));
    }

    private void verify(Connection connection) throws SQLException {
        ManagedSchema.validate(connection);
        try (var statement = connection.createStatement();
                var rows = statement.executeQuery("""
                        SELECT session_id, sequence_id, event_id, data_json, gmt_create
                        FROM ma_public_event ORDER BY gmt_create
                        """)) {
            int n = 0;
            while (rows.next()) {
                assertEquals("s" + n % STREAMS, rows.getString(1));
                assertEquals(n / STREAMS + 1, rows.getInt(2));
                assertEquals("e" + n, rows.getString(3));
                assertEquals(PAYLOAD, rows.getString(4));
                assertEquals(n++, rows.getInt(5));
            }
            assertEquals(events, n);
        }
        try (var statement = connection.createStatement();
                var rows = statement.executeQuery("SELECT session_id, last_sequence FROM ma_event_stream ORDER BY session_id")) {
            int n = 0;
            while (rows.next()) {
                assertEquals("s" + n++, rows.getString(1));
                assertEquals(events / STREAMS, rows.getInt(2));
            }
            assertEquals(STREAMS, n);
        }
    }
}
