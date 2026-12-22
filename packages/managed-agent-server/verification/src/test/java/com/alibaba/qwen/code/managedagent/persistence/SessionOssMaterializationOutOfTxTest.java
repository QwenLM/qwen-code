package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationResult;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class SessionOssMaterializationOutOfTxTest {
    private static final String TENANT = "tenant-out-of-tx";
    private static final String ACTOR = "actor-out-of-tx";
    private static final ObjectMapper JSON = new ObjectMapper();

    private JdbcDataSource rawSource;
    private AtomicInteger openConnections;
    private DataSource countedSource;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private TransactionTemplate tx;
    private MemoryObjectStore backingObjects;

    @BeforeEach
    void setUp() {
        rawSource = new JdbcDataSource();
        rawSource.setURL("jdbc:h2:mem:oss-out-of-tx-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(rawSource);
        openConnections = new AtomicInteger();
        countedSource = countingDataSource(rawSource, openConnections);
        jdbc = new ManagedSchemaJdbcTemplate(countedSource);
        manager = new DataSourceTransactionManager(countedSource);
        tx = new TransactionTemplate(manager);
        backingObjects = new MemoryObjectStore();
    }

    @Test
    void materializeNextBatchRunsOssGetAndPutOutsideTransactionAndDbConnections() {
        List<Integer> connsOnPut = new ArrayList<>();
        List<Integer> connsOnOpen = new ArrayList<>();
        List<Boolean> txOnPut = new ArrayList<>();
        List<Boolean> txOnOpen = new ArrayList<>();
        AtomicBoolean recording = new AtomicBoolean(false);
        ToolPublicationObjectStore observed = observingStore(backingObjects,
                key -> {
                    if (recording.get()) {
                        txOnPut.add(TransactionSynchronizationManager.isActualTransactionActive());
                        connsOnPut.add(openConnections.get());
                    }
                },
                key -> {
                    if (recording.get()) {
                        txOnOpen.add(TransactionSynchronizationManager.isActualTransactionActive());
                        connsOnOpen.add(openConnections.get());
                    }
                },
                key -> {});
        ManagedAgentStore store = agentStore(jdbc, ossEnabledProperties(), observed);
        String session = createSession(store, "create-hot-path");

        // Batch 1: new >64 KiB streaming message uploads via PUT completely outside any tx/connection.
        String firstChunk = "a".repeat(70_000);
        appendDelta(store, session, "turn-1", "msg-stream", firstChunk, "ev-1");
        recording.set(true);
        MaterializationResult first = store.materializeNextBatch(TENANT, session, 200);
        recording.set(false);
        assertThat(first.advanced()).isTrue();
        assertThat(txOnPut).containsExactly(false);
        assertThat(connsOnPut).containsExactly(0);
        assertThat(txOnOpen).isEmpty();
        assertThat(backingObjects.keys()).hasSize(1);

        // Batch 2: appending to an already-externalized OSS body does BOTH GET and PUT outside tx/connection.
        txOnPut.clear();
        connsOnPut.clear();
        txOnOpen.clear();
        connsOnOpen.clear();
        appendDelta(store, session, "turn-1", "msg-stream", "-tail!", "ev-2");
        recording.set(true);
        MaterializationResult second = store.materializeNextBatch(TENANT, session, 200);
        recording.set(false);
        assertThat(second.advanced()).isTrue();
        assertThat(txOnOpen).containsExactly(false);
        assertThat(connsOnOpen).containsExactly(0);
        assertThat(txOnPut).containsExactly(false);
        assertThat(connsOnPut).containsExactly(0);

        var page = tx.execute(status -> store.findMessagePage(TENANT, session, null, 10, false, 0));
        assertThat(page.items()).singleElement().satisfies(item ->
                assertThat(item.content().getFirst().text()).isEqualTo(firstChunk + "-tail!"));

        // Batch 3: settling the turn requires zero additional OSS I/O.
        txOnPut.clear();
        txOnOpen.clear();
        tx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(
                TENANT, session, "turn-1", "turn.completed", Map.of(), true, "ev-done"));
        recording.set(true);
        assertThat(store.materializeNextBatch(TENANT, session, 200).advanced()).isTrue();
        recording.set(false);
        assertThat(txOnPut).isEmpty();
        assertThat(txOnOpen).isEmpty();
    }

    @Test
    void materializeNextBatchCleansUpPreUploadedOssObjectOutsideTxOnFailureAndRetriesCoveredDrift() {
        List<Integer> connsOnDelete = new ArrayList<>();
        List<Boolean> txOnDelete = new ArrayList<>();
        AtomicBoolean injectConcurrentAdvance = new AtomicBoolean(false);
        AtomicBoolean failStreamUpdate = new AtomicBoolean(false);
        ManagedAgentStore normalStore = agentStore(jdbc, ossEnabledProperties(), backingObjects);

        JdbcTemplate failingJdbc = new ManagedSchemaJdbcTemplate(countedSource) {
            @Override
            public int update(String sql, Object... args) {
                if (failStreamUpdate.get() && sql.startsWith("UPDATE ma_event_stream SET covered_sequence")) {
                    throw new IllegalStateException("simulated write tx rollback");
                }
                return super.update(sql, args);
            }
        };
        ToolPublicationObjectStore observed = observingStore(backingObjects,
                key -> {
                    if (injectConcurrentAdvance.compareAndSet(true, false)) {
                        // Advance covered_sequence concurrently while the caller is uploading outside the tx.
                        normalStore.materializeNextBatch(TENANT, sessionForDrift, 1);
                    }
                },
                key -> {},
                key -> {
                    txOnDelete.add(TransactionSynchronizationManager.isActualTransactionActive());
                    connsOnDelete.add(openConnections.get());
                });

        // 1. Write tx failure rolls back SQL and cleans up pre-uploaded OSS object outside any tx/connection.
        ManagedAgentStore failingStore = agentStore(failingJdbc, ossEnabledProperties(), observed);
        String failedSession = createSession(normalStore, "create-fail-cleanup");
        appendDelta(normalStore, failedSession, "turn-1", "msg-fail", "f".repeat(70_000), "ev-f1");
        failStreamUpdate.set(true);
        assertThatThrownBy(() -> failingStore.materializeNextBatch(TENANT, failedSession, 200))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("simulated write tx rollback");
        failStreamUpdate.set(false);
        assertThat(backingObjects.keys()).isEmpty();
        assertThat(txOnDelete).containsExactly(false);
        assertThat(connsOnDelete).containsExactly(0);

        // 2. Concurrent covered_sequence drift cleans up stale upload outside tx and retries cleanly.
        txOnDelete.clear();
        connsOnDelete.clear();
        sessionForDrift = createSession(normalStore, "create-drift");
        appendDelta(normalStore, sessionForDrift, "turn-1", "msg-drift", "d".repeat(70_000), "ev-d1");
        appendDelta(normalStore, sessionForDrift, "turn-1", "msg-drift", "-after-drift", "ev-d2");
        ManagedAgentStore driftStore = agentStore(jdbc, ossEnabledProperties(), observed);
        injectConcurrentAdvance.set(true);
        MaterializationResult result = driftStore.materializeNextBatch(TENANT, sessionForDrift, 200);
        assertThat(result.advanced()).isTrue();
        assertThat(txOnDelete).containsExactly(false);
        assertThat(connsOnDelete).containsExactly(0);
        var page = tx.execute(status -> normalStore.findMessagePage(TENANT, sessionForDrift, null, 10, false, 0));
        assertThat(page.items()).singleElement().satisfies(item ->
                assertThat(item.content().getFirst().text()).isEqualTo("d".repeat(70_000) + "-after-drift"));
    }

    private String sessionForDrift;

    @Test
    void preExistingDuplicateOssBodyVerifiesOutsideTxAndRejectsTamperedBytes() {
        List<Integer> connsOnOpen = new ArrayList<>();
        List<Integer> connsOnPut = new ArrayList<>();
        AtomicBoolean recording = new AtomicBoolean(false);
        ToolPublicationObjectStore observed = observingStore(backingObjects,
                key -> {
                    if (recording.get()) {
                        connsOnPut.add(openConnections.get());
                    }
                },
                key -> {
                    if (recording.get()) {
                        connsOnOpen.add(openConnections.get());
                    }
                },
                key -> {});
        ManagedAgentStore store = agentStore(jdbc, ossEnabledProperties(), observed);
        String session = createSession(store, "create-preexisting");

        // Materialize once to discover the deterministic resource_id and exact bytes, then reset ma_message & cursor.
        String payload = "p".repeat(70_000);
        appendDelta(store, session, "turn-1", "msg-dup", payload, "ev-p1");
        store.materializeNextBatch(TENANT, session, 200);
        String ref = jdbc.queryForObject(
                "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND session_id = ? AND item_id = ?",
                String.class, TENANT, session, "msg-dup");
        String resourceId = ManagedIdentityRef.decode(ref.getBytes(StandardCharsets.US_ASCII)).get(2);
        String existingKey = text(jdbc.queryForObject(
                "SELECT object_key FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                Object.class, TENANT, session, resourceId));
        tx.executeWithoutResult(status -> {
            jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?", TENANT, session);
            jdbc.update("DELETE FROM ma_message WHERE tenant_id = ? AND session_id = ?", TENANT, session);
            jdbc.update("UPDATE ma_event_stream SET covered_sequence = 0 WHERE tenant_id = ? AND session_id = ?",
                    TENANT, session);
        });

        // Replay finds the pre-existing identical OSS_OBJECT row, verifies it outside tx, and skips redundant PUT.
        recording.set(true);
        assertThat(store.materializeNextBatch(TENANT, session, 200).advanced()).isTrue();
        recording.set(false);
        assertThat(connsOnOpen).containsExactly(0);
        assertThat(connsOnPut).isEmpty();
        assertThat(backingObjects.keys()).containsExactly(existingKey);

        // Reset again and tamper the stored OSS bytes: verification outside tx fails closed without creating a ref.
        byte[] tampered = backingObjects.raw(existingKey).clone();
        tampered[0] ^= 0x01;
        backingObjects.replace(existingKey, tampered);
        tx.executeWithoutResult(status -> {
            jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?", TENANT, session);
            jdbc.update("DELETE FROM ma_message WHERE tenant_id = ? AND session_id = ?", TENANT, session);
            jdbc.update("UPDATE ma_event_stream SET covered_sequence = 0 WHERE tenant_id = ? AND session_id = ?",
                    TENANT, session);
        });
        connsOnOpen.clear();
        recording.set(true);
        assertThatThrownBy(() -> store.materializeNextBatch(TENANT, session, 200))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Immutable message body identity differs");
        recording.set(false);
        assertThat(connsOnOpen).containsExactly(0);
    }

    @Test
    void projectionCollectorBoundsExternalDeletesPerTickAndChildBodyReadHoldsZeroDbConnections() {
        ManagedAgentStore store = agentStore(jdbc, ossEnabledProperties(), backingObjects);
        String session = createSession(store, "create-gc-budget");
        for (int i = 0; i < 10; i++) {
            String resourceId = "released-oss-" + String.format("%02d", i);
            String key = "out-of-tx/gc/" + resourceId;
            byte[] body = ("payload-" + i).getBytes(StandardCharsets.UTF_8);
            backingObjects.putIfAbsent(key, body);
            jdbc.update(
                    "INSERT INTO ma_resource (tenant_id, session_id, resource_id, kind, schema_version,"
                            + " byte_length, sha256, storage_kind, object_key, state, retention_until,"
                            + " gmt_create, last_verified_at) VALUES (?, ?, ?, 'managed-message-parts', 1,"
                            + " ?, ?, 'OSS_OBJECT', ?, 'REFERENCED', 1, 1, 1)",
                    TENANT, session, resourceId, body.length, WorkspaceEvidenceResources.digest(body),
                    ManagedSchemaKeys.identity(key));
        }

        var collector = new ManagedProjectionResourceCollector(jdbc, manager, backingObjects);
        // First tick caps external deletes at 8 so slow OSS cannot starve the shared scheduler pool.
        assertThat(collector.runOnce()).isTrue();
        assertThat(backingObjects.keys()).hasSize(2);
        // Second tick finishes the remaining 2 objects.
        assertThat(collector.runOnce()).isTrue();
        assertThat(backingObjects.keys()).isEmpty();

        // ChildMessageBodyText.readBodies opens OSS_OBJECT with zero open JDBC connections (R1-16).
        List<Integer> connsDuringSearchOpen = new ArrayList<>();
        ToolPublicationObjectStore searchObserved = observingStore(backingObjects,
                key -> {},
                key -> {
                    assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                    connsDuringSearchOpen.add(openConnections.get());
                },
                key -> {});
        ManagedAgentStore searchStore = agentStore(jdbc, ossEnabledProperties(), backingObjects);
        String searchSession = createSession(searchStore, "create-search-conn");
        String bodyText = "needle-" + "s".repeat(70_000);
        appendDelta(searchStore, searchSession, "turn-1", "msg-s", bodyText, "ev-s1");
        searchStore.materializeNextBatch(TENANT, searchSession, 200);
        String bodyRef = jdbc.queryForObject(
                "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND session_id = ? AND item_id = ?",
                String.class, TENANT, searchSession, "msg-s");
        String resId = ManagedIdentityRef.decode(bodyRef.getBytes(StandardCharsets.US_ASCII)).get(2);

        Map<String, String> bodies = ChildMessageBodyText.readBodies(
                jdbc, searchObserved, TENANT,
                List.of(new ChildMessageBodyText.BodyRef(searchSession, resId)),
                5, Clock.systemUTC(), System.currentTimeMillis() + 5_000L);
        assertThat(connsDuringSearchOpen).containsExactly(0);
        assertThat(bodies.get(ChildMessageBodyText.bodyKey(searchSession, resId))).contains(bodyText);
    }

    private ManagedAgentProperties ossEnabledProperties() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionResources().setEnabled(true);
        properties.getSessionResources().setOssKeyPrefix("out-of-tx/");
        return properties;
    }

    private ManagedAgentStore agentStore(JdbcTemplate template, ManagedAgentProperties properties,
            ToolPublicationObjectStore objects) {
        return new ManagedAgentStore(
                template, JSON, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(template), properties, new SdkHarnessRules(),
                null, new JdbcManagedSessionSkills(template, JSON, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null, manager, objects);
    }

    private String createSession(ManagedAgentStore store, String idemKey) {
        return tx.execute(status -> store.insertSessionCommand(
                TENANT, ACTOR, "session.create", idemKey, "digest-" + idemKey,
                "qwen-code", null, "Out-of-tx Session", List.of(), "payload-" + idemKey)).sessionId();
    }

    private void appendDelta(ManagedAgentStore store, String sessionId, String turnId,
            String itemId, String text, String sourceKey) {
        tx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(
                TENANT, sessionId, turnId, "item.output_text.delta",
                Map.of("itemId", itemId, "text", text), false, sourceKey));
    }

    private static String text(Object value) {
        return value instanceof byte[] bytes ? new String(bytes, StandardCharsets.UTF_8) : (String) value;
    }

    private static DataSource countingDataSource(DataSource delegate, AtomicInteger openConnections) {
        return (DataSource) Proxy.newProxyInstance(
                SessionOssMaterializationOutOfTxTest.class.getClassLoader(),
                new Class<?>[] {DataSource.class},
                (proxy, method, args) -> {
                    if ("getConnection".equals(method.getName())) {
                        Connection real = (Connection) method.invoke(delegate, args);
                        openConnections.incrementAndGet();
                        return Proxy.newProxyInstance(
                                SessionOssMaterializationOutOfTxTest.class.getClassLoader(),
                                new Class<?>[] {Connection.class},
                                (connProxy, connMethod, connArgs) -> {
                                    if ("close".equals(connMethod.getName())) {
                                        openConnections.decrementAndGet();
                                    }
                                    return connMethod.invoke(real, connArgs);
                                });
                    }
                    return method.invoke(delegate, args);
                });
    }

    private static ToolPublicationObjectStore observingStore(ToolPublicationObjectStore delegate,
            Consumer<String> onPut, Consumer<String> onOpen, Consumer<String> onDelete) {
        return (ToolPublicationObjectStore) Proxy.newProxyInstance(
                SessionOssMaterializationOutOfTxTest.class.getClassLoader(),
                new Class<?>[] {ToolPublicationObjectStore.class},
                (proxy, method, args) -> {
                    if ("putIfAbsent".equals(method.getName())) {
                        onPut.accept((String) args[0]);
                    } else if ("open".equals(method.getName())) {
                        onOpen.accept((String) args[0]);
                    } else if ("deleteIfPresent".equals(method.getName())) {
                        onDelete.accept((String) args[0]);
                    }
                    return method.invoke(delegate, args);
                });
    }

    private static final class MemoryObjectStore implements ToolPublicationObjectStore {
        private final Map<String, byte[]> store = new ConcurrentHashMap<>();

        @Override
        public void validateConfiguration() { }

        @Override
        public void putIfAbsent(String key, byte[] bytes) {
            store.putIfAbsent(key, bytes.clone());
        }

        @Override
        public InputStream open(String key) {
            return open(key, () -> {});
        }

        @Override
        public InputStream open(String key, Runnable guard) {
            guard.run();
            byte[] data = store.get(key);
            if (data == null) {
                throw new IllegalStateException("Object not found: " + key);
            }
            return new ByteArrayInputStream(data);
        }

        @Override
        public InputStream openRange(String key, long offset, long length, Runnable guard) {
            guard.run();
            byte[] data = store.get(key);
            if (data == null) {
                throw new IllegalStateException("Object not found: " + key);
            }
            return new ByteArrayInputStream(data, (int) offset, (int) length);
        }

        @Override
        public void deleteIfPresent(String key) {
            store.remove(key);
        }

        Set<String> keys() {
            return Set.copyOf(store.keySet());
        }

        byte[] raw(String key) {
            return store.get(key);
        }

        void replace(String key, byte[] bytes) {
            store.put(key, bytes.clone());
        }
    }
}
