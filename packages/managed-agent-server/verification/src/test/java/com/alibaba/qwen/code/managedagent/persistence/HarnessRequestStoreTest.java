package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesCredentials;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.spy;

public class HarnessRequestStoreTest {
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final String INSTANCE = "holder";
    private static final String BOOT = "11111111-1111-4111-8111-111111111111";
    private static final String OTHER_BOOT = "55555555-5555-4555-8555-555555555555";

    protected JdbcTemplate jdbc;
    protected TransactionTemplate transactions;
    protected JdbcHarnessRequestStore requests;
    protected ClientFilesRelayStore relay;
    private final ObjectMapper json = new ObjectMapper();
    private WriterCredentialPolicy credentials;
    private JdbcHarnessPlacementStore placements;

    protected DataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:harness-request-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000");
        return source;
    }

    @BeforeEach
    void setup() {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        relay = new ClientFilesRelayStore(jdbc);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        properties.getSessionStore().setWorkspaceId("workspace");
        credentials = new WriterCredentialPolicy(properties);
        requests = new JdbcHarnessRequestStore(jdbc, credentials, relay, json, properties);
        placements = new JdbcHarnessPlacementStore(jdbc);
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,harness_instance_id,harness_owner_boot_id,"
                + "harness_placement_epoch,harness_placement_state,is_harness_pull_held,gmt_create,gmt_modified)"
                + " VALUES (?,?,'qwen-code',?,?,1,'ACTIVE',TRUE,1,1)", TENANT, SESSION, INSTANCE, BOOT);
    }

    @Test
    void credentialsAreRedactedAtRestAndRestoredOnlyForDelivery() throws Exception {
        String writerToken = credentials.issue(TENANT, "workspace", SESSION, INSTANCE, BOOT, 1);
        byte[] body = json.writeValueAsBytes(Map.of("sessionId", SESSION, "managedSessionStore",
                Map.of("writerId", BOOT, "writerToken", writerToken)));

        Request pending = tx(() -> requests.enqueue(TENANT, SESSION, 1, INSTANCE, BOOT, "writer", "POST",
                "/session/session/load", Map.of("Content-Type", "application/json", "Authorization", "Bearer secret"),
                body, 60_000));

        String stored = new String(pending.body(), StandardCharsets.UTF_8);
        assertThat(stored).doesNotContain(writerToken, "writerToken");
        assertThat(pending.headers()).containsOnly(Map.entry("content-type", "application/json"));
        assertThat(pending.toString()).doesNotContain(writerToken);
        Request delivered = tx(() -> requests.deliver(INSTANCE, BOOT)).getFirst();
        assertThat(json.readTree(delivered.body()).at("/managedSessionStore/writerToken").asText())
                .isEqualTo(writerToken);
        assertThat(delivered.state()).isEqualTo(HarnessRequestStore.DELIVERED);
        assertThat(delivered.wasDelivered()).isTrue();
        assertThat(new String(requests.find(TENANT, "writer").body(), StandardCharsets.UTF_8))
                .doesNotContain(writerToken, "writerToken");
        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT))).isEmpty();
    }

    @Test
    void duplicateJsonFieldsCannotHideACredentialFromRedaction() {
        String writerToken = credentials.issue(TENANT, "workspace", SESSION, INSTANCE, BOOT, 1);
        String body = "{\"managedSessionStore\":{\"writerToken\":\"" + writerToken
                + "\"},\"managedSessionStore\":{}}";

        assertThatThrownBy(() -> tx(() -> enqueue("duplicate", body)))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("JSON");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request", Integer.class)).isZero();
    }

    @Test
    void clientFilesRegistrationWithAQueryStillRedactsTheToken() throws Exception {
        String token = ClientFilesCredentials.mint();
        byte[] body = json.writeValueAsBytes(Map.of("action", "register", "generation", 1, "token", token));
        Request saved = tx(() -> enqueue("query", "/session/session/client-files?internal=1", body));

        assertThat(json.readTree(saved.body()).has("token")).isFalse();
        assertThat(new String(saved.body(), StandardCharsets.UTF_8)).doesNotContain(token);
    }

    @Test
    void clientFilesDeliveryReMintsTheTokenAndRotatesItsLiveGeneration() throws Exception {
        long now = JdbcHarnessPlacementStore.now(jdbc);
        String original = ClientFilesCredentials.mint();
        tx(() -> relay.register(TENANT, SESSION, "actor", "local-files", ClientFilesCredentials.hash(original),
                now + 60_000, now, "connection"));
        byte[] body = json.writeValueAsBytes(Map.of("action", "register", "generation", 1,
                "url", "https://relay.example/session", "token", original));
        tx(() -> enqueue("register", "/session/session/client-files", body));

        Request delivered = tx(() -> requests.deliver(INSTANCE, BOOT)).getFirst();

        String token = json.readTree(delivered.body()).path("token").asText();
        assertThat(token).isNotBlank().isNotEqualTo(original);
        assertThat(relay.find(TENANT, SESSION).tokenHash()).isEqualTo(ClientFilesCredentials.hash(token));
        String stored = new String(requests.find(TENANT, "register").body(), StandardCharsets.UTF_8);
        assertThat(stored).doesNotContain(original, token, "\"token\"");
    }

    @Test
    void failedDeliveryCasRollsBackCredentialRotation() throws Exception {
        long now = JdbcHarnessPlacementStore.now(jdbc);
        String original = ClientFilesCredentials.mint();
        String originalHash = ClientFilesCredentials.hash(original);
        tx(() -> relay.register(TENANT, SESSION, "actor", "local-files", originalHash,
                now + 60_000, now, "connection"));
        var fencedRelay = spy(relay);
        doAnswer(invocation -> {
            assertThat((boolean) invocation.callRealMethod()).isTrue();
            jdbc.update("UPDATE ma_harness_request SET deadline=1 WHERE request_id='register'");
            return true;
        }).when(fencedRelay).replaceTokenHash(anyString(), anyString(), anyLong(), anyString(), anyString());
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        properties.getSessionStore().setWorkspaceId("workspace");
        var failing = new JdbcHarnessRequestStore(jdbc, credentials, fencedRelay, json, properties);
        byte[] body = json.writeValueAsBytes(Map.of("action", "register", "generation", 1, "token", original));
        tx(() -> failing.enqueue(TENANT, SESSION, 1, INSTANCE, BOOT, "register", "POST",
                "/session/session/client-files", Map.of(), body, 60_000));

        assertThatThrownBy(() -> tx(() -> failing.deliver(INSTANCE, BOOT)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code").isEqualTo("harness_request_delivery_conflict");

        assertThat(requests.find(TENANT, "register").state()).isEqualTo(HarnessRequestStore.PENDING);
        assertThat(relay.find(TENANT, SESSION).tokenHash()).isEqualTo(originalHash);
    }

    @Test
    void staleRegistrationCannotRotateAReusedGenerationOrBlockTheQueue() throws Exception {
        long now = JdbcHarnessPlacementStore.now(jdbc);
        var previous = tx(() -> relay.register(TENANT, SESSION, "actor", "local-files", "a".repeat(64),
                now + 60_000, now, "first"));
        String stale = ClientFilesCredentials.mint();
        var staleBinding = tx(() -> relay.register(TENANT, SESSION, "actor", "local-files",
                ClientFilesCredentials.hash(stale), now + 60_000, now, "stale"));
        byte[] body = json.writeValueAsBytes(Map.of("action", "register", "generation", staleBinding.generation(),
                "token", stale));
        tx(() -> enqueue("stale", "/session/session/client-files", body));
        assertThat(tx(() -> relay.restore(TENANT, SESSION, staleBinding.generation(), previous, now))).isTrue();
        var replacement = tx(() -> relay.register(TENANT, SESSION, "actor", "local-files", "b".repeat(64),
                now + 60_000, now, "replacement"));
        assertThat(replacement.generation()).isEqualTo(staleBinding.generation());
        tx(() -> enqueue("next", "{}"));

        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT))).extracting(Request::requestId).containsExactly("next");
        Request refused = requests.find(TENANT, "stale");
        assertThat(refused.state()).isEqualTo(HarnessRequestStore.EXPIRED);
        assertThat(refused.failureCode()).isEqualTo(HarnessRequestStore.CREDENTIAL_UNAVAILABLE);
        assertThat(refused.wasDelivered()).isFalse();
        assertThat(relay.find(TENANT, SESSION).tokenHash()).isEqualTo(replacement.tokenHash());
    }

    @Test
    void concurrentDeliveryAdmitsExactlyOneHolder() throws Exception {
        tx(() -> enqueue("raced", "{\"work\":true}"));
        int threads = 8;
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(threads);
        try {
            List<java.util.concurrent.Future<List<Request>>> attempts = new ArrayList<>();
            for (int index = 0; index < threads; index++) {
                attempts.add(pool.submit(() -> {
                    start.await();
                    try {
                        return tx(() -> requests.deliver(INSTANCE, BOOT));
                    } catch (ManagedAgentException conflict) {
                        assertThat(conflict.getCode()).isEqualTo("harness_request_delivery_conflict");
                        return List.of();
                    }
                }));
            }
            start.countDown();
            List<Request> delivered = new ArrayList<>();
            for (var attempt : attempts) {
                delivered.addAll(attempt.get(30, TimeUnit.SECONDS));
            }
            assertThat(delivered).extracting(Request::requestId).containsExactly("raced");
            assertThat(requests.find(TENANT, "raced").state()).isEqualTo(HarnessRequestStore.DELIVERED);
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void repliesRequireTheDeliveredBootAndAnOpenDeadline() {
        tx(() -> enqueue("answered", "{}"));
        tx(() -> requests.deliver(INSTANCE, BOOT));
        assertThat(tx(() -> requests.answer("answered", OTHER_BOOT, 200, Map.of(), null))).isFalse();
        assertThat(tx(() -> requests.answer("answered", BOOT, 201,
                Map.of("Content-Type", "application/json", "Authorization", "secret"), new byte[] {1, 2}))).isTrue();
        assertThat(tx(() -> requests.answer("answered", BOOT, 201, Map.of(), null))).isFalse();
        Request answered = requests.find(TENANT, "answered");
        assertThat(answered.replyStatus()).isEqualTo(201);
        assertThat(answered.replyHeaders()).containsOnly(Map.entry("content-type", "application/json"));
        assertThat(answered.replyBody()).containsExactly((byte) 1, (byte) 2);

        tx(() -> enqueue("late", "{}"));
        tx(() -> requests.deliver(INSTANCE, BOOT));
        jdbc.update("UPDATE ma_harness_request SET deadline=1 WHERE request_id='late'");
        assertThat(tx(() -> requests.answer("late", BOOT, 200, Map.of(), null))).isFalse();
        assertThat(tx(() -> requests.expireBefore(64))).isEqualTo(1);
        assertThat(requests.find(TENANT, "late").wasDelivered()).isTrue();
        assertThat(requests.find(TENANT, "late").state()).isEqualTo(HarnessRequestStore.EXPIRED);
    }

    @Test
    void replyBodyAcceptsExactlyTheMediumBlobBoundary() {
        byte[] largest = new byte[16 * 1024 * 1024 - 1];
        tx(() -> enqueue("largest-reply", "{}"));
        tx(() -> requests.deliver(INSTANCE, BOOT));
        assertThat(tx(() -> requests.answer("largest-reply", BOOT, 200, Map.of(), largest))).isTrue();
        assertThat(requests.find(TENANT, "largest-reply").replyBody()).hasSize(largest.length);
        tx(() -> enqueue("oversized-reply", "{}"));
        tx(() -> requests.deliver(INSTANCE, BOOT));
        assertThatThrownBy(() -> tx(() -> requests.answer("oversized-reply", BOOT, 200, Map.of(),
                new byte[16 * 1024 * 1024]))).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void deliveryUsesTenantCurrentEpochAndHolderIdentityFences() {
        tx(() -> enqueue("scoped", "{}"));
        assertThat(tx(() -> requests.deliver("other", BOOT))).isEmpty();
        assertThat(tx(() -> requests.deliver(INSTANCE, OTHER_BOOT))).isEmpty();
        assertThat(requests.find("other", "scoped")).isNull();
        jdbc.update("UPDATE ma_session SET harness_placement_epoch=2 WHERE tenant_id=? AND session_id=?",
                TENANT, SESSION);
        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT))).isEmpty();
        assertThat(requests.find(TENANT, "scoped").state()).isEqualTo(HarnessRequestStore.PENDING);
    }

    @Test
    void deliveryBoundsTheOldestPrefixByItemsAndBodyBytes() {
        byte[] first = "{\"n\":1}".getBytes(StandardCharsets.UTF_8);
        tx(() -> enqueue("first", first));
        tx(() -> enqueue("second", first));
        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT, 1, 1024)))
                .extracting(Request::requestId).containsExactly("first");
        tx(() -> enqueue("third", first));
        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT, 32, first.length)))
                .extracting(Request::requestId).containsExactly("second");
        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT, 32, first.length)))
                .extracting(Request::requestId).containsExactly("third");
    }

    @Test
    void deliveryBudgetCountsTheRestoredCredentialBytes() throws Exception {
        String writerToken = credentials.issue(TENANT, "workspace", SESSION, INSTANCE, BOOT, 1);
        byte[] body = json.writeValueAsBytes(Map.of("managedSessionStore", Map.of("writerToken", writerToken)));
        Request saved = tx(() -> enqueue("load", "/session/session/load", body));
        assertThat(saved.body().length).isLessThan(body.length);

        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT, 1, saved.body().length))).isEmpty();
        assertThat(requests.find(TENANT, "load").state()).isEqualTo(HarnessRequestStore.PENDING);
        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT, 1, body.length)).getFirst().body())
                .containsExactly(body);
    }

    @Test
    void retiredPlacementRejectsNewRequestsAndCannotDrainItsOldOnes() {
        tx(() -> enqueue("retiring", "{}"));
        jdbc.update("UPDATE ma_session SET retired_at=1 WHERE tenant_id=? AND session_id=?", TENANT, SESSION);

        assertThatThrownBy(() -> tx(() -> enqueue("too-late", "{}")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");
        assertThat(tx(() -> requests.deliver(INSTANCE, BOOT))).isEmpty();
    }

    @Test
    void expiryAndRetentionDrainInBoundedBatchesWithoutDeletingRecentRows() {
        tx(() -> enqueue("delivered", "{}"));
        tx(() -> requests.deliver(INSTANCE, BOOT));
        tx(() -> enqueue("answered", "{}"));
        tx(() -> requests.deliver(INSTANCE, BOOT));
        tx(() -> requests.answer("answered", BOOT, 200, Map.of(), null));
        tx(() -> enqueue("pending", "{}"));
        jdbc.update("UPDATE ma_harness_request SET deadline=1 WHERE request_id IN ('pending','delivered','answered')");
        tx(() -> enqueue("recent", "{}"));

        assertThat(tx(() -> requests.expireBefore(1))).isEqualTo(1);
        assertThat(tx(() -> requests.expireBefore(64))).isEqualTo(1);
        assertThat(requests.find(TENANT, "pending").wasDelivered()).isFalse();
        assertThat(requests.find(TENANT, "delivered").wasDelivered()).isTrue();
        assertThat(requests.find(TENANT, "answered").state()).isEqualTo(HarnessRequestStore.ANSWERED);
        assertThat(tx(() -> requests.deleteRetainedBefore(2))).isEqualTo(2);
        assertThat(tx(() -> requests.deleteRetainedBefore(2))).isEqualTo(1);
        assertThat(requests.find(TENANT, "recent")).isNotNull();
        assertThat(requests.find(TENANT, "recent").state()).isEqualTo(HarnessRequestStore.PENDING);
    }

    @Test
    void deliveryAndTakeoverRacesAlwaysExpireTheOldEpoch() throws Exception {
        tx(() -> enqueue("raced", "{}"));
        Placement current = placements.get(TENANT, SESSION);
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(2);
        try {
            var delivery = pool.submit(() -> {
                start.await();
                try {
                    return tx(() -> requests.deliver(INSTANCE, BOOT));
                } catch (ManagedAgentException conflict) {
                    assertThat(conflict.getCode()).isEqualTo("harness_request_delivery_conflict");
                    return List.<Request>of();
                }
            });
            var takeover = pool.submit(() -> {
                start.await();
                return tx(() -> placements.takeover(TENANT, SESSION, current, "successor", OTHER_BOOT));
            });
            start.countDown();
            delivery.get(30, TimeUnit.SECONDS);
            assertThat(takeover.get(30, TimeUnit.SECONDS).pullHeld()).isFalse();

            Request expired = requests.find(TENANT, "raced");
            assertThat(expired.state()).isEqualTo(HarnessRequestStore.EXPIRED);
            assertThat(tx(() -> requests.answer("raced", BOOT, 200, Map.of(), null))).isFalse();
            assertThat(tx(() -> requests.deliver(INSTANCE, BOOT))).isEmpty();
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void replyAndTakeoverRaceCannotBothSettleAndExpireTheRequest() throws Exception {
        tx(() -> enqueue("reply-race", "{}"));
        tx(() -> requests.deliver(INSTANCE, BOOT));
        Placement current = placements.get(TENANT, SESSION);
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(2);
        try {
            var reply = pool.submit(() -> {
                start.await();
                return tx(() -> requests.answer("reply-race", BOOT, 200, Map.of(), null));
            });
            var takeover = pool.submit(() -> {
                start.await();
                return tx(() -> placements.takeover(TENANT, SESSION, current, "successor", OTHER_BOOT));
            });
            start.countDown();
            boolean answered = reply.get(30, TimeUnit.SECONDS);
            takeover.get(30, TimeUnit.SECONDS);

            Request settled = requests.find(TENANT, "reply-race");
            if (answered) {
                assertThat(settled.state()).isEqualTo(HarnessRequestStore.ANSWERED);
            } else {
                assertThat(settled.state()).isEqualTo(HarnessRequestStore.EXPIRED);
                assertThat(settled.wasDelivered()).isTrue();
            }
            assertThat(tx(() -> requests.answer("reply-race", BOOT, 200, Map.of(), null))).isFalse();
        } finally {
            pool.shutdownNow();
        }
    }

    private Request enqueue(String requestId, String body) {
        return enqueue(requestId, "/session/session/status", body.getBytes(StandardCharsets.UTF_8));
    }

    private Request enqueue(String requestId, String path, byte[] body) {
        return requests.enqueue(TENANT, SESSION, 1, INSTANCE, BOOT, requestId, "POST", path,
                Map.of("content-type", "application/json"), body, 60_000);
    }

    private <T> T tx(Supplier<T> work) {
        return transactions.execute(status -> work.get());
    }
}
