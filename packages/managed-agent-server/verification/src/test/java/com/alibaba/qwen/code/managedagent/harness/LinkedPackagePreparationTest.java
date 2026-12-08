package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.harness.PackagePreparationLinks;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessRequestStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class LinkedPackagePreparationTest {
    private static final String TENANT = "tenant";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final byte[] SOURCE = "source archive".getBytes(StandardCharsets.UTF_8);
    private static final byte[] ARCHIVE = "prepared archive".getBytes(StandardCharsets.UTF_8);
    private final ExecutorService pollers = Executors.newSingleThreadExecutor();
    private final AtomicInteger queued = new AtomicInteger();
    private final MemoryObjects objects = new MemoryObjects();
    private TransactionTemplate tx;
    private JdbcHarnessRequestStore requests;
    private HolderWaits waits;

    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:linked-preparation-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        requests = new JdbcHarnessRequestStore(jdbc);
        waits = new HolderWaits(new JdbcHarnessPlacementStore(jdbc), () -> requests);
    }

    @AfterEach
    void stop() {
        pollers.shutdownNow();
        waits.close();
    }

    @Test
    void anyPollerPreparesFromTheSourceLinkAndTheCallerReadsTheArchiveFromObjectStorage() throws Exception {
        Future<JsonNode> received = poller(item -> {
            // What the poll delivers: the stored body plus a link for each object.
            var body = body(item);
            assertThat(objects.get(body.at("/source/url").asText(), "GET")).isEqualTo(SOURCE);
            objects.put(body.at("/archive/url").asText(), "PUT", ARCHIVE);
            return new Reply(201, Map.of(), json(Map.of("packageDigest", DigestUtils.sha256Hex(ARCHIVE),
                    "byteLength", ARCHIVE.length, "manifest", Map.of("name", "demo"))));
        });

        try (var prepared = preparation(60_000).prepare(metadata(), new ByteArrayInputStream(SOURCE))) {
            assertThat(prepared.descriptor()).containsEntry("packageDigest", DigestUtils.sha256Hex(ARCHIVE));
            assertThat(prepared.archive().readAllBytes()).isEqualTo(ARCHIVE);
        }
        JsonNode body = received.get(5, TimeUnit.SECONDS);
        assertThat(body.at("/metadata/tenantId").asText()).isEqualTo(TENANT);
        assertThat(body.at("/source/byteLength").asLong()).isEqualTo(SOURCE.length);
        assertThat(body.at("/source/sha256").asText()).isEqualTo(DigestUtils.sha256Hex(SOURCE));
        assertThat(queued.get()).isEqualTo(1);
        // Both staged objects are gone once the source is answered and the archive stream closes.
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void aRefusalKeepsTheHarnessStatusAndCode() throws Exception {
        poller(item -> new Reply(400, Map.of(), json(Map.of("code", "managed_package_preparation_failed",
                "reasons", List.of("Unsupported hooks.")))));

        assertThatThrownBy(() -> preparation(60_000).preview(metadata(), new ByteArrayInputStream(SOURCE)))
                .isInstanceOfSatisfying(HarnessHttpFailure.class, failure -> {
                    assertThat(failure.getStatusCode()).isEqualTo(400);
                    assertThat(failure.getErrorCode()).isEqualTo("managed_package_preparation_failed");
                });
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void anInvalidDescriptorIsUnavailableAndLeavesNoArchive() throws Exception {
        poller(item -> {
            objects.put(body(item).at("/archive/url").asText(), "PUT", ARCHIVE);
            return new Reply(201, Map.of(), json(Map.of("packageDigest", "not-a-digest", "byteLength", 1)));
        });

        assertThatThrownBy(() -> preparation(60_000).prepare(metadata(), new ByteArrayInputStream(SOURCE)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        failure -> assertThat(failure.getCode()).isEqualTo("package_preparation_unavailable"));
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void anItemNoPollerReceivesWithinTheClaimDeadlineIsClosedAsUnavailable() {
        long started = System.nanoTime();
        assertThatThrownBy(() -> preparation(200).inspect(metadata(), new ByteArrayInputStream(SOURCE)))
                .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                    assertThat(failure.getStatus()).isEqualTo(503);
                    assertThat(failure.getCode()).isEqualTo("package_preparation_unavailable");
                });
        assertThat(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)).isLessThan(5_000);
        assertThat(requests.hasPendingUnaddressed()).isFalse();
        List<Request> late = tx.execute(status -> requests.deliverUnaddressed("boot-x", 1));
        assertThat(late).isEmpty();
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void anObjectStorageFailureIsUnavailableAndKeepsItsCause() {
        var outage = new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE,
                new IllegalStateException("endpoint unreachable"));
        objects.failPuts(outage);

        assertThatThrownBy(() -> preparation(60_000).preview(metadata(), new ByteArrayInputStream(SOURCE)))
                .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                    assertThat(failure.getStatus()).isEqualTo(503);
                    assertThat(failure.getCode()).isEqualTo("package_preparation_unavailable");
                    assertThat(failure.getCause()).isSameAs(outage);
                });
        assertThat(requests.hasPendingUnaddressed()).isFalse();
    }

    @Test
    void anInputOverTheLimitIsRefusedBeforeAnythingIsQueued() {
        long size = 100L * 1024 * 1024 + 1;
        InputStream oversized = new InputStream() {
            private long left = size;

            @Override
            public int read() {
                return left-- > 0 ? 0 : -1;
            }

            @Override
            public int read(byte[] buffer, int offset, int length) {
                if (left <= 0) {
                    return -1;
                }
                int count = (int) Math.min(length, left);
                left -= count;
                return count;
            }
        };
        assertThatThrownBy(() -> preparation(60_000).preview(metadata(), oversized))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        failure -> assertThat(failure.getStatus()).isEqualTo(413));
        assertThat(requests.hasPendingUnaddressed()).isFalse();
        assertThat(queued.get()).isZero();
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void aCallerDeadlineEndsInFlightPreparationAndClosesTheItem() throws Exception {
        var itemQueued = new CountDownLatch(1);
        var delivered = new CountDownLatch(1);
        var releaseReply = new CountDownLatch(1);
        var requestId = new AtomicReference<String>();
        var preparation = new LinkedPackagePreparation(requests, objects, waits, () -> {
            queued.incrementAndGet();
            itemQueued.countDown();
        }, 60_000);
        Future<Boolean> replied = pollers.submit(() -> {
            assertThat(itemQueued.await(5, TimeUnit.SECONDS)).isTrue();
            List<Request> items = tx.execute(status -> requests.deliverUnaddressed("boot-x", 1));
            assertThat(items).hasSize(1);
            Request stored = items.getFirst();
            requestId.set(stored.requestId());
            delivered.countDown();
            assertThat(releaseReply.await(5, TimeUnit.SECONDS)).isTrue();
            Reply reply = new Reply(201, Map.of(), json(Map.of(
                    "packageDigest", DigestUtils.sha256Hex(ARCHIVE),
                    "byteLength", ARCHIVE.length, "manifest", Map.of("name", "demo"))));
            return tx.execute(status -> requests.reply(TENANT, stored.requestId(), "boot-x", reply));
        });

        long started = System.nanoTime();
        assertThatThrownBy(() -> preparation.prepare(metadata(), new ByteArrayInputStream(SOURCE),
                Instant.now().plusMillis(300)))
                .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                    assertThat(failure.getStatus()).isEqualTo(504);
                    assertThat(failure.getCode()).isEqualTo("extension_import_deadline_exceeded");
                });
        assertThat(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)).isLessThan(5_000);
        assertThat(delivered.await(5, TimeUnit.SECONDS)).isTrue();
        var closed = requests.find(TENANT, requestId.get());
        assertThat(closed.delivered()).isTrue();
        assertThat(closed.state()).isEqualTo(State.EXPIRED);
        releaseReply.countDown();
        assertThat(replied.get(5, TimeUnit.SECONDS)).isFalse();
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void anExpiredCallerDeadlineFailsBeforeStagingOrQueueing() {
        assertThatThrownBy(() -> preparation(60_000).prepare(metadata(), new ByteArrayInputStream(SOURCE),
                Instant.now().minusSeconds(1)))
                .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                    assertThat(failure.getStatus()).isEqualTo(504);
                    assertThat(failure.getCode()).isEqualTo("extension_import_deadline_exceeded");
                });
        assertThat(requests.hasPendingUnaddressed()).isFalse();
        assertThat(queued.get()).isZero();
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void anUnclaimedItemShorterThanCallerDeadlineStillFailsAsUnavailable() {
        long started = System.nanoTime();
        assertThatThrownBy(() -> preparation(150).prepare(metadata(), new ByteArrayInputStream(SOURCE),
                Instant.now().plusSeconds(30)))
                .isInstanceOfSatisfying(ManagedAgentException.class, failure -> {
                    assertThat(failure.getStatus()).isEqualTo(503);
                    assertThat(failure.getCode()).isEqualTo("package_preparation_unavailable");
                });
        assertThat(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)).isLessThan(5_000);
        assertThat(requests.hasPendingUnaddressed()).isFalse();
        assertThat(objects.keys()).isEmpty();
    }

    @Test
    void aNullCallerDeadlineKeepsDefaultWaitForDelayedReply() throws Exception {
        Future<JsonNode> received = poller(item -> {
            try {
                Thread.sleep(200);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new AssertionError(interrupted);
            }
            objects.put(body(item).at("/archive/url").asText(), "PUT", ARCHIVE);
            return new Reply(201, Map.of(), json(Map.of("packageDigest", DigestUtils.sha256Hex(ARCHIVE),
                    "byteLength", ARCHIVE.length, "manifest", Map.of("name", "demo"))));
        });

        try (var prepared = preparation(60_000).prepare(metadata(), new ByteArrayInputStream(SOURCE), null)) {
            assertThat(prepared.descriptor()).containsEntry("packageDigest", DigestUtils.sha256Hex(ARCHIVE));
            assertThat(prepared.archive().readAllBytes()).isEqualTo(ARCHIVE);
        }
        received.get(5, TimeUnit.SECONDS);
        assertThat(objects.keys()).isEmpty();
    }

    private LinkedPackagePreparation preparation(long unclaimedMillis) {
        return new LinkedPackagePreparation(requests, objects, waits, queued::incrementAndGet, unclaimedMillis);
    }

    /** A poller that receives the item as a poll would deliver it, and answers on the reply route. */
    private Future<JsonNode> poller(Function<Request, Reply> answer) {
        var links = new PackagePreparationLinks(objects);
        return pollers.submit(() -> {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (System.nanoTime() < deadline) {
                List<Request> delivered = tx.execute(status -> requests.deliverUnaddressed("boot-x", 1));
                if (!delivered.isEmpty()) {
                    Request stored = delivered.getFirst();
                    var item = new Request(stored.tenantId(), null, stored.requestId(), 0, stored.deadline(),
                            new com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange(
                                    stored.exchange().method(), stored.exchange().path(), stored.exchange().headers(),
                                    links.restore(stored.requestId(), stored.exchange().path(),
                                            stored.exchange().body(), stored.deadline())));
                    Reply reply = answer.apply(item);
                    Boolean replied = tx.execute(status -> requests.reply(TENANT, stored.requestId(), "boot-x", reply));
                    assertThat(replied).isTrue();
                    assertThat(requests.find(TENANT, stored.requestId()).state()).isEqualTo(State.ANSWERED);
                    return body(item);
                }
                Thread.sleep(20);
            }
            throw new AssertionError("No package preparation was queued");
        });
    }

    private static Map<String, Object> metadata() {
        return Map.of("tenantId", TENANT, "workspaceId", "workspace", "actorKey", "a".repeat(64),
                "input", Map.of("sourceKind", "extension"));
    }

    private static JsonNode body(Request item) {
        try {
            return JSON.readTree(item.exchange().body());
        } catch (java.io.IOException invalid) {
            throw new AssertionError(invalid);
        }
    }

    private static byte[] json(Object value) {
        try {
            return JSON.writeValueAsBytes(value);
        } catch (java.io.IOException invalid) {
            throw new AssertionError(invalid);
        }
    }

    /** Object storage whose links name the key and method they allow. */
    private static final class MemoryObjects implements ToolPublicationObjectStore {
        private final Map<String, byte[]> objects = new ConcurrentHashMap<>();
        private RuntimeException putFailure;

        void failPuts(RuntimeException failure) {
            putFailure = failure;
        }

        @Override
        public void putIfAbsent(String key, byte[] bytes) {
            if (putFailure != null) {
                throw putFailure;
            }
            objects.putIfAbsent(key, bytes.clone());
        }

        @Override
        public URI presign(String key, String method, Instant expiresAt) {
            assertThat(expiresAt).isAfter(Instant.now());
            return URI.create("mem://" + method + "/" + key);
        }

        @Override
        public InputStream open(String key) {
            byte[] bytes = objects.get(key);
            if (bytes == null) {
                throw new IllegalStateException("missing " + key);
            }
            return new ByteArrayInputStream(bytes);
        }

        @Override
        public InputStream openRange(String key, long offset, long length, Runnable guard) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void deleteIfPresent(String key) {
            objects.remove(key);
        }

        @Override
        public void validateConfiguration() {
        }

        byte[] get(String url, String method) {
            return objects.get(key(url, method));
        }

        void put(String url, String method, byte[] bytes) {
            objects.put(key(url, method), bytes);
        }

        List<String> keys() {
            return List.copyOf(objects.keySet());
        }

        private static String key(String url, String method) {
            String prefix = "mem://" + method + "/";
            assertThat(url).startsWith(prefix);
            return url.substring(prefix.length());
        }
    }
}
