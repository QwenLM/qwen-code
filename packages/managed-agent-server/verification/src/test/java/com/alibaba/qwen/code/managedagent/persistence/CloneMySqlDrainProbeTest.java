package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLWarning;
import java.sql.Statement;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.contains;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class CloneMySqlDrainProbeTest {
    private static final String SERVER = "fd54fd3a-590e-499a-9ac1-74526a0fc234";
    private static final String QUIET = "HOLD account=ALL_LOCKED observed: sessions=false transactions=false locks=false xa=false";
    private final Connection connection = mock(Connection.class);
    private final Statement query = mock(Statement.class);
    private final PreparedStatement login = mock(PreparedStatement.class);
    private final ResultSet identity = mock(ResultSet.class);
    private final ResultSet accounts = mock(ResultSet.class);
    private final ResultSet signals = mock(ResultSet.class);

    @BeforeEach
    void quietInstance() throws SQLException {
        when(connection.createStatement()).thenReturn(query);
        when(query.executeQuery(contains("ma_clone_gate"))).thenReturn(identity);
        when(identity.next()).thenReturn(true, false, true, false);
        when(identity.getString(1)).thenReturn(SERVER);
        when(identity.getString(2)).thenReturn("dedicated");
        when(identity.getLong(3)).thenReturn(10L);
        when(connection.prepareStatement(contains("mysql.user"))).thenReturn(login);
        when(login.executeQuery()).thenReturn(accounts);
        when(accounts.next()).thenReturn(true, false);
        when(accounts.getLong(1)).thenReturn(2L);
        when(accounts.getLong(2)).thenReturn(2L);
        when(query.execute(anyString())).thenReturn(true);
        when(query.getResultSet()).thenReturn(signals);
    }

    @Test
    void emptyScansNeverAuthorize() throws SQLException {
        assertEquals(QUIET, observe());
        verify(login).setString(1, "old");
        verify(query).execute(contains("performance_schema.threads"));
        verify(query).execute(contains("information_schema.innodb_trx"));
        verify(query).execute(contains("performance_schema.data_locks"));
        verify(query).execute("XA RECOVER");
        verify(connection).getWarnings();
    }

    @ParameterizedTest
    @CsvSource({"sessions,performance_schema.threads", "transactions,information_schema.innodb_trx",
            "locks,performance_schema.data_locks", "xa,XA RECOVER"})
    void lockedLoginDoesNotMaskIndependentActivity(String field, String source) throws SQLException {
        when(query.execute(anyString())).thenAnswer(call -> {
            String sql = call.getArgument(0);
            when(signals.next()).thenReturn(sql.contains(source));
            return true;
        });
        assertEquals(QUIET.replace(field + "=false", field + "=true"), observe());
    }

    @Test
    void oneUnlockedHostMatters() throws SQLException {
        when(accounts.getLong(2)).thenReturn(1L);
        assertEquals(QUIET.replace("ALL_LOCKED", "NOT_ALL_LOCKED"), observe());
    }

    @Test
    void missingLoginIsNotLocked() throws SQLException {
        when(accounts.getLong(1)).thenReturn(0L);
        when(accounts.getLong(2)).thenReturn(0L);
        assertEquals(QUIET.replace("ALL_LOCKED", "MISSING"), observe());
    }

    @Test
    void deniedRecoveryIsNotEmpty() throws SQLException {
        when(query.execute("XA RECOVER")).thenThrow(new SQLException());
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void warningInvalidatesSample() throws SQLException {
        when(signals.getWarnings()).thenReturn(new SQLWarning());
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void missingVisibilitySentinelInvalidatesSample() throws SQLException {
        when(identity.next()).thenReturn(false);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void changedConnectionInvalidatesSample() throws SQLException {
        when(identity.getLong(3)).thenReturn(10L, 11L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void wrongServerInvalidatesSample() throws SQLException {
        when(identity.getString(1)).thenReturn("fd54fd3a-590e-499a-9ac1-74526a0fc235");
        assertThrows(SQLException.class, this::observe);
    }

    private String observe() throws SQLException {
        return CloneMySqlDrainProbe.observe(connection, SERVER, "dedicated", "old");
    }
}
