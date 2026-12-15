package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.PUBLICATION_TOKEN;
import static com.alibaba.qwen.code.managedagent.persistence.PublicationVerification.verified;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ToolPublicationVerificationBudgetTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private PublicationJournalFixture fixture;
    private Map<String, byte[]> objects;
    private ToolPublicationObjectStore bucket;
    private JsonNode key;

    @BeforeEach
    void setup() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:publication-budget-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        objects = new ConcurrentHashMap<>();
        bucket = new ToolPublicationObjectStore() {
            @Override
            public void putIfAbsent(String objectKey, byte[] bytes) {
                objects.putIfAbsent(objectKey, bytes.clone());
            }

            @Override
            public InputStream open(String objectKey) {
                return new ByteArrayInputStream(objects.get(objectKey));
            }

            @Override
            public InputStream openRange(String objectKey, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(objectKey)) {
                    byte[] bytes = full.readAllBytes();
                    return new ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (IOException error) {
                    throw new IllegalStateException(error);
                }
            }

            @Override
            public void validateConfiguration() {
            }
        };
        fixture = PublicationJournalFixture.create(source, bucket, null);
        fixture.reserve();
        key = fixture.binding.path("sessionKey");
    }

    @Test
    void narrowedVerificationBudgetFailsClosedAndPreservesRetainedPublication() {
        var wide = new ToolPublicationDataStore(fixture.jdbc, fixture.manager, fixture.store, fixture.sessions, bucket,
                Duration.ofSeconds(1), Duration.ofMillis(500),
                new ToolPublicationDataStore.VerificationBudget(512, Duration.ofSeconds(10)));
        byte[] segment = "a".repeat(1024).getBytes(StandardCharsets.UTF_8);
        String segmentDigest = ToolPublicationContract.sha256(segment);
        verified(wide).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seg-0", "stdout", 0, segment, segmentDigest);

        // Admit an expired seal under the wide budget so recovery can also be exercised under narrowing.
        wide.seal(key, "pub-1", PUBLICATION_TOKEN, "seal-expired", "stdout", 1, segment.length, segmentDigest);
        fixture.jdbc.update("UPDATE ma_operation SET deadline = (" + ManagedSchemaTime.SQL_NOW
                + " - 1000) WHERE operation_id = 'seal-expired'");
        Timestamp originalSealDeadline = fixture.jdbc.queryForObject(
                "SELECT deadline FROM ma_operation WHERE operation_id = 'seal-expired'", Timestamp.class);
        Map<String, Object> retainedBefore = fixture.jdbc.queryForMap(
                "SELECT capture_object_key, resource_id, byte_length, sha256, operation_id, capture_state"
                        + " FROM ma_resource WHERE publication_id = 'pub-1' AND slot_key = 'segment:stdout:0'");
        Map<String, Object> quotaBefore = fixture.jdbc.queryForMap(
                "SELECT capture_used_bytes, producer_used_bytes, capture_held_bytes, producer_held_bytes"
                        + " FROM ma_output_capture WHERE publication_id = 'pub-1'");

        // Narrow configuration: 1s base + ceil(1024 / 256) = 5s > 4s max timeout.
        var narrowed = new ToolPublicationDataStore(fixture.jdbc, fixture.manager, fixture.store, fixture.sessions,
                bucket, Duration.ofSeconds(1), Duration.ofMillis(500),
                new ToolPublicationDataStore.VerificationBudget(256, Duration.ofSeconds(4)));

        assertBudgetExceeded(() -> narrowed.seal(key, "pub-1", PUBLICATION_TOKEN, "seal-new",
                "stdout", 1, segment.length, segmentDigest));
        assertBudgetExceeded(() -> narrowed.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "seal-expired"));
        assertBudgetExceeded(() -> narrowed.finish(key, "pub-1", PUBLICATION_TOKEN, "finish-narrow",
                unavailableTerminal()));

        assertThat(fixture.jdbc.queryForMap(
                "SELECT capture_object_key, resource_id, byte_length, sha256, operation_id, capture_state"
                        + " FROM ma_resource WHERE publication_id = 'pub-1' AND slot_key = 'segment:stdout:0'"))
                .isEqualTo(retainedBefore);
        assertThat(fixture.jdbc.queryForMap(
                "SELECT capture_used_bytes, producer_used_bytes, capture_held_bytes, producer_held_bytes"
                        + " FROM ma_output_capture WHERE publication_id = 'pub-1'"))
                .isEqualTo(quotaBefore);
        assertThat(fixture.jdbc.queryForObject(
                "SELECT deadline FROM ma_operation WHERE operation_id = 'seal-expired'", Timestamp.class))
                .isEqualTo(originalSealDeadline);
        assertThat(fixture.jdbc.queryForObject(
                "SELECT recovery_deadline FROM ma_operation WHERE operation_id = 'seal-expired'", Timestamp.class))
                .isNull();
        assertThat(objects).hasSize(1);

        // Restoring a sufficient verification budget lets the original expired seal recover and finish cleanly.
        assertThat(wide.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "seal-expired").path("state").asText())
                .isEqualTo("PENDING");
        JsonNode sealReceipt = verified(wide).seal(key, "pub-1", PUBLICATION_TOKEN, "seal-expired",
                "stdout", 1, segment.length, segmentDigest);
        assertThat(sealReceipt.path("digest").asText()).isEqualTo(segmentDigest);
        assertThat(fixture.jdbc.queryForObject(
                "SELECT capture_used_bytes FROM ma_output_capture WHERE publication_id = 'pub-1'", Long.class))
                .isEqualTo((long) segment.length);
    }

    @Test
    void contendedPublicationAndActiveClaimReturnExactBusyCode() throws Exception {
        CountDownLatch inPut = new CountDownLatch(1);
        CountDownLatch releasePut = new CountDownLatch(1);
        ToolPublicationObjectStore blockingBucket = new ToolPublicationObjectStore() {
            @Override
            public void putIfAbsent(String objectKey, byte[] bytes) {
                objects.putIfAbsent(objectKey, bytes.clone());
                inPut.countDown();
                try {
                    if (!releasePut.await(10, TimeUnit.SECONDS)) {
                        throw new IllegalStateException("Test PUT did not resume");
                    }
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            }

            @Override
            public InputStream open(String objectKey) {
                return bucket.open(objectKey);
            }

            @Override
            public InputStream openRange(String objectKey, long offset, long length, Runnable guard) {
                return bucket.openRange(objectKey, offset, length, guard);
            }

            @Override
            public void validateConfiguration() {
            }
        };
        var data = new ToolPublicationDataStore(fixture.jdbc, fixture.manager, fixture.store, fixture.sessions,
                blockingBucket, Duration.ofMinutes(2), Duration.ofSeconds(30),
                new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024,
                        ToolPublicationDataStore.MAX_VERIFICATION_TIMEOUT));
        byte[] firstBytes = "first".getBytes(StandardCharsets.UTF_8);
        byte[] secondBytes = "second".getBytes(StandardCharsets.UTF_8);

        try (var pool = Executors.newSingleThreadExecutor()) {
            var active = pool.submit(() -> data.publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                    "seg-0", "stdout", 0, firstBytes, ToolPublicationContract.sha256(firstBytes)));
            try {
                assertThat(inPut.await(10, TimeUnit.SECONDS)).isTrue();
                // Another operation cannot claim the publication while seg-0 owns the active slot.
                assertBusy(() -> data.publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                        "seg-1", "stdout", 1, secondBytes, ToolPublicationContract.sha256(secondBytes)));
                // Replaying the same operation while its claim is still live returns exact busy code.
                assertBusy(() -> data.publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                        "seg-0", "stdout", 0, firstBytes, ToolPublicationContract.sha256(firstBytes)));
                releasePut.countDown();
                assertThat(active.get(10, TimeUnit.SECONDS).path("state").asText()).isEqualTo("PENDING");
            } finally {
                releasePut.countDown();
            }
        }
        JsonNode receipt = verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "seg-0", "stdout", 0, firstBytes, ToolPublicationContract.sha256(firstBytes));
        assertThat(receipt.path("digest").asText()).isEqualTo(ToolPublicationContract.sha256(firstBytes));
        assertThat(fixture.jdbc.queryForObject(
                "SELECT capture_used_bytes FROM ma_output_capture WHERE publication_id = 'pub-1'", Long.class))
                .isEqualTo((long) firstBytes.length);
    }

    private static byte[] unavailableTerminal() {
        ObjectNode capture = JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest");
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts");
        envelope.set("capture", capture);
        return envelope.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static void assertBudgetExceeded(org.assertj.core.api.ThrowableAssert.ThrowingCallable action) {
        assertThatThrownBy(action)
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException api = (ManagedAgentException) error;
                    assertThat(api.getStatus()).isEqualTo(409);
                    assertThat(api.getCode()).isEqualTo("managed_tool_publication_verification_budget_exceeded");
                });
    }

    private static void assertBusy(org.assertj.core.api.ThrowableAssert.ThrowingCallable action) {
        assertThatThrownBy(action)
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException api = (ManagedAgentException) error;
                    assertThat(api.getStatus()).isEqualTo(409);
                    assertThat(api.getCode()).isEqualTo("managed_tool_publication_busy");
                });
    }
}
