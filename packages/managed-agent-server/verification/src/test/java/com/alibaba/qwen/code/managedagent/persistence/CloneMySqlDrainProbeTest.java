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
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class CloneMySqlDrainProbeTest {
    private static final String SERVER = "fd54fd3a-590e-499a-9ac1-74526a0fc234";
    private static final long OBSERVER = 10L;
    private static final long SENTINEL = 11L;
    private static final String QUIET = "HOLD account=ALL_LOCKED observed: sessions=false transactions=false locks=false xa=false";
    private final Connection connection = mock(Connection.class);
    private final Connection sentinelConnection = mock(Connection.class);
    private final Statement query = mock(Statement.class);
    private final Statement sentinelQuery = mock(Statement.class);
    private final PreparedStatement firstLogin = mock(PreparedStatement.class);
    private final PreparedStatement secondLogin = mock(PreparedStatement.class);
    private final ResultSet sentinelId = mock(ResultSet.class);
    private final ResultSet firstIdentity = mock(ResultSet.class);
    private final ResultSet secondIdentity = mock(ResultSet.class);
    private final ResultSet visible = mock(ResultSet.class);
    private final ResultSet grants = mock(ResultSet.class);
    private final ResultSet firstAccount = mock(ResultSet.class);
    private final ResultSet secondAccount = mock(ResultSet.class);
    private final ResultSet sessions = mock(ResultSet.class);
    private final ResultSet transactions = mock(ResultSet.class);
    private final ResultSet locks = mock(ResultSet.class);
    private final ResultSet xa = mock(ResultSet.class);

    @BeforeEach
    void stableInstance() throws SQLException {
        when(sentinelConnection.createStatement()).thenReturn(sentinelQuery);
        when(sentinelQuery.executeQuery(anyString())).thenReturn(sentinelId);
        when(sentinelId.next()).thenReturn(true, false);
        when(sentinelId.getLong(1)).thenReturn(SENTINEL);
        when(connection.createStatement()).thenReturn(query);
        when(query.executeQuery(contains("approved_digest IS NULL"))).thenReturn(firstIdentity, secondIdentity);
        identity(firstIdentity, SERVER, OBSERVER, 0L);
        identity(secondIdentity, SERVER, OBSERVER, 0L);
        when(query.executeQuery(contains("PROCESSLIST_ID=" + SENTINEL))).thenReturn(visible);
        when(visible.next()).thenReturn(true, false);
        when(visible.getLong(1)).thenReturn(1L);
        when(query.execute(anyString())).thenReturn(true);
        when(query.getResultSet()).thenReturn(grants, sessions, transactions, locks, xa);
        when(grants.next()).thenReturn(true, false);
        when(grants.getString(1)).thenReturn("GRANT SELECT, PROCESS, XA_RECOVER_ADMIN ON *.* TO `obs`@`%`");
        when(connection.prepareStatement(contains("account_locked = 'Y'"))).thenReturn(firstLogin, secondLogin);
        account(firstLogin, firstAccount, 2L, 2L);
        account(secondLogin, secondAccount, 2L, 2L);
    }

    @Test
    void emptyScansNeverAuthorize() throws SQLException {
        assertEquals(QUIET, observe());
        verify(query).execute(contains("PROCESSLIST_ID<>" + OBSERVER + " AND PROCESSLIST_ID<>" + SENTINEL
                + " AND PROCESSLIST_USER IS NOT NULL AND PROCESSLIST_USER NOT IN ('event_scheduler', 'system user')"));
        verify(connection, times(2)).prepareStatement(contains("account_locked = 'Y'"));
        verify(connection).getWarnings();
    }

    @ParameterizedTest
    @CsvSource({"sessions", "transactions", "locks", "xa"})
    void lockedLoginDoesNotMaskIndependentActivity(String field) throws SQLException {
        ResultSet active = mock(ResultSet.class);
        when(active.next()).thenReturn(true);
        when(query.getResultSet()).thenReturn(grants, field.equals("sessions") ? active : sessions,
                field.equals("transactions") ? active : transactions,
                field.equals("locks") ? active : locks, field.equals("xa") ? active : xa);
        assertEquals(QUIET.replace(field + "=false", field + "=true"), observe());
    }

    @Test
    void invisibleSentinelIsNotAnEmptyScan() throws SQLException {
        when(visible.getLong(1)).thenReturn(0L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void missingRecoveryPrivilegeIsNotAnEmptyScan() throws SQLException {
        when(grants.getString(1)).thenReturn("GRANT SELECT, PROCESS ON *.* TO `obs`@`%`");
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void accountUnlockedMidSampleInvalidatesSample() throws SQLException {
        when(secondAccount.getLong(2)).thenReturn(1L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void gateAdvancedMidSampleInvalidatesSample() throws SQLException {
        when(secondIdentity.getLong(4)).thenReturn(1L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void changedConnectionInvalidatesSample() throws SQLException {
        when(secondIdentity.getLong(3)).thenReturn(OBSERVER + 1);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void wrongServerInvalidatesSample() throws SQLException {
        when(firstIdentity.getString(1)).thenReturn("fd54fd3a-590e-499a-9ac1-74526a0fc235");
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void deniedRecoveryIsNotEmpty() throws SQLException {
        when(query.execute("XA RECOVER")).thenThrow(new SQLException());
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void warningInvalidatesSample() throws SQLException {
        when(locks.getWarnings()).thenReturn(new SQLWarning());
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void oneUnlockedHostMatters() throws SQLException {
        when(firstAccount.getLong(2)).thenReturn(1L);
        when(secondAccount.getLong(2)).thenReturn(1L);
        assertEquals(QUIET.replace("ALL_LOCKED", "NOT_ALL_LOCKED"), observe());
    }

    @Test
    void missingLoginIsNotLocked() throws SQLException {
        when(firstAccount.getLong(1)).thenReturn(0L);
        when(firstAccount.getLong(2)).thenReturn(0L);
        when(secondAccount.getLong(1)).thenReturn(0L);
        when(secondAccount.getLong(2)).thenReturn(0L);
        assertEquals(QUIET.replace("ALL_LOCKED", "MISSING"), observe());
    }

    private void identity(ResultSet rows, String server, long connection, long generation) throws SQLException {
        when(rows.next()).thenReturn(true, false);
        when(rows.getString(1)).thenReturn(server);
        when(rows.getString(2)).thenReturn("dedicated");
        when(rows.getLong(3)).thenReturn(connection);
        when(rows.getLong(4)).thenReturn(generation);
        when(rows.getLong(5)).thenReturn(1000L);
    }

    private void account(PreparedStatement login, ResultSet rows, long total, long locked) throws SQLException {
        when(login.executeQuery()).thenReturn(rows);
        when(rows.next()).thenReturn(true, false);
        when(rows.getLong(1)).thenReturn(total);
        when(rows.getLong(2)).thenReturn(locked);
    }

    private String observe() throws SQLException {
        return CloneMySqlDrainProbe.observe(connection, sentinelConnection, SERVER, "dedicated", "old");
    }
}
