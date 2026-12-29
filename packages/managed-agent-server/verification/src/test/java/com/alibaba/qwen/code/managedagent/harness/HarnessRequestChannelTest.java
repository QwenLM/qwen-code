package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessRequestStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mockingDetails;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;

class HarnessRequestChannelTest {
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final URI BASE = URI.create("http://holder-channel.invalid");
    private final ExecutorService holders = Executors.newSingleThreadExecutor();
    private final AtomicInteger queued = new AtomicInteger();
    private final AtomicReference<byte[]> polled = new AtomicReference<>();
    private JdbcTemplate jdbc;
    private TransactionTemplate tx;
    private JdbcHarnessPlacementStore placements;
    private JdbcHarnessRequestStore requests;
    private HolderWaits waits;
    private HarnessRequestChannel channel;
    private Placement owner;

    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:holder-channel-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        placements = new JdbcHarnessPlacementStore(jdbc);
        requests = new JdbcHarnessRequestStore(jdbc);
        for (String session : List.of(SESSION, "other")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                    + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, session);
        }
        placements.recordDemand(TENANT, SESSION);
        owner = tx.execute(status -> placements.claim(TENANT, SESSION,
                new Placement(TENANT, SESSION, null, null, null, 0, "ACTIVE"), "pod-a", "boot-a").placement());
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = NULL WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        liveWriter();
        waits = new HolderWaits(placements, () -> requests);
        channel = new HarnessRequestChannel("pod-a", "boot-a", placements, requests, waits, queued::incrementAndGet,
                polled::get);
    }

    @AfterEach
    void stop() {
        holders.shutdownNow();
        channel.close();
        waits.close();
    }

    @Test
    void anExchangeTravelsAsARequestItemWithoutCredentialsAndReturnsTheHolderReply() throws Exception {
        List<Request> delivered = holder(request -> new Reply(202,
                Map.of("X-Qwen-Harness-Boot-Id", "boot-a", "Content-Type", "application/json"),
                bytes("{\"accepted\":true}")));
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/load?passive=1"))
                .header("Authorization", "Bearer harness-token")
                .header("Content-Type", "application/json")
                .header("X-Qwen-Client-Id", "client-1")
                .header("X-Other", "dropped")
                .timeout(Duration.ofSeconds(5))
                .POST(HttpRequest.BodyPublishers.ofString(
                        "{\"sessionId\":\"session\",\"managedSessionStore\":{\"writerToken\":\"qwt1_secret\"}}"))
                .build();

        HttpResponse<String> response = channel.send(request, HttpResponse.BodyHandlers.ofString());

        assertThat(response.statusCode()).isEqualTo(202);
        assertThat(response.body()).isEqualTo("{\"accepted\":true}");
        assertThat(response.headers().firstValue("x-qwen-harness-boot-id")).contains("boot-a");
        assertThat(queued).hasValue(1);
        var item = delivered.getFirst();
        assertThat(item.sessionId()).isEqualTo(SESSION);
        assertThat(item.placementEpoch()).isEqualTo(owner.epoch());
        assertThat(item.exchange().method()).isEqualTo("POST");
        assertThat(item.exchange().path()).isEqualTo("/session/" + SESSION + "/load?passive=1");
        assertThat(item.exchange().headers().keySet().stream().map(name -> name.toLowerCase(Locale.ROOT))
                .collect(Collectors.toSet())).containsExactlyInAnyOrder("content-type", "x-qwen-client-id");
        var body = new ObjectMapper().readTree(item.exchange().body());
        assertThat(body.path("sessionId").asText()).isEqualTo(SESSION);
        assertThat(body.path("managedSessionStore").has("writerToken")).isFalse();
    }

    @Test
    void capabilityNegotiationQueuesOnTheSessionOfTheCallThatNeedsTheClient() throws Exception {
        var capabilities = HttpRequest.newBuilder(BASE.resolve("/capabilities"))
                .timeout(Duration.ofSeconds(5)).GET().build();
        assertThatThrownBy(() -> channel.send(capabilities, HttpResponse.BodyHandlers.ofString()))
                .isInstanceOf(IOException.class);

        List<Request> delivered = holder(request -> new Reply(200, Map.of(), bytes("{\"v\":1}")));
        HttpResponse<String> response = channel.forSession(SESSION, () -> {
            try {
                return channel.send(capabilities, HttpResponse.BodyHandlers.ofString());
            } catch (IOException | InterruptedException failure) {
                throw new IllegalStateException(failure);
            }
        });
        assertThat(response.body()).isEqualTo("{\"v\":1}");
        assertThat(delivered.getFirst().sessionId()).isEqualTo(SESSION);
        assertThat(delivered.getFirst().exchange().path()).isEqualTo("/capabilities");
        assertThat(delivered.getFirst().exchange().body()).isNull();
    }

    @Test
    void answersCapabilityNegotiationFromTheHoldersPolledDocumentWithoutARequestItem() throws Exception {
        polled.set(bytes("{\"v\":1,\"features\":[\"hosted_harness_private_v1\"]}"));
        var capabilities = HttpRequest.newBuilder(BASE.resolve("/capabilities"))
                .timeout(Duration.ofSeconds(5)).GET().build();

        HttpResponse<String> response = channel.send(capabilities, HttpResponse.BodyHandlers.ofString());

        assertThat(response.statusCode()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("{\"v\":1,\"features\":[\"hosted_harness_private_v1\"]}");
        assertThat(response.headers().firstValue("content-type")).contains("application/json");
        assertThat(queued).hasValue(0);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request", Integer.class)).isZero();
    }

    @Test
    void aQueuedNegotiationIsAnsweredByTheDocumentAPollRecordsWhileItWaits() throws Exception {
        var capabilities = HttpRequest.newBuilder(BASE.resolve("/capabilities"))
                .timeout(Duration.ofSeconds(5)).GET().build();
        var pending = channel.forSession(SESSION,
                () -> channel.sendAsync(capabilities, HttpResponse.BodyHandlers.ofString()));
        awaitItems(1);
        // The holder's poll reaches this instance and records its document, but cannot deliver the item yet.
        polled.set(bytes("{\"v\":1}"));

        HttpResponse<String> response = pending.get(2, TimeUnit.SECONDS);

        assertThat(response.statusCode()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("{\"v\":1}");
        String id = jdbc.queryForObject("SELECT request_id FROM ma_harness_request", String.class);
        assertThat(requests.find(TENANT, id).state()).isEqualTo(State.EXPIRED);
        assertThat(requests.deliver("boot-a", 32, 16L << 20, null)).isEmpty();
    }

    @Test
    void aReplyRecordedOnAnotherInstanceReachesItsCallerWithinATick() throws Exception {
        holder(request -> new Reply(204, Map.of(), null));
        var status = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/status"))
                .timeout(Duration.ofSeconds(10)).GET().build();
        long started = System.nanoTime();

        assertThat(channel.send(status, HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(204);
        // On its own the caller checks only every 5 s.
        assertThat(System.nanoTime() - started).isLessThan(TimeUnit.SECONDS.toNanos(1));
    }

    @Test
    void aReplyRecordedOnThisInstanceWakesItsCallerWithoutATick() throws Exception {
        // Without a request store, these waits' tick never reads an item, so only the local reply wakes the caller.
        try (var local = new HolderWaits(placements, () -> null)) {
            var direct = new HarnessRequestChannel("pod-a", "boot-a", placements, requests, local, () -> {},
                    () -> null);
            try {
                holders.submit(() -> {
                    while (!Thread.currentThread().isInterrupted()) {
                        for (Request request : requests.deliver("boot-a", 32, 16L << 20, null)) {
                            requests.reply(request.tenantId(), request.requestId(), "boot-a",
                                    new Reply(204, Map.of(), null));
                            local.answered(request.tenantId(), request.requestId());
                        }
                        try {
                            Thread.sleep(20);
                        } catch (InterruptedException stopped) {
                            return;
                        }
                    }
                });
                var status = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/status"))
                        .timeout(Duration.ofSeconds(10)).GET().build();
                long started = System.nanoTime();

                assertThat(direct.send(status, HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(204);
                assertThat(System.nanoTime() - started).isLessThan(TimeUnit.SECONDS.toNanos(1));
            } finally {
                direct.close();
            }
        }
    }

    @Test
    void refusesStreamsAndSessionsThisHolderDoesNotHold() {
        var stream = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/events"))
                .header("Accept", "text/event-stream").GET().build();
        assertThatThrownBy(() -> channel.send(stream, HttpResponse.BodyHandlers.ofString()))
                .isInstanceOf(IOException.class);

        placements.recordDemand(TENANT, "other");
        tx.executeWithoutResult(status -> placements.claim(TENANT, "other",
                new Placement(TENANT, "other", null, null, null, 0, "ACTIVE"), "pod-b", "boot-b"));
        var foreign = HttpRequest.newBuilder(BASE.resolve("/session/other/status")).GET().build();
        assertThatThrownBy(() -> channel.send(foreign, HttpResponse.BodyHandlers.ofString()))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request", Integer.class)).isZero();
    }

    @Test
    void anUnansweredExchangeTimesOutAsAnUnknownOutcomeAndCannotBeDeliveredAfterwards() {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/status"))
                .timeout(Duration.ofMillis(300)).GET().build();
        assertThatThrownBy(() -> channel.send(request, HttpResponse.BodyHandlers.ofString()))
                .isInstanceOf(HttpTimeoutException.class);
        String id = jdbc.queryForObject("SELECT request_id FROM ma_harness_request", String.class);
        assertThat(requests.find(TENANT, id)).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(requests.deliver("boot-a", 32, 16L << 20, null)).isEmpty();
    }

    @Test
    void aRetryCannotQueueAnEventPushAfterTheOriginalDeadline() {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/events/push"))
                .timeout(Duration.ofSeconds(10)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        long deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(1);
        channel.beforeDeadline(deadlineNanos, () -> {
            for (int attempt = 0; attempt < 2; attempt++) {
                assertThatThrownBy(() -> channel.sendAsync(request, HttpResponse.BodyHandlers.discarding()).join())
                        .hasCauseInstanceOf(HttpTimeoutException.class);
            }
            return null;
        });
        assertThat(queued).hasValue(1);
        assertThat(requests.deliver("boot-a", 32, 16L << 20, null)).isEmpty();
    }

    @Test
    void aReplyAfterTheQueuedDeadlineReachesTheCallerWhenAPollDeliveredTheItemInTime() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                .timeout(Duration.ofSeconds(2)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        var pending = channel.sendAsync(request, HttpResponse.BodyHandlers.ofString());
        awaitItems(1);
        long queuedAt = System.nanoTime();
        Thread.sleep(1_200);
        var item = requests.deliver("boot-a", 32, 16L << 20, null).getFirst();
        // Past the deadline it was queued with, inside the time its delivery restarted.
        Thread.sleep(Math.max(0, 2_600 - TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - queuedAt)));
        assertThat(requests.reply(TENANT, item.requestId(), "boot-a", new Reply(202, Map.of(), bytes("{}"))))
                .isTrue();

        assertThat(pending.get(5, TimeUnit.SECONDS).statusCode()).isEqualTo(202);
    }

    @Test
    void aLeasedExchangeKeepsItsPlaceInTheQueuePastItsTimeoutUntilAPollDeliversIt() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                .timeout(Duration.ofSeconds(1)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        var pending = channel.whileLeased(() -> true,
                () -> channel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
        awaitItems(1);
        Thread.sleep(2_500);
        assertThat(pending).isNotDone();

        List<Request> delivered = holder(item -> new Reply(202, Map.of(), bytes("{}")));
        assertThat(pending.get(5, TimeUnit.SECONDS).statusCode()).isEqualTo(202);
        assertThat(delivered).hasSize(1);
        assertThat(queued).hasValue(1);
    }

    @Test
    void aLeasedExchangeKeepsRenewingAfterAPollReturnsItToTheQueue() throws Exception {
        // The first renewal finds the item delivered; that poll's reply then never leaves, so it is returned.
        var racing = spy(requests);
        AtomicBoolean raced = new AtomicBoolean();
        doAnswer(call -> {
            if (!raced.compareAndSet(false, true)) {
                return call.callRealMethod();
            }
            List<Request> taken = requests.deliver("boot-a", 32, 16L << 20, null);
            boolean renewed = requests.extendQueued(call.getArgument(0), call.getArgument(1));
            requests.undeliver("boot-a", taken);
            return renewed;
        }).when(racing).extendQueued(anyString(), anyString());
        var racingChannel = new HarnessRequestChannel("pod-a", "boot-a", placements, racing, waits,
                queued::incrementAndGet, polled::get);
        try {
            var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                    .timeout(Duration.ofSeconds(1)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
            var pending = racingChannel.whileLeased(() -> true,
                    () -> racingChannel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
            awaitItems(1);
            Thread.sleep(2_500);
            assertThat(raced).isTrue();
            assertThat(pending).isNotDone();

            holder(item -> new Reply(202, Map.of(), bytes("{}")));
            assertThat(pending.get(5, TimeUnit.SECONDS).statusCode()).isEqualTo(202);
            assertThat(queued).hasValue(1);
        } finally {
            racingChannel.close();
        }
    }

    @Test
    void aQueuedExchangeReadsItsItemBeforeEachRenewalButNotAfterQueuingOrRenewing() throws Exception {
        var counting = spy(requests);
        var countingChannel = new HarnessRequestChannel("pod-a", "boot-a", placements, counting, waits,
                queued::incrementAndGet, polled::get);
        try {
            var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                    .timeout(Duration.ofSeconds(1)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
            var pending = countingChannel.whileLeased(() -> true,
                    () -> countingChannel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
            awaitItems(1);
            Thread.sleep(1_300);
            long renewals = calls(counting, "extendQueued");
            assertThat(renewals).isPositive();
            assertThat(calls(counting, "find")).isBetween(renewals, renewals + 1);

            holder(item -> new Reply(202, Map.of(), bytes("{}")));
            assertThat(pending.get(5, TimeUnit.SECONDS).statusCode()).isEqualTo(202);
        } finally {
            countingChannel.close();
        }
    }

    @Test
    void aWaitingCallerChecksOnItsOwnOnlyWhenNoTickCheckedItsItem() throws Exception {
        var checked = spy(requests);
        var checkedPlacements = spy(placements);
        var checkedChannel = new HarnessRequestChannel("pod-a", "boot-a", checkedPlacements, checked, waits,
                queued::incrementAndGet, polled::get);
        var failing = spy(requests);
        doThrow(new IllegalStateException("tick read failed")).when(failing).findOpen(any());
        var failingWaits = new HolderWaits(placements, () -> failing);
        var unchecked = spy(requests);
        var uncheckedPlacements = spy(placements);
        var uncheckedChannel = new HarnessRequestChannel("pod-a", "boot-a", uncheckedPlacements, unchecked,
                failingWaits, queued::incrementAndGet, polled::get);
        try {
            var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                    .timeout(Duration.ofSeconds(30)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
            var ticked = checkedChannel.whileLeased(() -> true,
                    () -> checkedChannel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
            var unticked = uncheckedChannel.whileLeased(() -> true,
                    () -> uncheckedChannel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
            awaitItems(2);
            Thread.sleep(6_000);
            // Past the 5 s safety interval, only the caller whose ticks fail has read its item and its holder.
            verify(checked, never()).find(anyString(), anyString());
            verify(checkedPlacements, never()).holder(anyString(), anyString());
            verify(unchecked).find(eq(TENANT), anyString());
            verify(uncheckedPlacements).holder(TENANT, SESSION);

            for (Request item : requests.deliver("boot-a", 32, 16L << 20, null)) {
                requests.reply(item.tenantId(), item.requestId(), "boot-a", new Reply(202, Map.of(), bytes("{}")));
                // No tick reaches the second caller, so it learns of its reply only from this instance.
                failingWaits.answered(item.tenantId(), item.requestId());
            }
            assertThat(ticked.get(5, TimeUnit.SECONDS).statusCode()).isEqualTo(202);
            assertThat(unticked.get(5, TimeUnit.SECONDS).statusCode()).isEqualTo(202);
            verify(checked).find(eq(TENANT), anyString());
        } finally {
            checkedChannel.close();
            uncheckedChannel.close();
            failingWaits.close();
        }
    }

    @Test
    void aLeasedExchangeLapsesUndeliveredOnceItsLeaseIsLost() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                .timeout(Duration.ofSeconds(1)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        AtomicBoolean leased = new AtomicBoolean(true);
        var pending = channel.whileLeased(leased::get,
                () -> channel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
        awaitItems(1);
        Thread.sleep(1_500);
        assertThat(pending).isNotDone();

        leased.set(false);
        assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(HttpTimeoutException.class);
        String id = jdbc.queryForObject("SELECT request_id FROM ma_harness_request", String.class);
        assertThat(requests.find(TENANT, id)).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(requests.deliver("boot-a", 32, 16L << 20, null)).isEmpty();
    }

    @Test
    void aLeasedExchangeEndsUndeliveredOnceItsHolderStopsBeingLive() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                .timeout(Duration.ofSeconds(1)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        var pending = channel.whileLeased(() -> true,
                () -> channel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
        awaitItems(1);
        Thread.sleep(1_500);
        assertThat(pending).isNotDone();

        // The holder died: its writer lease lapses and no poll comes, while the dispatcher still holds the lease.
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = " + ManagedSchemaTime.SQL_NOW + " - 1");
        assertThatThrownBy(() -> pending.get(2, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(HttpTimeoutException.class);
        String id = jdbc.queryForObject("SELECT request_id FROM ma_harness_request", String.class);
        assertThat(requests.find(TENANT, id)).isEqualTo(new Outcome(State.EXPIRED, false, null));
    }

    @Test
    void aLeasedExchangeEndsUndeliveredBeforeItsRenewalWindowOnceItsHolderStopsBeingLive() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                .timeout(Duration.ofSeconds(10)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        var pending = channel.whileLeased(() -> true,
                () -> channel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
        awaitItems(1);
        Thread.sleep(700);
        assertThat(pending).isNotDone();

        long lapsedAt = System.nanoTime();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = " + ManagedSchemaTime.SQL_NOW + " - 1");
        // Half-timeout renewal would not fire until 5 s; ownership-loss wakeup closes well ahead of it.
        assertThatThrownBy(() -> pending.get(3, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(HttpTimeoutException.class);
        assertThat(System.nanoTime() - lapsedAt).isLessThan(TimeUnit.SECONDS.toNanos(3));
        String id = jdbc.queryForObject("SELECT request_id FROM ma_harness_request", String.class);
        assertThat(requests.find(TENANT, id)).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(requests.deliver("boot-a", 32, 16L << 20, null)).isEmpty();
    }

    @Test
    void anExchangeDeliveredToADeadHolderEndsAtItsReplyDeadlineHoweverLateTheCallerSeesTheDelivery() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                .timeout(Duration.ofSeconds(3)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        long started = System.nanoTime();
        var pending = channel.whileLeased(() -> true,
                () -> channel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
        awaitItems(1);
        Thread.sleep(200);
        // The dead holder's poll is still open here and takes the item; the caller next reads it after 1.5 s.
        assertThat(requests.deliver("boot-a", 32, 16L << 20, null)).hasSize(1);

        assertThatThrownBy(() -> pending.get(10, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(HttpTimeoutException.class);
        assertThat(System.nanoTime() - started).isBetween(TimeUnit.MILLISECONDS.toNanos(3_100),
                TimeUnit.MILLISECONDS.toNanos(4_000));
    }

    @Test
    void aDeliveredExchangeEndsBeforeItsDeadlineOnceItsHolderStopsBeingLive() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                .timeout(Duration.ofSeconds(30)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        var pending = channel.whileLeased(() -> true,
                () -> channel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
        awaitItems(1);
        var item = requests.deliver("boot-a", 32, 16L << 20, null).getFirst();

        // While the holder's writer lease is still live, a slow holder keeps its reply window.
        Thread.sleep(700);
        assertThat(pending).isNotDone();

        long lapsedAt = System.nanoTime();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = " + ManagedSchemaTime.SQL_NOW + " - 1");
        assertThatThrownBy(() -> pending.get(3, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(HttpTimeoutException.class);
        assertThat(System.nanoTime() - lapsedAt).isLessThan(TimeUnit.SECONDS.toNanos(3));
        assertThat(requests.find(TENANT, item.requestId())).isEqualTo(new Outcome(State.EXPIRED, true, null));
        assertThat(requests.reply(TENANT, item.requestId(), "boot-a", new Reply(202, Map.of(), bytes("{}"))))
                .isFalse();
    }

    @Test
    void anUnleasedExchangeEndsBeforeItsDeadlineOnceItsHolderStopsBeingLive() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/actions/a/resolve"))
                .timeout(Duration.ofSeconds(30)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        var pending = channel.sendAsync(request, HttpResponse.BodyHandlers.ofString());
        awaitItems(1);
        Thread.sleep(700);
        assertThat(pending).isNotDone();

        jdbc.update("UPDATE ma_session_head SET writer_lease_until = " + ManagedSchemaTime.SQL_NOW + " - 1");
        assertThatThrownBy(() -> pending.get(3, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(HttpTimeoutException.class);
        String id = jdbc.queryForObject("SELECT request_id FROM ma_harness_request", String.class);
        assertThat(requests.find(TENANT, id)).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(requests.deliver("boot-a", 32, 16L << 20, null)).isEmpty();
    }

    @Test
    void aReplyThatBeatsOwnershipLossCloseStillReachesTheCaller() throws Exception {
        var racing = spy(placements);
        AtomicReference<String> requestId = new AtomicReference<>();
        AtomicBoolean raced = new AtomicBoolean();
        doAnswer(call -> {
            var holder = (Holder) call.callRealMethod();
            if (!holder.live() && raced.compareAndSet(false, true)) {
                requests.reply(TENANT, requestId.get(), "boot-a", new Reply(202, Map.of(), bytes("{\"ok\":true}")));
            }
            return holder;
        }).when(racing).holder(TENANT, SESSION);
        var racingChannel = new HarnessRequestChannel("pod-a", "boot-a", racing, requests, waits,
                queued::incrementAndGet, polled::get);
        try {
            var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/prompt"))
                    .timeout(Duration.ofSeconds(30)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
            var pending = racingChannel.sendAsync(request, HttpResponse.BodyHandlers.ofString());
            awaitItems(1);
            requestId.set(requests.deliver("boot-a", 32, 16L << 20, null).getFirst().requestId());

            jdbc.update("UPDATE ma_session_head SET writer_lease_until = " + ManagedSchemaTime.SQL_NOW + " - 1");
            HttpResponse<String> response = pending.get(3, TimeUnit.SECONDS);
            assertThat(raced).isTrue();
            assertThat(response.statusCode()).isEqualTo(202);
            assertThat(response.body()).isEqualTo("{\"ok\":true}");
        } finally {
            racingChannel.close();
        }
    }

    @Test
    void anEventPushStillEndsAtItsDispatchDeadlineAfterADelivery() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/events/push"))
                .timeout(Duration.ofSeconds(10)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        long started = System.nanoTime();
        var pending = channel.beforeDeadline(started + TimeUnit.SECONDS.toNanos(1),
                () -> channel.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
        awaitItems(1);
        Thread.sleep(500);
        assertThat(requests.deliver("boot-a", 32, 16L << 20, null)).hasSize(1);

        assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(HttpTimeoutException.class);
        assertThat(System.nanoTime() - started).isLessThan(TimeUnit.MILLISECONDS.toNanos(1_400));
    }

    @Test
    void aTakeoverAnswersPlacementChangedBeforeDeliveryAndAnUnknownOutcomeAfterIt() throws Exception {
        var request = HttpRequest.newBuilder(BASE.resolve("/session/" + SESSION + "/actions/a/resolve"))
                .timeout(Duration.ofSeconds(10)).POST(HttpRequest.BodyPublishers.ofString("{}")).build();
        var undelivered = channel.sendAsync(request, HttpResponse.BodyHandlers.ofString());
        awaitItems(1);
        var successor = tx.execute(status -> {
            jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?",
                    TENANT, SESSION);
            return placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b").placement();
        });
        assertThatThrownBy(() -> undelivered.get(5, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                .cause().isInstanceOf(ManagedAgentException.class).extracting("code")
                .isEqualTo("harness_placement_changed");

        var later = new HarnessRequestChannel("pod-b", "boot-b", placements, requests, waits, () -> {}, () -> null);
        try {
            List<Request> delivered = new CopyOnWriteArrayList<>();
            holders.submit(() -> {
                while (delivered.isEmpty() && !Thread.currentThread().isInterrupted()) {
                    delivered.addAll(requests.deliver("boot-b", 32, 16L << 20, null));
                }
            });
            var pending = later.sendAsync(request, HttpResponse.BodyHandlers.ofString());
            while (delivered.isEmpty()) {
                Thread.sleep(20);
            }
            tx.executeWithoutResult(status -> {
                jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1"
                        + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
                placements.claim(TENANT, SESSION, successor, "pod-a", "boot-c");
            });
            assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class)
                    .cause().isInstanceOf(HttpTimeoutException.class);
        } finally {
            later.close();
        }
    }

    /** A holder that receives this channel's items through the store and answers each with the given reply. */
    private List<Request> holder(Function<Request, Reply> answer) {
        List<Request> delivered = new CopyOnWriteArrayList<>();
        holders.submit(() -> {
            while (!Thread.currentThread().isInterrupted()) {
                for (Request request : requests.deliver("boot-a", 32, 16L << 20, null)) {
                    delivered.add(request);
                    requests.reply(request.tenantId(), request.requestId(), "boot-a", answer.apply(request));
                }
                try {
                    Thread.sleep(20);
                } catch (InterruptedException stopped) {
                    return;
                }
            }
        });
        return delivered;
    }

    /** Gives the Session's holder the writer lease that keeps it live, as a resident Harness renews it. */
    private void liveWriter() {
        jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind, state,"
                + " writer_generation, writer_id, writer_lease_until, journal_revision, committed_sequence,"
                + " activation_epoch, compacted_through_revision, gmt_create, gmt_modified) VALUES"
                + " (?, ?, ?, 'MANAGED_SESSION', 'ACTIVE', 1, 'boot-a', " + ManagedSchemaTime.SQL_NOW + " + 60000,"
                + " 1, 1, 0, 0, 0, 0)", TENANT, SESSION, SESSION);
    }

    private void awaitItems(int count) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request", Integer.class) < count) {
            assertThat(System.nanoTime()).isLessThan(deadline);
            Thread.sleep(20);
        }
    }

    private static long calls(Object spy, String method) {
        return mockingDetails(spy).getInvocations().stream()
                .filter(call -> call.getMethod().getName().equals(method)).count();
    }

    private static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }
}
