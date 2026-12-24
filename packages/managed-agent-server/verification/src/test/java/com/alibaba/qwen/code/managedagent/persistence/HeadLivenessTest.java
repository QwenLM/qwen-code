package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Candidate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** Boot-bounded liveness of Session heads; {@link HeadLivenessMySqlIT} runs the same cases on MySQL. */
public class HeadLivenessTest {
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final String WORKSPACE = "workspace";
    private static final Pattern RAW_COMPARISON = Pattern.compile(
            "(writer_lease_until|activation_expires_at)\\s*(<=|>=|<>|!=|<|>)"
                    + "|(<=|>=|<>|!=|<|>)\\s*\\(?\\s*(\\w+\\.)?(writer_lease_until|activation_expires_at)\\b");
    protected JdbcTemplate jdbc;
    private TransactionTemplate tx;
    private JdbcHarnessPlacementStore placements;
    private JdbcManagedSessionStore store;
    private WriterCredentialPolicy credentials;

    protected DataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:head-liveness-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        var source = source();
        jdbc = new JdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        placements = new JdbcHarnessPlacementStore(jdbc);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        credentials = new WriterCredentialPolicy(properties);
        store = VerificationFixtures.managedSessionStore(jdbc, credentials);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, SESSION);
    }

    // lease and boot: past, future or null; epoch: the head's writer_boot_epoch; row: the boot row's epoch,
    // or 0 for none.
    @ParameterizedTest
    @CsvSource(nullValues = "null", value = {
        "future, null, null, 0, true", "past, null, null, 0, false", "null, null, null, 0, false",
        "future, 1, future, 1, true", "future, 1, past, 1, false", "future, 1, null, 0, false",
        "future, 1, future, 2, false", "past, 1, future, 1, false", "null, 1, future, 1, false",
        "null, 1, past, 1, false"})
    void sqlAndJavaFormsAgree(String lease, Long epoch, String boot, long row, boolean live) {
        acquire();
        long now = JdbcHarnessPlacementStore.now(jdbc);
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?, activation_expires_at = ?, writer_boot_epoch = ?"
                + " WHERE tenant_id = ? AND harness_session_id = ?",
                at(lease, now), at(lease, now), epoch, TENANT, SESSION);
        if (row > 0) {
            bootRow(at(boot, now), row);
        }
        var sql = jdbc.queryForMap("SELECT h.writer_lease_until, h.writer_boot_epoch, "
                + HeadLiveness.bootLeaseColumn("h") + ", " + ManagedSchemaTime.SQL_NOW + " AS database_now,"
                + " CASE WHEN " + HeadLiveness.writerLive("h") + " THEN 1 ELSE 0 END AS writer_live,"
                + " CASE WHEN " + HeadLiveness.writerLapsed("h") + " THEN 1 ELSE 0 END AS writer_lapsed,"
                + " CASE WHEN " + HeadLiveness.activationLapsed("h") + " THEN 1 ELSE 0 END AS activation_lapsed"
                + " FROM ma_session_head h WHERE h.tenant_id = ? AND h.harness_session_id = ?", TENANT, SESSION);
        long databaseNow = ((Number) sql.get("database_now")).longValue();

        assertThat(HeadLiveness.writerLive(sql, databaseNow)).isEqualTo(live);
        assertThat(((Number) sql.get("writer_live")).intValue() == 1).isEqualTo(live);
        if (lease != null) {
            assertThat(((Number) sql.get("writer_lapsed")).intValue() == 1).isEqualTo(!live);
            assertThat(((Number) sql.get("activation_lapsed")).intValue() == 1).isEqualTo(!live);
        }
    }

    @Test
    void aLapsedBootAdmitsAClaimWhileTheStoredLeasesLast() {
        Placement owner = acquire();
        long now = JdbcHarnessPlacementStore.now(jdbc);
        bootRow(now + 60_000, 1);
        jdbc.update("UPDATE ma_session_head SET writer_boot_epoch = 1, writer_lease_until = ?, activation_epoch = 1,"
                + " activation_phase = 'active', activation_head_revision = journal_revision, activation_expires_at = ?"
                + " WHERE tenant_id = ? AND harness_session_id = ?", now + 300_000, now + 300_000, TENANT, SESSION);
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThatThrownBy(() -> tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");

        jdbc.update("UPDATE ma_harness_boot SET lease_until = 1 WHERE boot_id = 'boot-a'");
        // Another boot live at the same epoch must not keep boot-a's head live.
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create,"
                + " gmt_modified) VALUES ('boot-b', 'pod-b', ?, 1, 1, 1)", now + 60_000);
        assertThat(placements.findClaimCandidates(10)).containsExactly(new Candidate(owner, true));
        assertThat(tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b"))
                .placement().epoch()).isEqualTo(owner.epoch() + 1);
    }

    @Test
    void aBootLapseStaysDurableUntilTheWriterReacquires() {
        Placement owner = place();
        long now = JdbcHarnessPlacementStore.now(jdbc);
        bootRow(now + 60_000, 1);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        assertThat(grant.bootLease()).isTrue();
        assertThat(headEpoch()).isEqualTo(1);
        var renew = new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration(),
                60_000L);
        assertThat(tx.execute(status -> store.renewWriter(TENANT, SESSION, token(owner), renew)).bootLease()).isTrue();
        assertThat(store.hasLiveWriter(TENANT, SESSION)).isTrue();

        // A poll after the lapse moves the boot to a new epoch; the head keeps the old one.
        jdbc.update("UPDATE ma_harness_boot SET lease_epoch = 2 WHERE boot_id = 'boot-a'");
        assertThat(store.hasLiveWriter(TENANT, SESSION)).isFalse();
        assertThatThrownBy(() -> tx.execute(status -> store.renewWriter(TENANT, SESSION, token(owner), renew)))
                .isInstanceOf(ManagedAgentException.class).extracting("code")
                .isEqualTo(ManagedSessionStoreModels.ERROR_WRITER_BOOT_LAPSED);

        var reacquired = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        assertThat(reacquired.writerGeneration()).isEqualTo(grant.writerGeneration() + 1);
        assertThat(reacquired.bootLease()).isTrue();
        assertThat(headEpoch()).isEqualTo(2);
        assertThat(store.hasLiveWriter(TENANT, SESSION)).isTrue();
    }

    @Test
    void aWriterWhoseBootLeaseLapsedIsRefusedWithItsOwnCodeUntilItsBootPollsAgain() {
        Placement owner = place();
        long now = JdbcHarnessPlacementStore.now(jdbc);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        assertThat(grant.bootLease()).isFalse();
        assertThat(headEpoch()).isNull();

        // A live writer that re-acquires after its boot negotiated boot leases records the boot's epoch.
        bootRow(now + 60_000, 3);
        var bounded = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        assertThat(bounded.writerGeneration()).isEqualTo(grant.writerGeneration());
        assertThat(bounded.bootLease()).isTrue();
        assertThat(headEpoch()).isEqualTo(3);

        jdbc.update("UPDATE ma_harness_boot SET lease_until = 1 WHERE boot_id = 'boot-a'");
        var renew = new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration(),
                60_000L);
        assertThatThrownBy(() -> tx.execute(status -> store.renewWriter(TENANT, SESSION, token(owner), renew)))
                .isInstanceOf(ManagedAgentException.class).extracting("code")
                .isEqualTo(ManagedSessionStoreModels.ERROR_WRITER_BOOT_LAPSED);
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code")
                .isEqualTo(ManagedSessionStoreModels.ERROR_WRITER_BOOT_LAPSED);
        var stale = new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration() + 1,
                60_000L);
        assertThatThrownBy(() -> tx.execute(status -> store.renewWriter(TENANT, SESSION, token(owner), stale)))
                .isInstanceOf(ManagedAgentException.class).extracting("code")
                .isEqualTo(ManagedSessionStoreModels.ERROR_WRITER_CONFLICT);
    }

    @Test
    void noProductionSqlComparesALeaseColumnOutsideTheHelper() throws IOException {
        // Other Surefire forks can remove temporary files under target during this scan.
        List<Path> sources = new ArrayList<>();
        try (Stream<Path> modules = Files.list(VerificationFixtures.moduleRoot())) {
            for (Path root : modules.map(dir -> dir.resolve("src/main/java")).filter(Files::isDirectory).toList()) {
                try (Stream<Path> files = Files.walk(root)) {
                    files.filter(file -> file.toString().endsWith(".java")).forEach(sources::add);
                }
            }
        }
        assertThat(sources).anyMatch(file -> file.endsWith("JdbcHarnessPlacementStore.java"));
        assertThat(rawComparisons("+ \" AND h.writer_lease_until\"\n+ \" > \" + SQL_NOW")).hasSize(1);
        List<String> found = sources.stream()
                .filter(file -> !file.getFileName().toString().equals("HeadLiveness.java"))
                .flatMap(file -> {
                    try {
                        return rawComparisons(Files.readString(file)).map(line -> file + ": " + line.strip());
                    } catch (IOException e) {
                        throw new IllegalStateException(e);
                    }
                })
                .toList();
        assertThat(found).isEmpty();
    }

    /** Joins adjacent string literals first, so a comparison split across a concatenation is still found. */
    private static Stream<String> rawComparisons(String source) {
        return source.replaceAll("\"\\s*\\+\\s*\"", "").lines()
                .filter(line -> RAW_COMPARISON.matcher(line).find());
    }

    private Placement place() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        return tx.execute(status -> placements.claim(TENANT, SESSION,
                new Placement(TENANT, SESSION, null, null, null, 0, "UNASSIGNED"), "pod-a", "boot-a").placement());
    }

    private Placement acquire() {
        Placement owner = place();
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        return owner;
    }

    private Long headEpoch() {
        return jdbc.queryForObject("SELECT writer_boot_epoch FROM ma_session_head WHERE tenant_id = ?"
                + " AND harness_session_id = ?", Long.class, TENANT, SESSION);
    }

    private void bootRow(Long leaseUntil, long epoch) {
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create,"
                + " gmt_modified) VALUES ('boot-a', 'pod-a', ?, ?, 1, 1)", leaseUntil, epoch);
    }

    private static Long at(String when, long now) {
        return when == null ? null : "future".equals(when) ? now + 60_000 : 1L;
    }

    private String token(Placement placement) {
        return credentials.issue(TENANT, WORKSPACE, SESSION, placement.instanceId(), placement.bootId(),
                placement.epoch());
    }
}
