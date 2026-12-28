package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@Timeout(60)
class ExternalStorageCapabilityUpdateMySqlIT {
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager manager;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        manager = new DataSourceTransactionManager(database.source());
    }

    @AfterEach
    void close() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    void noOpCapabilityReceiptsSurviveUseAffectedRowsTrue() {
        var url = database.url();
        var datasource = new DriverManagerDataSource(
                url + (url.contains("?") ? "&" : "?") + "useAffectedRows=true",
                System.getProperty("mysql.user"), System.getProperty("mysql.password", ""));
        var store = new ExternalStorageRegistrationStore(
                new ManagedSchemaJdbcTemplate(datasource), new DataSourceTransactionManager(datasource));
        register(store);

        store.updateExternalStorageCapabilities("tenant", "provider", "workspace", false);
        for (int index = 0; index < 20; index++) {
            var receipt = store.updateExternalStorageCapabilities(
                    "tenant", "provider", "workspace", false);
            assertThat(receipt.updated()).isFalse();
            assertThat(receipt.foregroundShellSupported()).isFalse();
        }
    }

    @Test
    void concurrentCasUpdatesKeepRowsConsistentAndPreserveUnknownAliasKeys() throws Exception {
        var store = new ExternalStorageRegistrationStore(jdbc, manager);
        register(store);
        jdbc.update("UPDATE ma_storage SET registration_json = JSON_SET(registration_json, '$.alias.futureKey', 7)"
                + " WHERE storage_id = ?", "workspace");

        var start = new CyclicBarrier(12);
        var pool = Executors.newFixedThreadPool(12);
        try {
            List<Callable<Boolean>> tasks = new ArrayList<>();
            for (int thread = 0; thread < 12; thread++) {
                final boolean desired = thread % 2 == 0;
                tasks.add(() -> {
                    start.await(10, TimeUnit.SECONDS);
                    for (int round = 0; round < 40; round++) {
                        try {
                            store.updateExternalStorageCapabilities(
                                    "tenant", "provider", "workspace", desired);
                        } catch (RuntimeBrokerException conflict) {
                            assertThat(conflict.getStatusCode()).isEqualTo(409);
                            assertThat(conflict.getCode()).isEqualTo("external_storage_conflict");
                            assertThat(conflict.isRetryable()).isTrue();
                        }
                    }
                    return true;
                });
            }
            for (Future<Boolean> future : pool.invokeAll(tasks)) {
                assertThat(future.get()).isTrue();
            }
        } finally {
            pool.shutdownNow();
        }

        var stored = store.find("tenant", "workspace").orElseThrow();
        assertThat(stored.foregroundShellSupported()).isNotNull();
        String json = jdbc.queryForObject(
                "SELECT registration_json FROM ma_storage WHERE storage_id = ?",
                String.class, "workspace");
        assertThat(json).contains("\"futureKey\":7");
    }

    @Test
    void rowDriftIsRefusedWithoutRetryOnRealMySql() {
        var store = new ExternalStorageRegistrationStore(jdbc, manager);
        register(store);
        jdbc.update("UPDATE ma_storage SET registration_revision = registration_revision + 1 WHERE storage_id = ?",
                "workspace");

        assertThatThrownBy(() -> store.updateExternalStorageCapabilities(
                "tenant", "provider", "workspace", true))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("external_storage_registration_mismatch");
                    assertThat(error.isRetryable()).isFalse();
                });
    }

    private static void register(ExternalStorageRegistrationStore store) {
        store.registerExternalStorage("tenant", "key-1", new ExternalStorageRegistration(
                new ExternalStorageIdentity("provider", "volume", 1),
                new StorageAlias("workspace", "/aliases/one", "/worker/workspace")));
    }
}
