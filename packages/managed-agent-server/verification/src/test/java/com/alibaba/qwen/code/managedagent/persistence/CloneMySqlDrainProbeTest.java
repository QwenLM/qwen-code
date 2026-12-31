package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLWarning;
import java.sql.Statement;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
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
    private static final String GRANTED = "GRANT SELECT, PROCESS, XA_RECOVER_ADMIN ON *.* TO `obs`@`%`";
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
    private final ResultSet firstGrants = mock(ResultSet.class);
    private final ResultSet secondGrants = mock(ResultSet.class);
    private final ResultSet firstAccount = mock(ResultSet.class);
    private final ResultSet secondAccount = mock(ResultSet.class);
    private final ResultSet firstSessions = mock(ResultSet.class);
    private final ResultSet firstTransactions = mock(ResultSet.class);
    private final ResultSet firstLocks = mock(ResultSet.class);
    private final ResultSet firstXa = mock(ResultSet.class);
    private final ResultSet secondSessions = mock(ResultSet.class);
    private final ResultSet secondTransactions = mock(ResultSet.class);
    private final ResultSet secondLocks = mock(ResultSet.class);
    private final ResultSet secondXa = mock(ResultSet.class);

    @BeforeEach
    void stableInstance() throws SQLException {
        when(sentinelConnection.createStatement()).thenReturn(sentinelQuery);
        when(sentinelQuery.executeQuery(anyString())).thenReturn(sentinelId);
        when(sentinelId.next()).thenReturn(true, false);
        when(sentinelId.getLong(1)).thenReturn(SENTINEL);
        when(connection.createStatement()).thenReturn(query);
        when(query.executeQuery(contains("approved_digest IS NULL"))).thenReturn(firstIdentity, secondIdentity);
        identity(firstIdentity, SERVER, "dedicated", OBSERVER, 0L, 1000L);
        identity(secondIdentity, SERVER, "dedicated", OBSERVER, 0L, 1000L);
        when(query.executeQuery(contains("PROCESSLIST_ID=" + SENTINEL))).thenReturn(visible);
        when(visible.next()).thenReturn(true, false);
        when(visible.getLong(1)).thenReturn(1L);
        when(query.execute(anyString())).thenReturn(true);
        when(query.getResultSet()).thenReturn(firstGrants, firstSessions, firstTransactions, firstLocks, firstXa,
                secondSessions, secondTransactions, secondLocks, secondXa, secondGrants);
        grants(firstGrants, GRANTED);
        grants(secondGrants, GRANTED);
        when(connection.prepareStatement(contains("account_locked = 'Y'"))).thenReturn(firstLogin, secondLogin);
        account(firstLogin, firstAccount, 2L, 2L);
        account(secondLogin, secondAccount, 2L, 2L);
    }

    @Test
    void missingConfigurationHoldsAndExitsWithCodeTwo() throws Exception {
        Class<?> probe = CloneMySqlDrainProbe.class;
        Path classes = Path.of(probe.getProtectionDomain().getCodeSource().getLocation().toURI());
        ProcessBuilder command = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", classes.toString(), probe.getName());
        command.environment().remove("D64_DATABASE");
        Process process = command.redirectError(ProcessBuilder.Redirect.INHERIT).start();
        assertEquals(2, process.waitFor());
        assertEquals("HOLD UNKNOWN" + System.lineSeparator(),
                new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8));
    }

    @Test
    void emptyScansNeverAuthorize() throws SQLException {
        assertEquals(QUIET, observe());
        verify(connection, times(2)).prepareStatement(contains("account_locked = 'Y'"));
        verify(query, times(2)).execute("SELECT 1 FROM information_schema.innodb_trx LIMIT 1");
        verify(query, times(2)).execute("SELECT 1 FROM performance_schema.data_locks LIMIT 1");
        verify(query, times(2)).execute("XA RECOVER");
        verify(connection).getWarnings();
    }

    @ParameterizedTest
    @CsvSource({"ordinary", "event_scheduler", "system user"})
    void clientNameCannotHideAnIdleSession(String login) throws SQLException {
        try (Connection db = DriverManager.getConnection("jdbc:h2:mem:;MODE=MySQL");
                Statement sql = db.createStatement()) {
            sql.execute("CREATE SCHEMA performance_schema");
            sql.execute("""
                    CREATE TABLE performance_schema.threads (
                        TYPE VARCHAR, NAME VARCHAR, PROCESSLIST_ID BIGINT, PROCESSLIST_USER VARCHAR)
                    """);
            sql.execute("""
                    INSERT INTO performance_schema.threads VALUES
                    ('FOREGROUND', 'thread/sql/one_connection', 10, 'obs'),
                    ('FOREGROUND', 'thread/sql/one_connection', 11, 'obs'),
                    ('FOREGROUND', 'thread/sql/event_scheduler', 5, 'event_scheduler'),
                    ('FOREGROUND', 'thread/sql/compress_gtid_table', 6, NULL)
                    """);
            assertFalse(CloneMySqlDrainProbe.hasOtherSessions(sql, OBSERVER, SENTINEL));
            try (PreparedStatement client = db.prepareStatement(
                    "INSERT INTO performance_schema.threads VALUES ('FOREGROUND', 'thread/sql/one_connection', 12, ?)")) {
                client.setString(1, login);
                client.executeUpdate();
            }
            assertTrue(CloneMySqlDrainProbe.hasOtherSessions(sql, OBSERVER, SENTINEL));
        }
    }

    @ParameterizedTest
    @CsvSource({"sessions", "transactions", "locks", "xa"})
    void lockedLoginDoesNotMaskIndependentActivity(String field) throws SQLException {
        ResultSet active = mock(ResultSet.class);
        when(active.next()).thenReturn(true);
        when(query.getResultSet()).thenReturn(firstGrants, field.equals("sessions") ? active : firstSessions,
                field.equals("transactions") ? active : firstTransactions,
                field.equals("locks") ? active : firstLocks, field.equals("xa") ? active : firstXa,
                field.equals("sessions") ? active : secondSessions,
                field.equals("transactions") ? active : secondTransactions,
                field.equals("locks") ? active : secondLocks, field.equals("xa") ? active : secondXa, secondGrants);
        assertEquals(QUIET.replace(field + "=false", field + "=true"), observe());
    }

    @Test
    void invisibleSentinelIsNotAnEmptyScan() throws SQLException {
        when(visible.getLong(1)).thenReturn(0L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void reusedSentinelConnectionIsUnknown() throws SQLException {
        when(sentinelId.getLong(1)).thenReturn(OBSERVER);
        when(query.executeQuery(contains("PROCESSLIST_ID=" + OBSERVER))).thenReturn(visible);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void missingRecoveryPrivilegeIsNotAnEmptyScan() throws SQLException {
        grants(firstGrants, "GRANT SELECT, PROCESS ON *.* TO `obs`@`%`");
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void recoveryRevokedMidSampleInvalidatesSample() throws SQLException {
        grants(secondGrants, "GRANT SELECT, PROCESS ON *.* TO `obs`@`%`");
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void allPrivilegesTextIsNotRecoveryProof() throws SQLException {
        grants(firstGrants, "GRANT ALL PRIVILEGES ON *.* TO `obs`@`%`");
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void granteeNamedLikePrivilegeIsNotRecoveryProof() throws SQLException {
        grants(firstGrants, "GRANT USAGE ON *.* TO `XA_RECOVER_ADMIN`@`%`");
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void accountUnlockedMidSampleInvalidatesSample() throws SQLException {
        when(secondAccount.getLong(2)).thenReturn(1L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void activityBetweenSamplesInvalidatesSample() throws SQLException {
        when(secondSessions.next()).thenReturn(true);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void gateAdvancedMidSampleInvalidatesSample() throws SQLException {
        identity(secondIdentity, SERVER, "dedicated", OBSERVER, 1L, 1000L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void gateModifiedMidSampleInvalidatesSample() throws SQLException {
        identity(secondIdentity, SERVER, "dedicated", OBSERVER, 0L, 1001L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void databaseChangedMidSampleInvalidatesSample() throws SQLException {
        identity(secondIdentity, SERVER, "other", OBSERVER, 0L, 1000L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void changedConnectionInvalidatesSample() throws SQLException {
        identity(secondIdentity, SERVER, "dedicated", OBSERVER + 1, 0L, 1000L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void wrongServerInvalidatesSample() throws SQLException {
        identity(firstIdentity, "fd54fd3a-590e-499a-9ac1-74526a0fc235", "dedicated", OBSERVER, 0L, 1000L);
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void deniedRecoveryIsNotEmpty() throws SQLException {
        when(query.execute("XA RECOVER")).thenThrow(new SQLException());
        assertThrows(SQLException.class, this::observe);
    }

    @Test
    void warningInvalidatesSample() throws SQLException {
        when(firstXa.getWarnings()).thenReturn(new SQLWarning());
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
        account(firstLogin, firstAccount, 0L, 0L);
        account(secondLogin, secondAccount, 0L, 0L);
        assertEquals(QUIET.replace("ALL_LOCKED", "MISSING"), observe());
    }

    private void identity(ResultSet rows, String server, String database, long connection, long generation,
            long modified) throws SQLException {
        when(rows.next()).thenReturn(true, false);
        when(rows.getString(1)).thenReturn(server);
        when(rows.getString(2)).thenReturn(database);
        when(rows.getLong(3)).thenReturn(connection);
        when(rows.getLong(4)).thenReturn(generation);
        when(rows.getLong(5)).thenReturn(modified);
    }

    private void grants(ResultSet rows, String grant) throws SQLException {
        when(rows.next()).thenReturn(true, false);
        when(rows.getString(1)).thenReturn(grant);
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
