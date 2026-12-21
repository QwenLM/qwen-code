package com.alibaba.qwen.code.managedagent.persistence;

import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import javax.sql.DataSource;

import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.Types;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedSchemaJdbcTemplateTest {
    @Test
    void mysqlCachesProductCheckSkipsParameterMetadataAndValidatesUnicode() throws Exception {
        Connection connection = mock(Connection.class);
        DatabaseMetaData meta = mock(DatabaseMetaData.class);
        PreparedStatement statement = mock(PreparedStatement.class);
        when(connection.getMetaData()).thenReturn(meta);
        when(meta.getDatabaseProductName()).thenReturn("MySQL");
        when(connection.prepareStatement(anyString())).thenReturn(statement);
        when(statement.getConnection()).thenReturn(connection);
        when(statement.executeUpdate()).thenReturn(1);

        var jdbc = new ManagedSchemaJdbcTemplate(new SingleConnectionDataSource(connection, true));
        jdbc.update("INSERT INTO t VALUES (?, ?)", "hello-中文", "\uD83D\uDE00");
        jdbc.update("INSERT INTO t VALUES (?)", "second-query");

        verify(connection, times(1)).getMetaData();
        verify(statement, never()).getParameterMetaData();
        verify(statement).setString(1, "hello-中文");
        verify(statement).setString(2, "\uD83D\uDE00");
        verify(statement).setString(1, "second-query");

        for (String malformed : new String[] {
                "\uD800",
                "\uDC00",
                "prefix\uD800",
                "prefix\uD800x",
                "\uDC00\uD800",
        }) {
            assertThatThrownBy(() -> jdbc.update("INSERT INTO t VALUES (?)", malformed))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessage("Identity is not valid Unicode")
                    .hasCauseInstanceOf(CharacterCodingException.class);
        }
    }

    @Test
    void h2CachesProductCheckBindsBinaryColumnsAsUtf8AndPreservesTextColumns() throws Exception {
        JdbcDataSource raw = new JdbcDataSource();
        raw.setURL("jdbc:h2:mem:schema_jdbc_" + UUID.randomUUID().toString().replace("-", "")
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        raw.setUser("sa");
        raw.setPassword("");

        try (Connection real = raw.getConnection()) {
            Connection spied = spy(real);
            DataSource source = new SingleConnectionDataSource(spied, true);
            var jdbc = new ManagedSchemaJdbcTemplate(source);
            jdbc.execute("CREATE TABLE probe (id VARBINARY(64), body VARCHAR(128))");

            jdbc.update("INSERT INTO probe (id, body) VALUES (?, ?)", "k-中文", "val-\uD83D\uDE00");
            jdbc.update("INSERT INTO probe (id, body) VALUES (?, ?)", "k-2", "val-2");

            verify(spied, times(1)).getMetaData();

            byte[] storedId = jdbc.queryForObject(
                    "SELECT id FROM probe WHERE body = ?", byte[].class, "val-\uD83D\uDE00");
            assertThat(storedId).isEqualTo("k-中文".getBytes(StandardCharsets.UTF_8));
            assertThat(jdbc.queryForObject(
                    "SELECT body FROM probe WHERE id = ?", String.class, "k-中文"))
                    .isEqualTo("val-\uD83D\uDE00");

            assertThatThrownBy(() -> jdbc.update(
                    "INSERT INTO probe (id, body) VALUES (?, ?)", "ok", "bad\uD800"))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessage("Identity is not valid Unicode")
                    .hasCauseInstanceOf(CharacterCodingException.class);
        }
    }

    @Test
    void setDataSourceResetsCachedDatabaseDialect() throws Exception {
        Connection mysqlConn = mock(Connection.class);
        DatabaseMetaData mysqlMeta = mock(DatabaseMetaData.class);
        PreparedStatement mysqlStmt = mock(PreparedStatement.class);
        when(mysqlConn.getMetaData()).thenReturn(mysqlMeta);
        when(mysqlMeta.getDatabaseProductName()).thenReturn("MySQL");
        when(mysqlConn.prepareStatement(anyString())).thenReturn(mysqlStmt);
        when(mysqlStmt.getConnection()).thenReturn(mysqlConn);
        when(mysqlStmt.executeUpdate()).thenReturn(1);

        var jdbc = new ManagedSchemaJdbcTemplate(new SingleConnectionDataSource(mysqlConn, true));
        jdbc.update("INSERT INTO t VALUES (?)", "a");
        verify(mysqlStmt, never()).getParameterMetaData();

        Connection h2Conn = mock(Connection.class);
        DatabaseMetaData h2Meta = mock(DatabaseMetaData.class);
        PreparedStatement h2Stmt = mock(PreparedStatement.class);
        var params = mock(java.sql.ParameterMetaData.class);
        when(h2Conn.getMetaData()).thenReturn(h2Meta);
        when(h2Meta.getDatabaseProductName()).thenReturn("H2");
        when(h2Conn.prepareStatement(anyString())).thenReturn(h2Stmt);
        when(h2Stmt.getConnection()).thenReturn(h2Conn);
        when(h2Stmt.getParameterMetaData()).thenReturn(params);
        when(params.getParameterType(1)).thenReturn(Types.VARBINARY);
        when(h2Stmt.executeUpdate()).thenReturn(1);

        jdbc.setDataSource(new SingleConnectionDataSource(h2Conn, true));
        jdbc.update("INSERT INTO t VALUES (?)", "b");
        verify(h2Stmt).setBytes(1, "b".getBytes(StandardCharsets.UTF_8));
    }
}
