package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;

class SessionOssProjectionAndGcTest {
    private static final String TENANT = "oss-proj-gc-tenant";
    private static final String ACTOR = "actor-1";

    private final ObjectMapper json = new ObjectMapper();
    private JdbcDataSource rawSource;
    private Connection keepAlive;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private TransactionTemplate tx;
    private InMemoryObjectStore objects;

    @BeforeEach
    void setup() throws SQLException {
        rawSource = new JdbcDataSource();
        rawSource.setURL("jdbc:h2:mem:oss-proj-gc-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        keepAlive = rawSource.getConnection();
        ManagedSchema.initialize(rawSource);
        jdbc = new ManagedSchemaJdbcTemplate(rawSource);
        manager = new DataSourceTransactionManager(rawSource);
        tx = new TransactionTemplate(manager);
        objects = new InMemoryObjectStore();
    }

    @AfterEach
    void tearDown() throws SQLException {
        keepAlive.close();
    }

    @Test
    void largeProjectedMessageWritesToOssAndReadsAcrossPageHandoffRelayAndSearch() {
        ManagedAgentProperties properties = ossEnabledProperties("proj-oss");
        ManagedAgentStore store = agentStore(jdbc, properties, objects);
        ManagedAgentStore inlineOnlyStore = agentStore(jdbc, properties, null);
        String session = createSession(store, "create-oss-msg");

        String bodyText = "prefix-" + "a".repeat(70_000) + "-oss-needle-token";
        appendDelta(store, session, "turn-1", "msg-1", bodyText, "ev-1");
        tx.execute(status -> store.materializeNextBatch(TENANT, session, 100));

        String ref = bodyRef(session, "msg-1");
        assertThat(ref).isNotNull();
        String resourceId = resourceIdOf(ref);
        Map<String, Object> row = jdbc.queryForMap(
                "SELECT storage_kind, inline_bytes, object_key, state, byte_length FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                TENANT, session, resourceId);
        String objectKey = text(row.get("object_key"));
        assertThat(row.get("storage_kind")).isEqualTo("OSS_OBJECT");
        assertThat(row.get("inline_bytes")).isNull();
        assertThat(row.get("state")).isEqualTo("REFERENCED");
        assertThat(objectKey).startsWith("proj-oss/message-parts/");
        assertThat(objects.keys()).containsExactly(objectKey);

        // Forward page, backward page, and handoff page all read the OSS_OBJECT body.
        var forward = tx.execute(status -> store.findMessagePage(TENANT, session, null, 10, false, 0));
        assertThat(forward.items()).singleElement().satisfies(item ->
                assertThat(item.content()).singleElement().satisfies(part ->
                        assertThat(part.text()).isEqualTo(bodyText)));
        var backward = tx.execute(status -> store.findMessagePage(TENANT, session, null, 10, true, 0));
        assertThat(backward.items()).singleElement().satisfies(item ->
                assertThat(item.content()).singleElement().satisfies(part ->
                        assertThat(part.text()).isEqualTo(bodyText)));
        var handoff = tx.execute(status -> store.findMessageHandoffPage(TENANT, session, null, 10));
        assertThat(handoff.items()).singleElement().satisfies(item ->
                assertThat(item.content()).singleElement().satisfies(part ->
                        assertThat(part.text()).isEqualTo(bodyText)));

        // Child relay reads the OSS_OBJECT body when wired and fails closed without an object store.
        JdbcChildResultRelayStore relay = new JdbcChildResultRelayStore(jdbc);
        assertThatThrownBy(() -> relay.terminalResultText(TENANT, session, "turn-1"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("unavailable or corrupt");
        relay.setObjectStore(objects);
        assertThat(relay.terminalResultText(TENANT, session, "turn-1")).isEqualTo(bodyText);

        // Session content search finds matches inside OSS_OBJECT message bodies and skips when no store is wired.
        var hit = store.searchSessions(TENANT, ACTOR, "oss-needle-token", "all", null, false, 10);
        assertThat(hit.hits()).singleElement().satisfies(result -> {
            assertThat(result.session().sessionId()).isEqualTo(session);
            assertThat(result.match().snippet()).contains("oss-needle-token");
        });
        var withoutStore = inlineOnlyStore.searchSessions(
                TENANT, ACTOR, "oss-needle-token", "all", null, false, 10);
        assertThat(withoutStore.hits()).isEmpty();

        // Store without object store fails closed on page read.
        assertThatThrownBy(() -> tx.execute(
                status -> inlineOnlyStore.findMessagePage(TENANT, session, null, 10, false, 0)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Message body resource is unavailable");

        // MessagePageCandidates accounts for OSS_OBJECT byte_length against MESSAGE_PAGE_BYTES.
        long originalLength = ((Number) row.get("byte_length")).longValue();
        jdbc.update("UPDATE ma_resource SET byte_length = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = ?",
                AgentMessageProjection.MESSAGE_PAGE_BYTES + 1, TENANT, session, resourceId);
        assertThatThrownBy(() -> tx.execute(
                status -> store.findMessagePage(TENANT, session, null, 10, false, 0)))
                .isInstanceOf(ManagedAgentException.class)
                .hasFieldOrPropertyWithValue("code", "message_page_too_large");
        jdbc.update("UPDATE ma_resource SET byte_length = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = ?",
                originalLength, TENANT, session, resourceId);

        // Tampered OSS bytes fail closed across page read, child relay, and content search.
        byte[] tampered = objects.raw(objectKey).clone();
        tampered[0] ^= 0x01;
        objects.replace(objectKey, tampered);
        assertThatThrownBy(() -> tx.execute(
                status -> store.findMessagePage(TENANT, session, null, 10, false, 0)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Message body resource digest differs");
        assertThatThrownBy(() -> relay.terminalResultText(TENANT, session, "turn-1"))
                .isInstanceOf(IllegalStateException.class);
        assertThat(store.searchSessions(TENANT, ACTOR, "oss-needle-token", "all", null, false, 10)
                .hits()).isEmpty();

        // Missing OSS object fails closed.
        objects.deleteIfPresent(objectKey);
        assertThatThrownBy(() -> tx.execute(
                status -> store.findMessagePage(TENANT, session, null, 10, false, 0)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Message body resource is unavailable");
    }

    @Test
    void ossDisabledKeepsLargeProjectedMessageInlineEvenWithObjectStore() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionResources().setEnabled(false);
        ManagedAgentStore store = agentStore(jdbc, properties, objects);
        String session = createSession(store, "create-inline-fallback");

        appendDelta(store, session, "turn-1", "msg-1", "x".repeat(70_000), "ev-1");
        tx.execute(status -> store.materializeNextBatch(TENANT, session, 100));

        String resourceId = resourceIdOf(bodyRef(session, "msg-1"));
        Map<String, Object> row = jdbc.queryForMap(
                "SELECT storage_kind, inline_bytes, object_key FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                TENANT, session, resourceId);
        assertThat(row.get("storage_kind")).isEqualTo("MYSQL_INLINE");
        assertThat(row.get("inline_bytes")).isNotNull();
        assertThat(row.get("object_key")).isNull();
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void projectedMessagePartsCleansUpUncommittedOssObjectOnRollbackAndDuplicateReplay() {
        ManagedAgentProperties properties = ossEnabledProperties("rollback-oss/");
        ManagedAgentStore store = agentStore(jdbc, properties, objects);
        String session = createSession(store, "create-rollback");
        appendDelta(store, session, "turn-1", "msg-rb", "r".repeat(70_000), "ev-rb");

        // Rollback cleans up the uploaded OSS object so no orphan remains.
        tx.executeWithoutResult(status -> {
            store.materializeNextBatch(TENANT, session, 100);
            assertThat(objects.keys()).hasSize(1);
            status.setRollbackOnly();
        });
        assertThat(objects.keys()).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, session)).isZero();

        // DuplicateKeyException on identical OSS_OBJECT replay deletes the redundant upload and succeeds.
        DuplicateInjectingJdbc dupJdbc = new DuplicateInjectingJdbc(rawSource, false, objects);
        ManagedAgentStore dupStore = agentStore(dupJdbc, properties, objects);
        tx.executeWithoutResult(status -> dupStore.materializeNextBatch(TENANT, session, 100));
        assertThat(dupJdbc.injected).isTrue();
        assertThat(objects.keys()).hasSize(1);
        var items = tx.execute(status -> store.findMessagePage(TENANT, session, null, 10, false, 0)).items();
        assertThat(items).singleElement().satisfies(item ->
                assertThat(item.content().getFirst().text()).hasSize(70_000));

        // DuplicateKeyException when existing OSS_OBJECT bytes are tampered fails closed and cleans up the new key.
        String session2 = createSession(store, "create-dup-corrupt");
        appendDelta(store, session2, "turn-1", "msg-corrupt", "c".repeat(70_000), "ev-c");
        InMemoryObjectStore isolatedObjects = new InMemoryObjectStore();
        DuplicateInjectingJdbc corruptJdbc = new DuplicateInjectingJdbc(rawSource, true, isolatedObjects);
        ManagedAgentStore corruptStore = agentStore(corruptJdbc, properties, isolatedObjects);
        assertThatThrownBy(() -> tx.executeWithoutResult(
                status -> corruptStore.materializeNextBatch(TENANT, session2, 100)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Immutable message body identity differs");
        // Only the pre-existing tampered object from the injected first insert remains; the second attempt was cleaned.
        assertThat(isolatedObjects.keys()).hasSize(1);
    }

    @Test
    void projectionCollectorDeletesReleasedOssObjectOutsideTransactionsAndRetriesTransientFailure() {
        ManagedAgentProperties properties = ossEnabledProperties("proj-gc/");
        ManagedAgentStore store = agentStore(jdbc, properties, objects);
        String session = createSession(store, "create-proj-gc");

        appendDelta(store, session, "turn-1", "big", "a".repeat(70_000), "ev-1");
        tx.execute(status -> store.materializeNextBatch(TENANT, session, 100));
        String replacedId = resourceIdOf(bodyRef(session, "big"));
        String replacedKey = text(jdbc.queryForObject(
                "SELECT object_key FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                Object.class, TENANT, session, replacedId));

        appendDelta(store, session, "turn-1", "big", "b", "ev-2");
        tx.execute(status -> store.materializeNextBatch(TENANT, session, 100));
        // Read-modify-write on an already-externalized OSS_OBJECT body merges cleanly.
        var merged = tx.execute(status -> store.findMessagePage(TENANT, session, null, 10, false, 0));
        assertThat(merged.items()).singleElement().satisfies(item ->
                assertThat(item.content()).singleElement().satisfies(part ->
                        assertThat(part.text()).isEqualTo("a".repeat(70_000) + "b")));

        // Still-referenced and foreign-intent OSS_OBJECT rows are never deleted by the projection collector.
        String currentId = resourceIdOf(bodyRef(session, "big"));
        String currentKey = text(jdbc.queryForObject(
                "SELECT object_key FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                Object.class, TENANT, session, currentId));
        makeProjectionDue(session, currentId);
        String foreignId = "foreign-proj-oss";
        String foreignKey = "proj-gc/foreign/u1";
        String foreignIntent = ManagedIdentityRefs.ref(ManagedIdentityRefs.OPERATION_REF_BYTES, "other-gc", foreignId);
        objects.putIfAbsent(foreignKey, "foreign-bytes".getBytes(StandardCharsets.UTF_8));
        insertOssResource(session, foreignId, "managed-message-parts",
                "foreign-bytes".getBytes(StandardCharsets.UTF_8), foreignKey, "REFERENCED", foreignIntent);
        makeProjectionDue(session, foreignId);

        // Active read lease protects the released OSS_OBJECT.
        var retention = new ToolPublicationRetentionStore(jdbc, manager);
        try (var lease = retention.read(TENANT, session)) {
            assertThat(new ManagedProjectionResourceCollector(jdbc, manager, objects).runOnce()).isFalse();
            lease.check();
            assertThat(resourceState(session, replacedId)).isEqualTo("REFERENCED");
            assertThat(objects.keys()).contains(replacedKey);
        }

        // Collector without an object store defers instead of dropping OSS metadata or leaking.
        makeProjectionDue(session, replacedId);
        assertThat(new ManagedProjectionResourceCollector(jdbc, manager).runOnce()).isFalse();
        assertThat(resourceState(session, replacedId)).isEqualTo("REFERENCED");
        assertThat(objects.keys()).contains(replacedKey);

        // Track open DB connections and fail deleteIfPresent once to verify durable intent + out-of-tx retry.
        AtomicInteger openConnections = new AtomicInteger();
        DataSource countingSource = countingDataSource(rawSource, openConnections);
        JdbcTemplate trackedJdbc = new ManagedSchemaJdbcTemplate(countingSource);
        DataSourceTransactionManager trackedManager = new DataSourceTransactionManager(countingSource);

        AtomicBoolean failFirst = new AtomicBoolean(true);
        List<Integer> observedConnections = new ArrayList<>();
        ToolPublicationObjectStore trackedObjects = trackingObjectStore(objects, (key) -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            observedConnections.add(openConnections.get());
            if (failFirst.compareAndSet(true, false)) {
                throw new IllegalStateException("transient oss delete failure");
            }
        });
        var collector = new ManagedProjectionResourceCollector(trackedJdbc, trackedManager, trackedObjects);

        makeProjectionDue(session, replacedId);
        assertThatThrownBy(collector::runOnce)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("transient oss delete failure");
        assertThat(observedConnections).containsExactly(0);
        assertThat(resourceState(session, replacedId)).isEqualTo("REFERENCED");
        String stampedIntent = text(jdbc.queryForObject(
                "SELECT deletion_operation_ref FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = ?",
                Object.class, TENANT, session, replacedId));
        assertThat(stampedIntent).isEqualTo(
                ManagedProjectionResourceCollector.deletionIntentRef(TENANT, session, replacedId));
        assertThat(objects.keys()).contains(replacedKey);

        // Retry MUST re-check active read lease and is_recovery_protected even after deletion intent was stamped (R1-1).
        try (var retryLease = retention.read(TENANT, session)) {
            makeProjectionDue(session, replacedId);
            assertThat(collector.runOnce()).isFalse();
            retryLease.check();
            assertThat(resourceState(session, replacedId)).isEqualTo("REFERENCED");
            assertThat(objects.keys()).contains(replacedKey);
        }
        jdbc.update("UPDATE ma_session SET is_recovery_protected = TRUE WHERE tenant_id = ? AND session_id = ?",
                TENANT, session);
        makeProjectionDue(session, replacedId);
        assertThat(collector.runOnce()).isFalse();
        assertThat(resourceState(session, replacedId)).isEqualTo("REFERENCED");
        assertThat(objects.keys()).contains(replacedKey);
        jdbc.update("UPDATE ma_session SET is_recovery_protected = FALSE WHERE tenant_id = ? AND session_id = ?",
                TENANT, session);

        // Retry completes cleanly outside DB transactions and marks COLLECTED; referenced & foreign-intent rows stay intact.
        makeProjectionDue(session, replacedId);
        assertThat(collector.runOnce()).isTrue();
        assertThat(observedConnections).containsExactly(0, 0);
        assertThat(resourceState(session, replacedId)).isEqualTo("COLLECTED");
        assertThat(jdbc.queryForObject(
                "SELECT retention_until FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                Long.class, TENANT, session, replacedId)).isNull();
        assertThat(objects.keys()).doesNotContain(replacedKey).contains(currentKey, foreignKey);
        assertThat(jdbc.queryForObject(
                "SELECT retention_until FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                Long.class, TENANT, session, currentId)).isNull();
        assertThat(resourceState(session, foreignId)).isEqualTo("REFERENCED");
    }

    @Test
    void defaultContextWiresObjectStoreIntoAgentStoreAndProjectionCollector() {
        String url = "jdbc:h2:mem:oss-ctx-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1";
        InMemoryObjectStore ctxObjects = new InMemoryObjectStore();
        new ApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(TaskSchedulingAutoConfiguration.class))
                .withUserConfiguration(ManagedAgentConfiguration.class)
                .withBean(ToolPublicationObjectStore.class, () -> ctxObjects)
                .withPropertyValues(
                        "qwen.managed-agent.datasource.url=" + url,
                        "qwen.managed-agent.session-resources.enabled=true")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    var managedStore = context.getBean(ManagedAgentStore.class);
                    var managedJdbc = context.getBean("managedJdbcTemplate", JdbcTemplate.class);
                    var managedTx = new TransactionTemplate(context.getBean(
                            "managedAgentTransactionManager", PlatformTransactionManager.class));

                    String sid = managedTx.execute(status -> managedStore.insertSessionCommand(
                            TENANT, ACTOR, "CREATE_SESSION", "ctx-create", "ctx-digest", "qwen-code",
                            null, "title", List.of(), null)).sessionId();
                    managedTx.executeWithoutResult(status -> managedStore.appendPublicEventIfAbsent(
                            TENANT, sid, "turn-1", "item.output_text.delta",
                            Map.of("itemId", "large", "text", "z".repeat(70_000)), false, "ctx-ev-1"));
                    awaitDefaultProjection(managedJdbc, sid);

                    String firstRef = managedJdbc.queryForObject(
                            "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND session_id = ?"
                                    + " AND item_id = 'large'",
                            String.class, TENANT, sid);
                    String firstId = resourceIdOf(firstRef);
                    String firstKey = text(managedJdbc.queryForObject(
                            "SELECT object_key FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                                    + " AND resource_id = ?",
                            Object.class, TENANT, sid, firstId));
                    assertThat(managedJdbc.queryForObject(
                            "SELECT storage_kind FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                                    + " AND resource_id = ?",
                            String.class, TENANT, sid, firstId)).isEqualTo("OSS_OBJECT");
                    assertThat(ctxObjects.keys()).containsExactly(firstKey);

                    var page = managedTx.execute(
                            status -> managedStore.findMessagePage(TENANT, sid, null, 10, false, 0));
                    assertThat(page.items()).singleElement().satisfies(item ->
                            assertThat(item.content().getFirst().text()).hasSize(70_000));

                    managedTx.executeWithoutResult(status -> managedStore.appendPublicEventIfAbsent(
                            TENANT, sid, "turn-1", "item.output_text.delta",
                            Map.of("itemId", "large", "text", "!"), false, "ctx-ev-2"));
                    awaitDefaultProjection(managedJdbc, sid);
                    var updatedPage = managedTx.execute(
                            status -> managedStore.findMessagePage(TENANT, sid, null, 10, false, 0));
                    assertThat(updatedPage.items()).singleElement().satisfies(item ->
                            assertThat(item.content().getFirst().text()).isEqualTo("z".repeat(70_000) + "!"));

                    // Wait for the scheduled collector rather than racing its intent and delete.
                    await().atMost(Duration.ofSeconds(15)).untilAsserted(() -> {
                        assertThat(managedJdbc.queryForObject(
                                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                                        + " AND resource_id = ?",
                                String.class, TENANT, sid, firstId)).isEqualTo("COLLECTED");
                        assertThat(ctxObjects.keys()).doesNotContain(firstKey);
                    });
                });
    }

    private static void awaitDefaultProjection(JdbcTemplate jdbc, String sessionId) {
        // This context already schedules its own materializer. Driving another one here can
        // expose a speculative OSS upload before the losing projection cleans it up.
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = '' AND covered_sequence = last_sequence",
                Integer.class, TENANT, sessionId)).isOne());
    }

    @Test
    void retiredSessionGcCollectsOssObjectResourcesOutsideTransactionsWithGuardsAndRetry() {
        String session = initRetiredSessionFixture("retired-oss");

        byte[] inlineBytes = "inline-body-bytes".getBytes(StandardCharsets.UTF_8);
        byte[] referencedBytes = "referenced-oss-body".getBytes(StandardCharsets.UTF_8);
        byte[] publishedBytes = "published-oss-body".getBytes(StandardCharsets.UTF_8);
        byte[] allocatedBytes = "allocated-only-bytes".getBytes(StandardCharsets.UTF_8);
        byte[] handedOffBytes = "projection-intent-handoff".getBytes(StandardCharsets.UTF_8);

        String refKey = "session-resources/" + TENANT + "/" + session + "/res-2-ref/u1";
        String pubKey = "session-resources/" + TENANT + "/" + session + "/res-3-pub/u2";
        String allocKey = "session-resources/" + TENANT + "/" + session + "/res-4-alloc/u3";
        String handoffKey = "session-resources/" + TENANT + "/" + session + "/res-5-handoff/u4";

        objects.putIfAbsent(refKey, referencedBytes);
        objects.putIfAbsent(pubKey, publishedBytes);
        // Intentionally do not upload allocKey to simulate a crash between allocate and upload.
        objects.putIfAbsent(handoffKey, handedOffBytes);

        insertInlineResource(session, "res-1-inline", "managed-message", inlineBytes, "REFERENCED");
        insertOssResource(session, "res-2-ref", "managed-message", referencedBytes, refKey, "REFERENCED", null);
        insertOssResource(session, "res-3-pub", "managed-message", publishedBytes, pubKey, "PUBLISHED", null);
        insertOssResource(session, "res-4-alloc", "managed-message", allocatedBytes, allocKey, "ALLOCATED", null);
        insertOssResource(session, "res-5-handoff", "managed-message-parts", handedOffBytes, handoffKey,
                "REFERENCED",
                ManagedProjectionResourceCollector.deletionIntentRef(TENANT, session, "res-5-handoff"));

        // Seed protected OSS_OBJECT shapes that selectPage and markCollectionCompleted must leave untouched.
        byte[] protectedBytes = "protected-oss-bytes".getBytes(StandardCharsets.UTF_8);
        String foreignKey = "session-resources/" + TENANT + "/" + session + "/res-6-foreign/u5";
        String versionedKey = "session-resources/" + TENANT + "/" + session + "/res-7-ver/u6";
        String encryptedKey = "session-resources/" + TENANT + "/" + session + "/res-8-enc/u7";
        String pubSlotKey = "session-resources/" + TENANT + "/" + session + "/res-9-pubslot/u8";
        String quarantinedKey = "session-resources/" + TENANT + "/" + session + "/res-a-quar/u9";
        for (String key : List.of(foreignKey, versionedKey, encryptedKey, pubSlotKey, quarantinedKey)) {
            objects.putIfAbsent(key, protectedBytes);
        }
        String foreignOp = ManagedIdentityRefs.ref(ManagedIdentityRefs.OPERATION_REF_BYTES, "other-op", session);
        insertOssResource(session, "res-6-foreign", "managed-message", protectedBytes, foreignKey,
                "PUBLISHED", foreignOp);
        insertOssResource(session, "res-7-ver", "managed-message", protectedBytes, versionedKey, "PUBLISHED", null);
        jdbc.update("UPDATE ma_resource SET object_version_id = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = 'res-7-ver'", ManagedSchemaKeys.identity("v1"), TENANT, session);
        insertOssResource(session, "res-8-enc", "managed-message", protectedBytes, encryptedKey, "PUBLISHED", null);
        jdbc.update("UPDATE ma_resource SET encryption_key_id = ? WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = 'res-8-enc'", ManagedSchemaKeys.identity("kms-1"), TENANT, session);
        insertOssResource(session, "res-9-pubslot", "managed-message", protectedBytes, pubSlotKey, "PUBLISHED", null);
        jdbc.update("UPDATE ma_resource SET scope_ref = ?, publication_id = 'pub-1', slot_key = 'slot-1',"
                        + " capture_state = 'VERIFIED' WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id = 'res-9-pubslot'",
                ManagedSchemaKeys.identity(ManagedIdentityRefs.publicationScopeRef(TENANT, "workspace-1", session)),
                TENANT, session);
        insertOssResource(session, "res-a-quar", "managed-message", protectedBytes, quarantinedKey,
                "QUARANTINED", null);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                        + " schema_version, byte_length, sha256, storage_kind, object_key, state,"
                        + " gmt_create, last_verified_at) VALUES (?, 'workspace-1', ?, 'res-b-nullkey',"
                        + " 'managed-message', 1, ?, ?, 'OSS_OBJECT', NULL, 'PUBLISHED', "
                        + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                TENANT, session, protectedBytes.length, ToolPublicationContract.sha256(protectedBytes));

        String ownerRef = ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, TENANT, session);
        jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 0"
                        + " WHERE tenant_id = ? AND session_id = ?", TENANT, session);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id,"
                        + " journal_revision, command_ref, transaction_id, operation, command_id,"
                        + " content_digest, first_sequence, last_sequence, event_count, writer_generation,"
                        + " writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes,"
                        + " byte_length, record_digest, gmt_create) VALUES (?, 'workspace-1', ?, 1, ?,"
                        + " 'tx-1', 'commit', 'cmd-1', ?, 1, 1, 1, 1, 'writer', ?, 1, 'jsonl', ?, ?, ?, 0)",
                TENANT, session, ManagedIdentityRefs.commandRef("commit", "cmd-1"),
                "d".repeat(64), "e".repeat(64), referencedBytes, referencedBytes.length,
                ToolPublicationContract.sha256(referencedBytes));
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id,"
                        + " workspace_id, session_id, journal_revision, resource_id, gmt_create)"
                        + " VALUES ('JOURNAL', ?, 1, ?, 'workspace-1', ?, 1, 'res-2-ref', "
                        + ManagedSchemaTime.SQL_NOW + ")",
                ManagedSchemaKeys.identity(ownerRef), TENANT, session);

        retireSession(session);

        // 1. mysqlOnly blocks with external_storage_present.
        ManagedAgentProperties mysqlProps = gcProperties();
        var mysqlCollector = SessionResourceCollectionCollector.mysqlOnly(jdbc, manager, mysqlProps);
        makeSessionGcDue(session);
        assertThat(mysqlCollector.runOnce()).isFalse();
        assertThat(sessionGcBlocker(session)).isEqualTo("external_storage_present");
        assertThat(objects.keys()).contains(refKey, pubKey, handoffKey, foreignKey, versionedKey,
                encryptedKey, pubSlotKey, quarantinedKey);

        // 2. Full collector without object store blocks with session_resource_object_store_unavailable.
        var noObjectsCollector = new SessionResourceCollectionCollector(jdbc, manager, gcProperties());
        makeSessionGcDue(session);
        assertThat(noObjectsCollector.runOnce()).isFalse();
        assertThat(sessionGcBlocker(session)).isEqualTo("session_resource_object_store_unavailable");
        assertThat(isGcCompleted(session)).isFalse();

        // 3. Active WORKSPACE_RECOVERY blocks before any OSS object or intent is touched.
        String recoveryOp = insertRecoveryOperation(session, "rec-1", "CAPTURING");
        var guardCollector = new SessionResourceCollectionCollector(jdbc, manager, gcProperties(), objects);
        makeSessionGcDue(session);
        assertThat(guardCollector.runOnce()).isFalse();
        assertThat(sessionGcBlocker(session)).isEqualTo("recovery_active");
        assertThat(objects.keys()).contains(refKey, pubKey, handoffKey, foreignKey, versionedKey,
                encryptedKey, pubSlotKey, quarantinedKey);
        jdbc.update("UPDATE ma_operation SET state = 'SUCCEEDED' WHERE operation_ref = ?",
                ManagedSchemaKeys.identity(recoveryOp));

        // 4. Full collector with transient failure on pubKey retries idempotently outside DB transactions.
        AtomicInteger openConnections = new AtomicInteger();
        DataSource countingSource = countingDataSource(rawSource, openConnections);
        JdbcTemplate trackedJdbc = new ManagedSchemaJdbcTemplate(countingSource);
        DataSourceTransactionManager trackedManager = new DataSourceTransactionManager(countingSource);

        AtomicBoolean failPubOnce = new AtomicBoolean(true);
        List<Integer> observedConnections = new ArrayList<>();
        ToolPublicationObjectStore trackedObjects = trackingObjectStore(objects, key -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            observedConnections.add(openConnections.get());
            if (pubKey.equals(key) && failPubOnce.compareAndSet(true, false)) {
                throw new IllegalStateException("transient session oss delete outage");
            }
        });
        var fullCollector = new SessionResourceCollectionCollector(
                trackedJdbc, trackedManager, gcProperties(), trackedObjects);

        // First two passes release the JOURNAL owner reference and drain the session.created public event.
        makeSessionGcDue(session);
        assertThat(fullCollector.runOnce()).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?",
                Long.class, TENANT, session)).isZero();
        assertThat(fullCollector.runOnce()).isTrue();

        // Next pass collects inline resource, stamps deletion intent, deletes refKey, and fails on pubKey.
        assertThatThrownBy(fullCollector::runOnce)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("transient session oss delete outage");
        assertThat(observedConnections).containsOnly(0);
        assertThat(resourceState(session, "res-1-inline")).isEqualTo("COLLECTED");
        assertThat(resourceState(session, "res-2-ref")).isEqualTo("REFERENCED");
        assertThat(objects.keys()).doesNotContain(refKey).contains(pubKey, handoffKey);
        assertThat(isGcCompleted(session)).isFalse();

        // Retry pass completes deletion of all collectible OSS resources without touching protected shapes.
        makeSessionGcDue(session);
        assertThat(fullCollector.runOnce()).isTrue();
        assertThat(observedConnections).containsOnly(0);
        assertThat(objects.keys()).containsExactlyInAnyOrder(
                foreignKey, versionedKey, encryptedKey, pubSlotKey, quarantinedKey);
        for (String id : List.of("res-1-inline", "res-2-ref", "res-3-pub", "res-4-alloc", "res-5-handoff")) {
            assertThat(resourceState(session, id)).isEqualTo("COLLECTED");
        }
        for (String id : List.of("res-6-foreign", "res-7-ver", "res-8-enc", "res-9-pubslot", "res-b-nullkey")) {
            assertThat(resourceState(session, id)).isEqualTo("PUBLISHED");
        }
        assertThat(resourceState(session, "res-a-quar")).isEqualTo("QUARANTINED");
        assertThat(text(jdbc.queryForObject("SELECT deletion_operation_ref FROM ma_resource WHERE tenant_id = ?"
                + " AND session_id = ? AND resource_id = 'res-6-foreign'", Object.class, TENANT, session)))
                .isEqualTo(foreignOp);
        long expectedBytes = inlineBytes.length + referencedBytes.length + publishedBytes.length
                + allocatedBytes.length + handedOffBytes.length;
        assertThat(sessionGcCollectedBytes(session)).isEqualTo(expectedBytes);
        assertThat(sessionGcState(session)).isEqualTo("SUCCEEDED");
        assertThat(isGcCompleted(session)).isTrue();
    }

    @Test
    void retiredSessionGcHoldsSettlementWhenRecoveryStartsDuringExternalDeleteAndGuardsCompletion() {
        String session = initRetiredSessionFixture("retired-oss-rec");

        byte[] payload = "recovery-race-bytes".getBytes(StandardCharsets.UTF_8);
        String key = "session-resources/" + TENANT + "/" + session + "/res-oss/u1";
        String pinnedKey = "session-resources/" + TENANT + "/" + session + "/res-pinned/u2";
        objects.putIfAbsent(key, payload);
        objects.putIfAbsent(pinnedKey, payload);
        insertOssResource(session, "res-oss", "managed-message", payload, key, "PUBLISHED", null);
        insertOssResource(session, "res-pinned", "managed-message", payload, pinnedKey, "REFERENCED", null);
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision, tenant_id,"
                        + " workspace_id, session_id, resource_id, gmt_create)"
                        + " VALUES ('RECOVERY', ?, 1, ?, 'workspace-1', ?, 'res-pinned', "
                        + ManagedSchemaTime.SQL_NOW + ")",
                ManagedSchemaKeys.identity(ManagedIdentityRefs.ref(
                        ManagedIdentityRefs.OWNER_REF_BYTES, "recovery-pin")),
                TENANT, session);
        retireSession(session);

        AtomicBoolean injectRecovery = new AtomicBoolean(true);
        String[] recoveryOpRef = new String[1];
        ToolPublicationObjectStore racingObjects = trackingObjectStore(objects, deletedKey -> {
            if (key.equals(deletedKey) && injectRecovery.compareAndSet(true, false)) {
                recoveryOpRef[0] = insertRecoveryOperation(session, "rec-mid-delete", "CAPTURING");
            }
        });
        var collector = new SessionResourceCollectionCollector(jdbc, manager, gcProperties(), racingObjects);

        // Pass 1 drains the session.created public event; Pass 2 deletes the unreferenced OSS resource and races recovery.
        makeSessionGcDue(session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(collector.runOnce()).isFalse();
        // Deleted object's row is still marked COLLECTED and bytes accounted, while settlement holds for recovery.
        assertThat(objects.keys()).containsExactly(pinnedKey);
        assertThat(resourceState(session, "res-oss")).isEqualTo("COLLECTED");
        assertThat(resourceState(session, "res-pinned")).isEqualTo("REFERENCED");
        assertThat(sessionGcCollectedBytes(session)).isEqualTo(payload.length);
        assertThat(sessionGcState(session)).isEqualTo("PENDING");
        assertThat(isGcCompleted(session)).isFalse();

        // Once recovery finishes, settlement completes while preserving the pinned RECOVERY-referenced OSS object.
        jdbc.update("UPDATE ma_operation SET state = 'SUCCEEDED' WHERE operation_ref = ?",
                ManagedSchemaKeys.identity(recoveryOpRef[0]));
        makeSessionGcDue(session);
        assertThat(collector.runOnce()).isTrue();
        assertThat(sessionGcState(session)).isEqualTo("SUCCEEDED");
        assertThat(isGcCompleted(session)).isTrue();
        assertThat(resourceState(session, "res-pinned")).isEqualTo("REFERENCED");
        assertThat(objects.keys()).containsExactly(pinnedKey);

        // Retirement completion refuses to mark complete if any uncollected OSS_OBJECT resource remains.
        String incompleteSession = initRetiredSessionFixture("retired-oss-incomplete");
        insertOssResource(incompleteSession, "res-leftover", "managed-message", payload,
                "session-resources/" + TENANT + "/" + incompleteSession + "/res-leftover/u1", "PUBLISHED", null);
        retireSession(incompleteSession);
        String opKey = ManagedIdentityRefs.operationRef(OperationKind.SESSION_RESOURCE_GC.name(),
                TENANT, "SESSION", incompleteSession, incompleteSession,
                "session-resources-" + incompleteSession);
        jdbc.update("UPDATE ma_operation SET state = 'SUCCEEDED' WHERE operation_ref = ?",
                ManagedSchemaKeys.identity(opKey));
        assertThatThrownBy(() -> tx.executeWithoutResult(status ->
                ManagedSessionRetirementStore.markCollectionCompleted(jdbc, TENANT, incompleteSession, opKey)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Session external resource collection is incomplete");
    }

    private ManagedAgentStore agentStore(JdbcTemplate targetJdbc, ManagedAgentProperties properties,
            ToolPublicationObjectStore objectStore) {
        return new ManagedAgentStore(
                targetJdbc, json, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(targetJdbc), properties, new SdkHarnessRules(),
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles(),
                new JdbcManagedSessionSkills(targetJdbc, json, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null, manager, objectStore);
    }

    private ManagedAgentProperties ossEnabledProperties(String prefix) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionResources().setEnabled(true);
        properties.getSessionResources().setOssKeyPrefix(prefix);
        return properties;
    }

    private ManagedAgentProperties gcProperties() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getToolPublication().setGcEnabled(true);
        properties.getToolPublication().setDeletionGrace(Duration.ZERO);
        return properties;
    }

    private String createSession(ManagedAgentStore store, String idempotencyKey) {
        return tx.execute(status -> store.insertSessionCommand(
                TENANT, ACTOR, "CREATE_SESSION", idempotencyKey, "digest-" + idempotencyKey,
                "qwen-code", null, "title", List.of(), null)).sessionId();
    }

    private void appendDelta(ManagedAgentStore store, String session, String turnId,
            String itemId, String text, String sourceKey) {
        tx.executeWithoutResult(status -> store.appendPublicEventIfAbsent(
                TENANT, session, turnId, "item.output_text.delta",
                Map.of("itemId", itemId, "text", text), false, sourceKey));
    }

    private String bodyRef(String session, String itemId) {
        return jdbc.queryForObject(
                "SELECT body_resource_ref FROM ma_message WHERE tenant_id = ? AND session_id = ? AND item_id = ?",
                String.class, TENANT, session, itemId);
    }

    private String resourceState(String session, String resourceId) {
        return jdbc.queryForObject(
                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                String.class, TENANT, session, resourceId);
    }

    private void makeProjectionDue(String session, String resourceId) {
        jdbc.update("UPDATE ma_resource SET retention_until = 946684800000 WHERE tenant_id = ?"
                        + " AND session_id = ? AND resource_id = ?",
                TENANT, session, resourceId);
    }

    private String initRetiredSessionFixture(String keyPrefix) {
        ManagedAgentStore store = agentStore(jdbc, new ManagedAgentProperties(), null);
        String session = createSession(store, keyPrefix + "-" + UUID.randomUUID());
        jdbc.update("INSERT INTO ma_session_head (head_kind, tenant_id, harness_session_id, workspace_id,"
                        + " session_id, state, writer_generation, writer_id, writer_lease_until,"
                        + " lease_token_hash, journal_revision, committed_sequence, last_commit_digest,"
                        + " activation_epoch, compacted_through_revision, recovery_status, gmt_create,"
                        + " gmt_modified) VALUES ('MANAGED_SESSION', ?, ?, 'workspace-1', ?, 'SEALED',"
                        + " 1, 'writer', 946684800000, ?, 1, 1, ?, 1, 1, 'READY', "
                        + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                TENANT, session, session, "a".repeat(64), "b".repeat(64));
        return session;
    }

    private void retireSession(String session) {
        tx.executeWithoutResult(status ->
                ToolPublicationRetentionStore.retire(jdbc, TENANT, session, "retire-" + session));
    }

    private void insertInlineResource(String session, String resourceId, String kind,
            byte[] bytes, String state) {
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                        + " schema_version, byte_length, sha256, storage_kind, inline_bytes, state,"
                        + " gmt_create, last_verified_at) VALUES (?, 'workspace-1', ?, ?, ?, 1, ?, ?,"
                        + " 'MYSQL_INLINE', ?, ?, " + ManagedSchemaTime.SQL_NOW + ", "
                        + ManagedSchemaTime.SQL_NOW + ")",
                TENANT, session, resourceId, kind, bytes.length,
                ToolPublicationContract.sha256(bytes), bytes, state);
    }

    private void insertOssResource(String session, String resourceId, String kind, byte[] bytes,
            String objectKey, String state, String deletionIntentRef) {
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                        + " schema_version, byte_length, sha256, storage_kind, object_key, state,"
                        + " deletion_operation_ref, gmt_create, last_verified_at)"
                        + " VALUES (?, 'workspace-1', ?, ?, ?, 1, ?, ?, 'OSS_OBJECT', ?, ?, ?, "
                        + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                TENANT, session, resourceId, kind, bytes.length,
                ToolPublicationContract.sha256(bytes), ManagedSchemaKeys.identity(objectKey), state,
                deletionIntentRef == null ? null : ManagedSchemaKeys.identity(deletionIntentRef));
    }

    private String insertRecoveryOperation(String session, String id, String state) {
        String opRef = ManagedIdentityRefs.tenantOperationRef(
                OperationKind.WORKSPACE_RECOVERY.name(), TENANT, id);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind,"
                        + " operation_id, tenant_id, workspace_id, session_id, target_kind, target_id,"
                        + " request_digest, request_json, phase, state, gmt_create, gmt_modified)"
                        + " VALUES (?, 'TENANT', ?, 'WORKSPACE_RECOVERY', ?, ?, 'workspace-1', ?,"
                        + " 'WORKSPACE', 'workspace-1', ?, '{}', 'CAPTURING', ?, 0, 0)",
                ManagedSchemaKeys.identity(opRef), TENANT, id, TENANT, session,
                ManagedSchemaKeys.key(id), state);
        jdbc.update("INSERT INTO ma_operation_work (operation_ref, work_kind, target_id, tenant_id,"
                        + " session_id, state, payload_json, gmt_create, gmt_modified)"
                        + " VALUES (?, 'SESSION', ?, ?, ?, 'PENDING', '{}', 0, 0)",
                ManagedSchemaKeys.identity(opRef), session, TENANT, session);
        return opRef;
    }

    private void makeSessionGcDue(String session) {
        jdbc.update("UPDATE ma_operation SET available_at = 0, claim_until = NULL, failure_code = NULL"
                        + " WHERE operation_kind = 'SESSION_RESOURCE_GC' AND tenant_id = ? AND session_id = ?",
                TENANT, session);
    }

    private String sessionGcBlocker(String session) {
        return jdbc.queryForObject(
                "SELECT failure_code FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                        + " AND tenant_id = ? AND session_id = ?",
                String.class, TENANT, session);
    }

    private String sessionGcState(String session) {
        return jdbc.queryForObject(
                "SELECT state FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                        + " AND tenant_id = ? AND session_id = ?",
                String.class, TENANT, session);
    }

    private long sessionGcCollectedBytes(String session) {
        String resultJson = jdbc.queryForObject(
                "SELECT result_json FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                        + " AND tenant_id = ? AND session_id = ?",
                String.class, TENANT, session);
        return JdbcManagedToolResultStore.parse(resultJson).path("collectedBytes").asLong();
    }

    private boolean isGcCompleted(String session) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT is_resource_gc_completed FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                Boolean.class, TENANT, session));
    }

    private static String resourceIdOf(String resourceRef) {
        return ManagedIdentityRef.decode(resourceRef.getBytes(StandardCharsets.US_ASCII)).get(2);
    }

    private static String text(Object value) {
        return value instanceof byte[] bytes ? new String(bytes, StandardCharsets.UTF_8) : (String) value;
    }

    private static DataSource countingDataSource(DataSource delegate, AtomicInteger openConnections) {
        return (DataSource) Proxy.newProxyInstance(
                SessionOssProjectionAndGcTest.class.getClassLoader(),
                new Class<?>[] {DataSource.class},
                (proxy, method, args) -> {
                    if ("getConnection".equals(method.getName())) {
                        Connection real = (Connection) method.invoke(delegate, args);
                        openConnections.incrementAndGet();
                        return Proxy.newProxyInstance(
                                SessionOssProjectionAndGcTest.class.getClassLoader(),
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

    private static ToolPublicationObjectStore trackingObjectStore(
            ToolPublicationObjectStore delegate, java.util.function.Consumer<String> onDelete) {
        return (ToolPublicationObjectStore) Proxy.newProxyInstance(
                SessionOssProjectionAndGcTest.class.getClassLoader(),
                new Class<?>[] {ToolPublicationObjectStore.class},
                (proxy, method, args) -> {
                    if ("deleteIfPresent".equals(method.getName())) {
                        onDelete.accept((String) args[0]);
                    }
                    return method.invoke(delegate, args);
                });
    }

    private static final class DuplicateInjectingJdbc extends ManagedSchemaJdbcTemplate {
        private final boolean corruptExisting;
        private final InMemoryObjectStore objects;
        private boolean injected;

        DuplicateInjectingJdbc(DataSource source, boolean corruptExisting, InMemoryObjectStore objects) {
            super(source);
            this.corruptExisting = corruptExisting;
            this.objects = objects;
        }

        @Override
        public int update(String sql, Object... arguments) {
            int changed = super.update(sql, arguments);
            if (!injected && sql.startsWith("INSERT INTO ma_resource ")
                    && sql.contains("'managed-message-parts'") && sql.contains("'OSS_OBJECT'")) {
                injected = true;
                String uploadedKey = text(arguments[5]);
                String existingKey = uploadedKey + "-existing";
                byte[] existingBytes = objects.raw(uploadedKey).clone();
                if (corruptExisting) {
                    existingBytes[0] ^= 0x01;
                }
                objects.putIfAbsent(existingKey, existingBytes);
                super.update("UPDATE ma_resource SET object_key = ? WHERE tenant_id = ? AND session_id = ?"
                                + " AND resource_id = ?",
                        ManagedSchemaKeys.identity(existingKey), arguments[0], arguments[1], arguments[2]);
                return super.update(sql, arguments);
            }
            return changed;
        }
    }

    private static final class InMemoryObjectStore implements ToolPublicationObjectStore {
        private final Map<String, byte[]> store = new ConcurrentHashMap<>();

        @Override
        public void validateConfiguration() {
        }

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
