package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.IntFunction;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Stateless ACP SQL coordination under real InnoDB across concurrent instances:
 * exclusive initial stream leases, single prompt admission, approval
 * deduplication, and expiry sweeps without gap-lock deadlocks.
 */
class ManagedAcpStoreMySqlIT {
    private static final int THREADS = 12;
    private static final TenantContext TENANT = new TenantContext("tenant-mysql", "actor-mysql");

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private JdbcTemplate jdbc;
    private ObjectMapper mapper;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        mapper = new ObjectMapper();
    }

    @AfterEach
    void cleanUp() {
        if (database != null) {
            database.close();
        }
    }

    @Test
    @Timeout(60)
    void concurrentStreamOpenPromptReserveAndApprovalRecordAdmitExactlyOneWinner() throws Exception {
        ManagedAcpStore seed = new ManagedAcpStore(jdbc, mapper);
        String connectionId = seed.createConnection(TENANT, true);
        var control = seed.openControlStream(TENANT, connectionId, null);
        String hash = control.connection().hash();
        seed.bindSession(hash, "s1", 0L, null, 0L);

        // Concurrent retries with the same control RPC ID admit exactly one reservation; others get 409.
        List<Object> controlReserves = race(index -> new ManagedAcpStore(jdbc, mapper)
                .reserveControlPending(hash, "99", "session/load", "s1", "ws", "."));
        assertThat(controlReserves).filteredOn(ManagedAcpStore.ControlReservation.class::isInstance).hasSize(1);
        assertThat(controlReserves).filteredOn(item -> item instanceof ManagedAgentException error
                && error.getStatus() == 409).hasSize(THREADS - 1);

        // Concurrent GET /acp without Last-Event-ID assigns strictly distinct monotonic generations,
        // returns 409 only on CAS exhaustion, and leaves only the highest generation active.
        List<Object> streamOpens = race(index -> new ManagedAcpStore(jdbc, mapper)
                .openSessionStream(TENANT, connectionId, "s1", null, 0L));
        List<ManagedAcpStore.SessionAttachment> attachments = streamOpens.stream()
                .filter(ManagedAcpStore.SessionAttachment.class::isInstance)
                .map(ManagedAcpStore.SessionAttachment.class::cast)
                .toList();
        List<ManagedAgentException> streamConflicts = streamOpens.stream()
                .filter(ManagedAgentException.class::isInstance)
                .map(ManagedAgentException.class::cast)
                .toList();
        assertThat(attachments).isNotEmpty();
        assertThat(attachments.size() + streamConflicts.size()).isEqualTo(THREADS);
        assertThat(streamConflicts).allSatisfy(error -> assertThat(error.getStatus()).isEqualTo(409));
        Set<Long> generations = new HashSet<>();
        for (ManagedAcpStore.SessionAttachment attachment : attachments) {
            assertThat(generations.add(attachment.generation())).isTrue();
        }
        ManagedAcpStore.SessionAttachment activeStream = attachments.stream()
                .max(Comparator.comparingLong(ManagedAcpStore.SessionAttachment::generation))
                .orElseThrow();
        for (ManagedAcpStore.SessionAttachment attachment : attachments) {
            assertThat(seed.isSessionWriterActive(hash, "s1", attachment.generation()))
                    .isEqualTo(attachment.generation() == activeStream.generation());
        }

        // Concurrent POST session/prompt admits exactly one prompt slot; others get 409.
        List<Object> prompts = race(index -> new ManagedAcpStore(jdbc, mapper)
                .reservePrompt(hash, "s1", Integer.toString(100 + index)));
        List<String> keys = prompts.stream().filter(String.class::isInstance).map(String.class::cast).toList();
        assertThat(keys).hasSize(1);
        assertThat(prompts).filteredOn(item -> item instanceof ManagedAgentException error
                && error.getStatus() == 409).hasSize(THREADS - 1);

        // Concurrent duplicate approval replies for the same action admit exactly one response.
        String promptKey = keys.getFirst();
        seed.markPromptTracking(hash, "s1", promptKey, "turn-1");
        List<Object> approvals = race(index -> new ManagedAcpStore(jdbc, mapper)
                .tryRecordAnsweredAction(hash, "s1", promptKey, "act-1"));
        assertThat(approvals).filteredOn(Boolean.TRUE::equals).hasSize(1);
        assertThat(approvals).filteredOn(Boolean.FALSE::equals).hasSize(THREADS - 1);

        // Concurrent session/permission reservations bypass the pending session/load CONTROL gate without deadlock.
        List<Object> permissionReserves = race(index -> new ManagedAcpStore(jdbc, mapper)
                .reserveControlPending(hash, Integer.toString(300 + index), "session/permission", "s1", null, null));
        assertThat(permissionReserves).filteredOn(ManagedAcpStore.ControlReservation.class::isInstance)
                .hasSize(THREADS);

        // Concurrent SESSION-scoped event-id assignment for distinct requests admits at most one row per event id.
        var req1 = seed.reserveSessionPending(hash, "201", "session/cancel", "s1");
        assertThat(seed.completeControlRequest(req1.id(), "s1", "{}")).isTrue();
        var req2 = seed.reserveSessionPending(hash, "202", "session/cancel", "s1");
        assertThat(seed.completeControlRequest(req2.id(), "s1", "{}")).isTrue();
        assertThat(seed.assignSessionRequestEventId(hash, "s1", activeStream.generation(), req1.id(), 67L)).isTrue();
        assertThat(seed.assignSessionRequestEventId(hash, "s1", activeStream.generation(), req2.id(), 67L)).isFalse();
        assertThat(seed.assignSessionRequestEventId(hash, "s1", activeStream.generation(), req2.id(), 68L)).isTrue();

        // All advertised P2-a/P2-b _qwen/* control methods satisfy the InnoDB CHECK constraint and persist cleanly.
        var pendingLoad = controlReserves.stream()
                .filter(ManagedAcpStore.ControlReservation.class::isInstance)
                .map(ManagedAcpStore.ControlReservation.class::cast)
                .findFirst().orElseThrow();
        assertThat(seed.completeControlRequest(pendingLoad.id(), "s1", "{}")).isTrue();
        int vendorRpcId = 400;
        List<Long> vendorRowIds = new ArrayList<>();
        for (String method : ManagedAcpFrames.QWEN_VENDOR_METHODS) {
            var res = ManagedAcpStore.ASYNC_CONTROL_METHODS.contains(method)
                    ? seed.reserveAsyncControlPending(hash, Integer.toString(vendorRpcId++), method, "s1",
                            seed.databaseNowMillis() + 60_000L)
                    : seed.reserveControlPending(hash, Integer.toString(vendorRpcId++), method,
                            method.startsWith("_qwen/session/") ? "s1" : null, null, null);
            vendorRowIds.add(res.id());
            assertThat(seed.completeControlRequest(res.id(),
                    method.startsWith("_qwen/session/") ? "s1" : null, "{\"ok\":true}")).isTrue();
        }
        // Concurrent CONTROL emitted_event_id assignments on distinct rows assign strictly unique monotonic IDs.
        List<Object> assigned = race(index -> new ManagedAcpStore(jdbc, mapper)
                .assignControlRequestEventId(hash, control.generation(), vendorRowIds.get(index)));
        List<Long> assignedIds = assigned.stream().filter(Long.class::isInstance).map(Long.class::cast).toList();
        assertThat(assignedIds).hasSize(THREADS);
        assertThat(new HashSet<>(assignedIds)).hasSize(THREADS);
    }

    @Test
    @Timeout(60)
    void concurrentConnectionCreationAndSweepRunWithoutDeadlock() throws Exception {
        ManagedAcpStore seed = new ManagedAcpStore(jdbc, mapper);
        for (int index = 0; index < THREADS; index++) {
            seed.createConnection(TENANT, false);
        }
        jdbc.update("UPDATE ma_acp_connection SET expires_at = 1");
        List<Object> results = race(index -> {
            ManagedAcpStore worker = new ManagedAcpStore(jdbc, mapper);
            if (index % 2 == 0) {
                return worker.createConnection(TENANT, false);
            }
            worker.sweepExpired();
            return "swept";
        });
        assertThat(results).filteredOn(Throwable.class::isInstance).isEmpty();
        seed.sweepExpired();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_connection WHERE expires_at > 1", Long.class))
                .isEqualTo((long) (THREADS / 2));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_acp_connection WHERE expires_at = 1", Long.class))
                .isZero();
    }

    private static List<Object> race(IntFunction<Object> work) throws InterruptedException {
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(THREADS);
        List<Object> results = Collections.synchronizedList(new ArrayList<>());
        for (int index = 0; index < THREADS; index++) {
            int i = index;
            Thread.startVirtualThread(() -> {
                try {
                    start.await();
                    results.add(work.apply(i));
                } catch (Throwable error) {
                    results.add(error);
                } finally {
                    done.countDown();
                }
            });
        }
        start.countDown();
        assertThat(done.await(30, TimeUnit.SECONDS)).isTrue();
        return results;
    }
}
