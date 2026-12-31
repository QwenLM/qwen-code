package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.dao.TransientDataAccessResourceException;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.atLeast;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class HarnessCoordinatorProvisioningTest {
    @Test
    void preparationCompletesBeforeTheOriginalTurnLoadsAndSubmitsOnce() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.start();
            fixture.awaitPreparation();

            assertThat(fixture.drive.get().isDone()).isFalse();
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.current.retryCount()).isZero();
            fixture.warming.complete(null);
            fixture.join();

            var order = inOrder(fixture.warmer, fixture.harness);
            order.verify(fixture.warmer).warm("session");
            order.verify(fixture.harness).createOrLoad("tenant", "session", false);
            order.verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            verify(fixture.store).recordAdmissionHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq("epoch"), eq(0L), eq(AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + "boot"),
                    any(Duration.class));
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void readinessPublicationCompletesBeforeLoad() throws Exception {
        CountDownLatch publishing = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            doAnswer(invocation -> {
                publishing.countDown();
                assertTrue(release.await(3, TimeUnit.SECONDS));
                return null;
            }).when(fixture.store).appendPublicEventIfAbsent(eq("tenant"), eq("session"), eq("turn"),
                    eq("environment.ready"), any(), eq(false), anyString());
            try {
                fixture.start();
                fixture.awaitPreparation();
                Future<?> completion = fixture.threads.submit(() -> fixture.warming.complete(null));
                assertTrue(publishing.await(1, TimeUnit.SECONDS));

                fixture.verifyNoLoadOrRetry();
                assertThat(fixture.drive.get().isDone()).isFalse();
                release.countDown();
                completion.get(3, TimeUnit.SECONDS);
                fixture.join();

                verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
                assertThat(fixture.failureCode).isNull();
            } finally {
                release.countDown();
            }
        }
    }

    @Test
    void cancellationWhilePreparingDoesNotCancelSharedWarmOrLoadAfterLateCompletion() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.start();
            fixture.awaitPreparation();
            fixture.current = turn(0, false, "CANCELLING", null);
            fixture.join();

            verify(fixture.store).cancelBeforeAdmission(eq("tenant"), eq("session"), eq("turn"), anyString());
            assertThat(fixture.warming.isDone()).isFalse();
            fixture.warming.complete(null);
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.warming.isCancelled()).isFalse();
        }
    }

    @Test
    void cancellationDuringRetryBackoffDoesNotStartAnotherWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false, Duration.ofSeconds(4))) {
            fixture.warming.completeExceptionally(new RuntimeBrokerException(503,
                    "any_retryable_broker_error", "Try again", true));
            AtomicInteger reads = new AtomicInteger();
            CountDownLatch backoffEntered = new CountDownLatch(1);
            when(fixture.store.findTurn("tenant", "session", "turn")).thenAnswer(invocation -> {
                if (reads.incrementAndGet() == 2) {
                    backoffEntered.countDown();
                }
                return Optional.ofNullable(fixture.row());
            });
            fixture.start();
            assertTrue(backoffEntered.await(1, TimeUnit.SECONDS));
            fixture.current = turn(0, false, "CANCELLING", null);
            fixture.join();

            verify(fixture.store).cancelBeforeAdmission(eq("tenant"), eq("session"), eq("turn"), anyString());
            verify(fixture.warmer).warm("session");
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.warming.isCancelled()).isFalse();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"CANCELLED", "COMPLETED", "missing"})
    void aTurnSettledElsewhereDoesNotLoadAfterPreparation(String status) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.start();
            fixture.awaitPreparation();
            fixture.current = "missing".equals(status) ? null : turn(0, false, status, null);
            fixture.warming.complete(null);
            fixture.join();

            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void preparationTimeoutDoesNotMutateTheSharedWarmFuture() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(30), false)) {
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
            assertThat(fixture.warming.isDone()).isFalse();
            fixture.warming.complete(null);
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.warming.isCancelled()).isFalse();
        }
    }

    @Test
    void aLostDispatchLeasePreventsLoadWithoutCancellingSharedWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), true)) {
            fixture.start();
            fixture.awaitPreparation();
            fixture.leaseOwned.set(false);
            assertTrue(fixture.leaseLossObserved.await(1, TimeUnit.SECONDS));
            fixture.join();

            verify(fixture.harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(), any());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void aFailedRenewalOfALiveDispatchLeaseDoesNotEndTheDrive() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), true)) {
            CountDownLatch renewedAgain = new CountDownLatch(1);
            when(fixture.store.renewTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                    .thenThrow(new TransientDataAccessResourceException("database unavailable"))
                    .thenAnswer(invocation -> {
                        renewedAgain.countDown();
                        return true;
                    });
            fixture.start();
            fixture.awaitPreparation();
            assertTrue(renewedAgain.await(2, TimeUnit.SECONDS));
            fixture.warming.complete(null);
            fixture.join();

            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            verify(fixture.store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                    anyString(), anyLong(), anyBoolean());
            assertThat(fixture.failureCode).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aChangedOrExpiredDispatchLeaseStopsTheWaitBeforeWarmCompletes(boolean expired) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.start();
            fixture.awaitPreparation();
            if (expired) {
                fixture.leaseUntil = 0L;
            } else {
                fixture.currentOwner = "another-owner";
            }
            fixture.join();

            assertThat(fixture.warming.isDone()).isFalse();
            fixture.warming.complete(null);
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void preparationFailureTerminatesBeforeLoad(boolean brokerFailure) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.warming.completeExceptionally(brokerFailure
                    ? new CompletionException(new RuntimeBrokerException(503, "runtime_broker_provision_failed",
                            "Provisioning failed", false))
                    : new IllegalStateException("Unexpected warm failure"));
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo(brokerFailure
                    ? "runtime_broker_provision_failed" : "runtime_warm_failed");
            fixture.verifyNoLoadOrRetry();
        }
    }

    @Test
    void retryableBrokerFailureRetriesPreparationThenSubmitsWithoutATurnRetry() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            when(fixture.warmer.warm("session")).thenReturn(CompletableFuture.failedFuture(
                    new RuntimeBrokerException(503, "any_retryable_broker_error", "Try again", true)), fixture.warming);
            fixture.start();
            fixture.awaitPreparation();

            verify(fixture.warmer, times(2)).warm("session");
            fixture.verifyNoLoadOrRetry();
            fixture.warming.complete(null);
            fixture.join();

            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(fixture.current.retryCount()).isZero();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void repeatedRetryableBrokerFailuresShareOnePreparationTimeout() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(30), false)) {
            fixture.warming.completeExceptionally(new RuntimeBrokerException(503,
                    "any_retryable_broker_error", "Still unavailable", true));
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
            fixture.verifyNoLoadOrRetry();
            assertThat(fixture.current.retryCount()).isZero();
        }
    }

    @Test
    void disabledWarmerLoadsImmediately() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            when(fixture.warmer.isEnabled()).thenReturn(false);
            fixture.start();
            fixture.join();

            verify(fixture.warmer, never()).warm(anyString());
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void unboundTextSessionsSkipRuntimeWarmAndProvisioningEvents(boolean workspaceFilesAvailable) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.session = new SessionRecord("tenant", "session", "qwen-code", null,
                    "ACTIVE", null, null, 0, 0, 1, 1, null, 1);
            when(fixture.harness.isWorkspaceFilesAvailable()).thenReturn(workspaceFilesAvailable);
            fixture.start();
            fixture.join();

            verify(fixture.warmer, never()).warm(anyString());
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.provisioning"), any(), anyBoolean(), anyString());
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.ready"), any(), anyBoolean(), anyString());
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void submittedUnboundTextTurnsSkipRuntimeWarmDuringRecovery() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(0, true, "RUNNING", "epoch");
            fixture.session = new SessionRecord("tenant", "session", "qwen-code", null,
                    "ACTIVE", "boot", "epoch", 0, 0, 1, 1, null, 1);
            fixture.start();
            fixture.join();

            verify(fixture.warmer, never()).warm(anyString());
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.provisioning"), any(), anyBoolean(), anyString());
            verify(fixture.harness).recoverManagedRuntime("tenant", "session", false);
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(), any());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void submittedTurnsRecoverWithoutWaitingForOptionalWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(0, true, "RUNNING", "epoch");
            fixture.session = workspaceSession("boot");
            fixture.start();
            fixture.join();

            verify(fixture.warmer).warm("session");
            verify(fixture.harness).recoverManagedRuntime("tenant", "session", false);
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(), any());
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void warmAttachedWorkspaceSessionSkipsBlockingPreparationAndDuplicateEvents() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.session = workspaceSession("boot");
            when(fixture.warmer.isWarm("session")).thenReturn(true);
            fixture.start();
            fixture.join();

            verify(fixture.warmer, never()).warm(anyString());
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.provisioning"), any(), anyBoolean(), anyString());
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.ready"), any(), anyBoolean(), anyString());
            verify(fixture.harness).recoverManagedRuntime("tenant", "session", false);
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void submittedTurnOnWarmAttachedSessionStillPreparesSynchronously() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(0, true, "RUNNING", "epoch");
            fixture.session = workspaceSession("boot");
            when(fixture.warmer.isWarm("session")).thenReturn(true);
            fixture.start();
            fixture.join();

            verify(fixture.warmer).warm("session");
            verify(fixture.store).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.provisioning"), any(), anyBoolean(), anyString());
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void coldWorkspaceSessionStillPreparesEvenIfWarmerReportsWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            when(fixture.warmer.isWarm("session")).thenReturn(true);
            fixture.start();
            fixture.awaitPreparation();
            fixture.verifyNoLoadOrRetry();
            fixture.warming.complete(null);
            fixture.join();

            verify(fixture.warmer).warm("session");
            verify(fixture.harness).createOrLoad("tenant", "session", false);
            assertThat(fixture.failureCode).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"workspace_unavailable", "workspace_runtime_unavailable", "managed_session_open_failed"})
    void exhaustedPreparedLoadWindowPreservesTheLoadRefusalCode(String code) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(300), false, Duration.ofMillis(20))) {
            fixture.warming.complete(null);
            fixture.refusal = readinessRefusal(code);
            for (int attempt = 0; attempt < 3; attempt++) {
                fixture.start();
                fixture.join();
            }

            assertThat(fixture.failureCode).isEqualTo(code);
            assertThat(fixture.current.retryCount()).isEqualTo(2);
            assertThat(fixture.current.budgetExemptFailures()).isZero();
            verify(fixture.store, times(2)).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(false));
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(), any());
        }
    }

    private static RuntimeException readinessRefusal(String code) {
        return "workspace_unavailable".equals(code)
                ? new HarnessHttpFailure("Unavailable", null, 409, "{}", Map.of("code", code))
                : new HarnessSessionRefusedFailure("Unavailable", null, 503, code,
                        "managed_session_open_failed".equals(code) ? "tenant_guard_contended" : null);
    }

    @ParameterizedTest
    @ValueSource(strings = {"workspace_unavailable", "workspace_runtime_unavailable", "managed_session_open_failed"})
    void preparedLoadCanRecoverAfterFiveChargedRetries(String code) throws Exception {
        Duration loadTimeout = Duration.ofSeconds(5);
        try (Fixture fixture = new Fixture(loadTimeout, false, Duration.ofMillis(200), 5)) {
            fixture.warming.complete(null);
            // By the sixth (decision) drive, five daemon-side refusals plus
            // backoff have outlasted several load timeouts at shipped
            // defaults. The wait must still grant a fresh window from the
            // first classified refusal and reload after a realistic initial
            // delay, not a 32 s one seeded from the lifetime retry count.
            AtomicInteger loads = new AtomicInteger();
            when(fixture.harness.createOrLoad("tenant", "session", false)).thenAnswer(call -> {
                if (loads.incrementAndGet() <= 6) {
                    throw readinessRefusal(code);
                }
                return fixture.load();
            });
            for (int drive = 0; drive <= 5; drive++) {
                fixture.start();
                fixture.join();
            }
            assertThat(fixture.failureCode).isNull();
            assertThat(loads.get()).isEqualTo(7);
            verify(fixture.store, times(5)).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(false));
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
        }
    }

    @Test
    void unclassifiedOpenFailureStillStopsAtTheOrdinaryBudget() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(2, false, "RUNNING", null);
            fixture.warming.complete(null);
            fixture.refusal = new HarnessSessionRefusedFailure("Writer fenced", null, 503, "managed_session_open_failed");
            fixture.start();
            fixture.join();
            verify(fixture.harness).createOrLoad("tenant", "session", false);
            assertThat(fixture.failureCode).isEqualTo("managed_session_open_failed");
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void preparedLoadWaitStopsOnCancellationOrLeaseLoss(boolean cancel) throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(2, false, "RUNNING", null);
            fixture.warming.complete(null);
            when(fixture.harness.createOrLoad("tenant", "session", false)).thenAnswer(call -> {
                if (cancel) {
                    fixture.current = turn(2, false, "CANCELLING", null);
                } else {
                    fixture.currentOwner = "replacement";
                }
                throw readinessRefusal("managed_session_open_failed");
            });
            fixture.start();
            fixture.join();
            verify(fixture.harness).createOrLoad("tenant", "session", false);
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(), any());
            verify(fixture.store, times(cancel ? 1 : 0)).cancelBeforeAdmission(eq("tenant"), eq("session"),
                    eq("turn"), anyString());
            assertThat(fixture.failureCode).isNull();
        }
    }

    private static HarnessHttpFailure heldElsewhere() {
        return new HarnessHttpFailure("Held", null, 409, "{}", Map.of("code", "hosted_session_already_attached"));
    }

    @Test
    void firstTurnWaitsForAnotherReplicaToFinishOpeningTheSession() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false, Duration.ofSeconds(30))) {
            fixture.warming.complete(null);
            AtomicInteger opens = new AtomicInteger();
            when(fixture.harness.createOrLoad("tenant", "session", false)).thenAnswer(call -> {
                if (opens.incrementAndGet() <= 2) {
                    throw heldElsewhere();
                }
                return fixture.load();
            });
            fixture.start();
            fixture.join();
            assertThat(opens.get()).isEqualTo(3);
            verify(fixture.store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                    anyString(), anyLong(), anyBoolean());
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(fixture.failureCode).isNull();
        }
    }

    @Test
    void anOpenThatOutlastsTheWaitIsChargedOnce() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(300), false)) {
            fixture.warming.complete(null);
            fixture.refusal = heldElsewhere();
            fixture.start();
            fixture.join();
            verify(fixture.harness, times(2)).createOrLoad("tenant", "session", false);
            verify(fixture.store).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(false));
            verify(fixture.store, never()).markSubmissionAttempted(anyString(), anyString(), anyString(), anyString());
        }
    }

    @Test
    void cancellationEndsTheWaitForAnotherReplicasOpen() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.warming.complete(null);
            when(fixture.harness.createOrLoad("tenant", "session", false)).thenAnswer(call -> {
                fixture.current = turn(0, false, "CANCELLING", null);
                throw heldElsewhere();
            });
            fixture.start();
            fixture.join();
            verify(fixture.harness).createOrLoad("tenant", "session", false);
            verify(fixture.store).cancelBeforeAdmission(eq("tenant"), eq("session"), eq("turn"), anyString());
        }
    }

    @Test
    void repeatedContentionExhaustsTheWaitWindowWithTheOriginalCode() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(300), false, Duration.ofMillis(2))) {
            fixture.current = turn(2, false, "RUNNING", null);
            fixture.warming.complete(null);
            fixture.refusal = readinessRefusal("managed_session_open_failed");
            fixture.start();
            fixture.join();
            verify(fixture.harness, atLeast(2)).createOrLoad("tenant", "session", false);
            verify(fixture.store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                    anyString(), anyLong(), anyBoolean());
            assertThat(fixture.failureCode).isEqualTo("managed_session_open_failed");
        }
    }

    @Test
    void readinessRefusalOnSubmittedTurnUsesPostAdmissionRetries() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(2, true, "RUNNING", "epoch");
            fixture.session = workspaceSession("boot");
            fixture.refusal = readinessRefusal("managed_session_open_failed");
            fixture.start();
            fixture.join();
            verify(fixture.harness).recoverManagedRuntime("tenant", "session", false);
            verify(fixture.store).scheduleTurnRetry(eq("tenant"), eq("session"), eq("turn"),
                    anyString(), anyLong(), eq(false));
            verify(fixture.harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(), any());
            assertThat(fixture.failureCode).isNull();
        }
    }

    // P5.6 barrier matrix (1): no demand recorded yet while warm is blocked must report preparation timeout.
    @Test
    void noDemandYetWithBlockedWarmFailsWithPreparationTimeout() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(30), false)) {
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis() - 150_000);
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(null);
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
            assertThat(fixture.warming.isDone()).isFalse();
            fixture.verifyNoLoadOrRetry();
        }
    }

    // P5.6 barrier matrix (2a): demand registered late and still within its own window must not misclassify.
    @Test
    void lateRegisteredDemandStillWithinItsWindowFailsWithPreparationTimeout() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(30), false)) {
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis() - 150_000);
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(10_000L);
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
            assertThat(fixture.warming.isDone()).isFalse();
            fixture.verifyNoLoadOrRetry();
        }
    }

    // P5.6 barrier matrix (2b): late demand within its window still proceeds once warm completes.
    @Test
    void lateRegisteredDemandStillWithinItsWindowProceedsWhenWarmCompletes() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis() - 150_000);
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(10_000L);
            fixture.start();
            fixture.awaitPreparation();
            fixture.warming.complete(null);
            fixture.join();

            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(fixture.failureCode).isNull();
        }
    }

    // P5.6 barrier matrix (3a): live holder suppresses unclaimed demand, so blocked warm reports preparation timeout.
    @Test
    void liveHolderWithBlockedWarmFailsWithPreparationTimeout() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(30), false)) {
            fixture.session = workspaceSession("boot");
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis() - 150_000);
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(null);
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
            assertThat(fixture.warming.isDone()).isFalse();
            fixture.verifyNoLoadOrRetry();
        }
    }

    // P5.6 barrier matrix (3b): a holder claiming mid-warm before the claim deadline prevents capacity failure.
    @Test
    void holderClaimingMidWarmPreventsCapacityFailure() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis() - 200_000);
            AtomicReference<Long> demandAge = new AtomicReference<>(119_950L);
            CountDownLatch recheckedAfterClaim = new CountDownLatch(1);
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenAnswer(invocation -> {
                Long age = demandAge.get();
                if (age == null) {
                    recheckedAfterClaim.countDown();
                }
                return age;
            });
            fixture.start();
            fixture.awaitPreparation();
            demandAge.set(null);
            assertTrue(recheckedAfterClaim.await(1, TimeUnit.SECONDS));
            assertThat(fixture.drive.get().isDone()).isFalse();
            fixture.warming.complete(null);
            fixture.join();

            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(fixture.failureCode).isNull();
        }
    }

    // P5.6 barrier matrix (4a): actual unclaimed demand deadline fails promptly while warm stays blocked.
    @Test
    void unclaimedDemandDeadlineDuringBlockedWarmFailsWithCapacityUnavailable() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis() - 200_000);
            AtomicReference<Long> demandAge = new AtomicReference<>(119_950L);
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenAnswer(invocation -> demandAge.get());
            long started = System.nanoTime();
            fixture.start();
            fixture.awaitPreparation();
            demandAge.set(120_000L);
            fixture.join();

            assertThat(Duration.ofNanos(System.nanoTime() - started)).isLessThan(Duration.ofSeconds(2));
            assertThat(fixture.failureCode).isEqualTo("hosted_harness_capacity_unavailable");
            assertThat(fixture.warming.isDone()).isFalse();
            assertThat(fixture.warming.isCancelled()).isFalse();
            fixture.verifyNoLoadOrRetry();
        }
    }

    // P5.6 barrier matrix (4b): Turn cancellation wins over capacity failure when rechecked at the claim deadline.
    @Test
    void cancellationAtClaimDeadlineCancelsBeforeCapacityFailure() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            long createdAt = System.currentTimeMillis() - 200_000;
            fixture.current = turn(0, false, "RUNNING", null, createdAt);
            AtomicReference<Long> demandAge = new AtomicReference<>(119_950L);
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenAnswer(invocation -> demandAge.get());
            fixture.start();
            fixture.awaitPreparation();
            fixture.current = turn(0, false, "CANCELLING", null, createdAt);
            demandAge.set(120_000L);
            fixture.join();

            verify(fixture.store).cancelBeforeAdmission(eq("tenant"), eq("session"), eq("turn"), anyString());
            assertThat(fixture.failureCode).isNull();
            fixture.verifyNoLoadOrRetry();
        }
    }

    // P5.6 barrier matrix (4c): lost Turn ownership stops the drive instead of reporting capacity failure.
    @Test
    void lostOwnershipAtClaimDeadlineStopsBeforeCapacityFailure() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false)) {
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis() - 200_000);
            AtomicReference<Long> demandAge = new AtomicReference<>(119_950L);
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenAnswer(invocation -> demandAge.get());
            fixture.start();
            fixture.awaitPreparation();
            fixture.currentOwner = "another-owner";
            demandAge.set(120_000L);
            fixture.join();

            assertThat(fixture.failureCode).isNull();
            fixture.verifyNoLoadOrRetry();
        }
    }

    // P5.6 barrier matrix (4d): unclaimed demand expiring during retryable warm backoff fails without another warm.
    @Test
    void unclaimedDemandDeadlineDuringRetryBackoffFailsWithoutAnotherWarm() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofSeconds(5), false, Duration.ofSeconds(4))) {
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis() - 200_000);
            fixture.warming.completeExceptionally(new RuntimeBrokerException(503,
                    "any_retryable_broker_error", "Try again", true));
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(119_950L, 120_000L);
            long started = System.nanoTime();
            fixture.start();
            fixture.join();

            assertThat(Duration.ofNanos(System.nanoTime() - started)).isLessThan(Duration.ofSeconds(2));
            assertThat(fixture.failureCode).isEqualTo("hosted_harness_capacity_unavailable");
            verify(fixture.warmer).warm("session");
            fixture.verifyNoLoadOrRetry();
        }
    }

    // P5.6 barrier matrix (5): stale demand left by an earlier failed Turn does not shorten a new Turn's wait.
    @Test
    void staleDemandFromEarlierTurnDoesNotShortenNewTurnsPreparationWait() throws Exception {
        try (Fixture fixture = new Fixture(Duration.ofMillis(30), false)) {
            fixture.current = turn(0, false, "RUNNING", null, System.currentTimeMillis());
            when(fixture.harness.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(500_000L);
            fixture.start();
            fixture.join();

            assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
            assertThat(fixture.warming.isDone()).isFalse();
            fixture.verifyNoLoadOrRetry();
        }
    }

    @Test
    void placementDrainRetryDelayBacksOffWithinJitterBoundsAndCapsAtRetryInitialDelay() throws Exception {
        try (Fixture defaultDelay = new Fixture(Duration.ofSeconds(10), false, Duration.ofSeconds(1));
                Fixture fastDelay = new Fixture(Duration.ofSeconds(10), false, Duration.ofMillis(40))) {
            long[][] expectedDefaultMs = {
                {75, 100},
                {150, 200},
                {300, 400},
                {600, 800},
                {750, 1000},
                {750, 1000}
            };
            int[] retryCounts = {0, 1, 2, 3, 4, 10};
            for (int index = 0; index < retryCounts.length; index++) {
                long minNanos = TimeUnit.MILLISECONDS.toNanos(expectedDefaultMs[index][0]);
                long maxNanos = TimeUnit.MILLISECONDS.toNanos(expectedDefaultMs[index][1]);
                for (int sample = 0; sample < 20; sample++) {
                    long actual = defaultDelay.coordinator.placementDrainRetryDelayNanos(retryCounts[index]);
                    assertThat(actual).isBetween(minNanos, maxNanos);
                }
            }
            for (int retryCount : new int[] {0, 3}) {
                for (int sample = 0; sample < 20; sample++) {
                    long actual = fastDelay.coordinator.placementDrainRetryDelayNanos(retryCount);
                    assertThat(actual).isBetween(
                            TimeUnit.MILLISECONDS.toNanos(30),
                            TimeUnit.MILLISECONDS.toNanos(40));
                }
            }
        }
    }

    @Test
    void overlappedHealthyCloseWaitsWithinPreparationDeadlineAndStartsFirstTurn() throws Exception {
        try (OverlapBroker broker = new OverlapBroker();
                Fixture fixture = new Fixture(Duration.ofSeconds(10), false, Duration.ofSeconds(4))) {
            RuntimeBindingRecord sibling = broker.warmReady("sibling");
            RuntimeBindingRecord closing = broker.warmReady("closing");
            CountDownLatch overlapHit = new CountDownLatch(1);
            when(fixture.warmer.warm("session")).thenAnswer(invocation -> broker.warm("session")
                    .whenComplete((ignored, error) -> {
                        if (error != null && HarnessCoordinator.isRetryablePlacementDrain(error)) {
                            overlapHit.countDown();
                        }
                    }));
            AtomicInteger turnReads = new AtomicInteger();
            CountDownLatch retryBackoffEntered = new CountDownLatch(1);
            when(fixture.store.findTurn("tenant", "session", "turn")).thenAnswer(invocation -> {
                if (turnReads.incrementAndGet() >= 2) {
                    retryBackoffEntered.countDown();
                }
                return Optional.ofNullable(fixture.row());
            });

            CompletableFuture<RuntimeDrainReceipt> stop = new CompletableFuture<>();
            broker.stopGate.set(stop);
            broker.service.requestHarnessDrain("tenant", "closing");
            CompletableFuture<Void> close = broker.service.drainHarnessSession("tenant", "closing").toCompletableFuture();
            assertThat(broker.bindings.findById(closing.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.DRAINING);

            // Separate Workspace control warms immediately while closing is still draining.
            assertThat(broker.service.warm("separate").toCompletableFuture().get(2, TimeUnit.SECONDS).getState())
                    .isEqualTo(RuntimeBindingRecord.State.READY);

            fixture.start();
            assertTrue(overlapHit.await(2, TimeUnit.SECONDS));
            assertTrue(retryBackoffEntered.await(2, TimeUnit.SECONDS));
            fixture.verifyNoLoadOrRetry();
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.failed"), any(), anyBoolean(), anyString());
            assertThat(broker.bindings.findByHarnessSession("tenant", "session", null, 10)).isEmpty();

            long releasedAt = System.nanoTime();
            stop.complete(broker.receipt(closing));
            close.get(2, TimeUnit.SECONDS);
            fixture.join();

            // RetryInitialDelay is 4s; recovering under 1.5s pins the fast initial drain retry pace.
            assertThat(Duration.ofNanos(System.nanoTime() - releasedAt)).isLessThan(Duration.ofMillis(1500));
            assertThat(fixture.failureCode).isNull();
            assertThat(fixture.current.retryCount()).isZero();
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.failed"), any(), anyBoolean(), anyString());
            verify(fixture.store).appendPublicEventIfAbsent(eq("tenant"), eq("session"), eq("turn"),
                    eq("environment.ready"), any(), eq(false), eq("runtime:ready:turn"));
            verify(fixture.harness).createOrLoad("tenant", "session", false);
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(broker.bindings.findById(closing.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.RELEASED);
            assertThat(broker.bindings.findById(sibling.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.READY);
            assertThat(broker.bindings.findByHarnessSession("tenant", "session", null, 10))
                    .singleElement()
                    .extracting(RuntimeBindingRecord::getState)
                    .isEqualTo(RuntimeBindingRecord.State.READY);
        }
    }

    @Test
    void overlappedCloseClaimReleasedHandoffWaitsAndSucceedsAfterReplacementDrain() throws Exception {
        try (OverlapBroker broker = new OverlapBroker();
                Fixture fixture = new Fixture(Duration.ofSeconds(10), false, Duration.ofSeconds(4))) {
            RuntimeBindingRecord closing = broker.warmReady("closing");
            CompletableFuture<RuntimeDrainReceipt> stalledStop = new CompletableFuture<>();
            broker.stopGate.set(stalledStop);
            try (RuntimeBrokerService stalledDrainer = broker.newBroker("stalled-drainer", Duration.ofMillis(300))) {
                stalledDrainer.requestHarnessDrain("tenant", "closing");
                ExecutionException timeout = assertThrows(ExecutionException.class,
                        () -> stalledDrainer.drainHarnessSession("tenant", "closing")
                                .toCompletableFuture().get(5, TimeUnit.SECONDS));
                assertThat(timeout.getCause())
                        .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                            assertThat(error.getCode()).isEqualTo("runtime_broker_reconcile_timeout");
                            assertThat(error.isRetryable()).isTrue();
                        });
            }
            RuntimeBindingRecord handoff = broker.bindings.findById(closing.getBindingId());
            assertThat(handoff.getState()).isEqualTo(RuntimeBindingRecord.State.DRAINING);
            assertThat(handoff.isDrainRequested()).isTrue();
            assertThat(handoff.getOperationOwner()).isNull();
            assertThat(handoff.getOperationLeaseUntil()).isNull();
            assertThat(handoff.getDrainReceipt()).isNull();

            CountDownLatch overlapHit = new CountDownLatch(1);
            when(fixture.warmer.warm("session")).thenAnswer(invocation -> broker.warm("session")
                    .whenComplete((ignored, error) -> {
                        if (error != null && HarnessCoordinator.isRetryablePlacementDrain(error)) {
                            overlapHit.countDown();
                        }
                    }));
            AtomicInteger turnReads = new AtomicInteger();
            CountDownLatch retryBackoffEntered = new CountDownLatch(1);
            when(fixture.store.findTurn("tenant", "session", "turn")).thenAnswer(invocation -> {
                if (turnReads.incrementAndGet() >= 2) {
                    retryBackoffEntered.countDown();
                }
                return Optional.ofNullable(fixture.row());
            });

            fixture.start();
            assertTrue(overlapHit.await(2, TimeUnit.SECONDS));
            assertTrue(retryBackoffEntered.await(2, TimeUnit.SECONDS));
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.failed"), any(), anyBoolean(), anyString());
            assertThat(broker.bindings.findByHarnessSession("tenant", "session", null, 10)).isEmpty();

            broker.stopGate.set(null);
            long releasedAt = System.nanoTime();
            broker.service.drainHarnessSession("tenant", "closing").toCompletableFuture().get(5, TimeUnit.SECONDS);
            fixture.join();

            assertThat(Duration.ofNanos(System.nanoTime() - releasedAt)).isLessThan(Duration.ofMillis(1500));
            assertThat(fixture.failureCode).isNull();
            verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                    eq("environment.failed"), any(), anyBoolean(), anyString());
            verify(fixture.store).appendPublicEventIfAbsent(eq("tenant"), eq("session"), eq("turn"),
                    eq("environment.ready"), any(), eq(false), eq("runtime:ready:turn"));
            verify(fixture.harness).submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any());
            assertThat(broker.bindings.findById(closing.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.RELEASED);
            assertThat(broker.bindings.findByHarnessSession("tenant", "session", null, 10))
                    .singleElement()
                    .extracting(RuntimeBindingRecord::getState)
                    .isEqualTo(RuntimeBindingRecord.State.READY);
        }
    }

    @Test
    void mixedDrainingAndLostOverlapRejectsWarmingSessionWithoutWaitingForPreparationTimeout() throws Exception {
        try (OverlapBroker broker = new OverlapBroker();
                Fixture fixture = new Fixture(Duration.ofSeconds(10), false, Duration.ofSeconds(1))) {
            RuntimeBindingRecord closing = broker.warmReady("closing");
            RuntimeBindingRecord lost = broker.warmReady("lost");
            RuntimeBindingRecord claimed = broker.bindings.claimOperation(
                    lost.getBindingId(), "loss-marker", Duration.ofSeconds(10));
            RuntimeBindingRecord marked = broker.bindings.compareAndSet(claimed,
                    claimed.withState(RuntimeBindingRecord.State.LOST, claimed.getLease(), Instant.now()));
            assertThat(marked).isNotNull();
            broker.bindings.releaseOperation(marked.getBindingId(), "loss-marker", marked.getOperationGeneration());
            when(fixture.warmer.warm("session")).thenAnswer(invocation -> broker.warm("session"));

            CompletableFuture<RuntimeDrainReceipt> stop = new CompletableFuture<>();
            broker.stopGate.set(stop);
            broker.service.requestHarnessDrain("tenant", "closing");
            CompletableFuture<Void> close = broker.service.drainHarnessSession("tenant", "closing").toCompletableFuture();
            try {
                assertThat(broker.bindings.findById(closing.getBindingId()).getState())
                        .isEqualTo(RuntimeBindingRecord.State.DRAINING);

                long startedAt = System.nanoTime();
                fixture.start();
                fixture.join();

                assertThat(Duration.ofNanos(System.nanoTime() - startedAt)).isLessThan(Duration.ofSeconds(2));
                assertThat(fixture.failureCode).isEqualTo("runtime_placement_recovery_required");
                verify(fixture.store).appendPublicEventIfAbsent(eq("tenant"), eq("session"), eq("turn"),
                        eq("environment.failed"), eq(Map.of("code", "runtime_warm_failed")),
                        eq(false), eq("runtime:failed:turn"));
                fixture.verifyNoLoadOrRetry();
                assertThat(broker.bindings.findByHarnessSession("tenant", "session", null, 10)).isEmpty();
            } finally {
                stop.complete(broker.receipt(closing));
                close.get(2, TimeUnit.SECONDS);
            }
        }
    }

    @Test
    void stuckOverlappedDrainTimesOutWithDrainingPlacementContext() throws Exception {
        try (OverlapBroker broker = new OverlapBroker();
                Fixture fixture = new Fixture(Duration.ofMillis(800), false, Duration.ofSeconds(1))) {
            RuntimeBindingRecord closing = broker.warmReady("closing");
            when(fixture.warmer.warm("session")).thenAnswer(invocation -> broker.warm("session"));

            CompletableFuture<RuntimeDrainReceipt> stop = new CompletableFuture<>();
            broker.stopGate.set(stop);
            broker.service.requestHarnessDrain("tenant", "closing");
            CompletableFuture<Void> close = broker.service.drainHarnessSession("tenant", "closing").toCompletableFuture();
            try {
                assertThat(broker.bindings.findById(closing.getBindingId()).getState())
                        .isEqualTo(RuntimeBindingRecord.State.DRAINING);

                fixture.start();
                fixture.join();

                assertThat(fixture.failureCode).isEqualTo("runtime_preparation_timeout");
                assertThat(fixture.failureMessage).contains("draining placement");
                verify(fixture.store, never()).appendPublicEventIfAbsent(anyString(), anyString(), anyString(),
                        eq("environment.failed"), any(), anyBoolean(), anyString());
                fixture.verifyNoLoadOrRetry();
                assertThat(broker.bindings.findByHarnessSession("tenant", "session", null, 10)).isEmpty();
            } finally {
                stop.complete(broker.receipt(closing));
                close.get(2, TimeUnit.SECONDS);
            }
        }
    }

    private static final class OverlapBroker implements AutoCloseable {
        private static final RuntimeScope SHARED_SCOPE = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        private static final RuntimeScope SEPARATE_SCOPE = new RuntimeScope("tenant", "other-workspace", "1",
                "/other-workspace", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        private final JdbcRuntimeBindingRepository bindings;
        private final JdbcRuntimeSessionRepository sessions;
        private final JdbcToolExecutionRepository executions;
        private final RuntimeProvisioner provisioner;
        private final RuntimeTransport transport;
        private final RuntimeBrokerService service;
        private final AtomicReference<CompletableFuture<RuntimeDrainReceipt>> stopGate = new AtomicReference<>();

        private OverlapBroker() {
            JdbcDataSource source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:overlap-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);
            this.bindings = new JdbcRuntimeBindingRepository(source,
                    new AesGcmSecretProtector("test", new byte[32]));
            this.sessions = new JdbcRuntimeSessionRepository(source);
            this.executions = new JdbcToolExecutionRepository(source);
            this.provisioner = new RuntimeProvisioner() {
                @Override
                public String kind() {
                    return "local-process";
                }

                @Override
                public boolean supportsDrainedStop() {
                    return true;
                }

                @Override
                public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
                    return handle != null;
                }

                @Override
                public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
                    String storage = SEPARATE_SCOPE.getWorkspaceId().equals(scope.getWorkspaceId())
                            ? "other-storage" : "storage";
                    return new RuntimeProvisionRequest(scope, isolationKey, kind(), storage);
                }

                @Override
                public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                        RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
                    return CompletableFuture.completedFuture(new RuntimeResourceHandle(
                            kind(), 2, Map.of("resource", request.getIsolationKey())));
                }

                @Override
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request,
                        RuntimeProvisionSeed seed) {
                    return CompletableFuture.completedFuture(new RuntimeLease(
                            seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9999"),
                            seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
                }

                @Override
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                    throw new AssertionError("Durable provisioner requires seed");
                }

                @Override
                public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
                    CompletableFuture<RuntimeDrainReceipt> gate = stopGate.get();
                    return gate == null ? CompletableFuture.completedFuture(receipt(binding)) : gate;
                }
            };
            this.transport = new RuntimeTransport() {
                @Override
                public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
                        RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                    return CompletableFuture.completedFuture(new RuntimeAttestation(
                            lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                            lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                            seed.getProvisionRequestId(), request.getStorageId()));
                }

                @Override
                public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
                    return CompletableFuture.completedFuture(null);
                }

                @Override
                public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
                        Map<String, Object> operation) {
                    throw new AssertionError("Unused in warm overlap test");
                }

                @Override
                public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session,
                        Map<String, Object> request) {
                    throw new AssertionError("Unused in warm overlap test");
                }

                @Override
                public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session,
                        Map<String, Object> request) {
                    throw new AssertionError("Unused in warm overlap test");
                }

                @Override
                public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
                    return CompletableFuture.completedFuture(true);
                }
            };
            this.service = newBroker("overlap-broker", Duration.ofSeconds(10));
        }

        private RuntimeBrokerService newBroker(String ownerId, Duration operationDeadline) {
            return new RuntimeBrokerService(
                    sessionId -> CompletableFuture.completedFuture(
                            "separate".equals(sessionId) ? SEPARATE_SCOPE : SHARED_SCOPE),
                    provisioner, transport, bindings, sessions, executions,
                    ownerId, operationDeadline, operationDeadline);
        }

        private RuntimeBindingRecord warmReady(String sessionId) throws Exception {
            RuntimeBindingRecord record = service.warm(sessionId).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertThat(record.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
            return record;
        }

        private CompletionStage<Void> warm(String sessionId) {
            return service.warm(sessionId).thenApply(ignored -> null);
        }

        private RuntimeDrainReceipt receipt(RuntimeBindingRecord binding) {
            return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                    binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now());
        }

        @Override
        public void close() {
            service.close();
        }
    }

    private static SessionRecord workspaceSession(String bootId) {
        return new SessionRecord("tenant", "session", "qwen-code", null, null, "ACTIVE", bootId, bootId == null ? null : "epoch",
                0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1),
                "yolo", "hosted-workspace-files/1");
    }

    private static TurnRecord turn(int failures, boolean submitted, String status, String epoch) {
        return turn(failures, submitted, status, epoch, 1);
    }

    private static TurnRecord turn(int failures, boolean submitted, String status, String epoch, long createdAt) {
        return new TurnRecord("tenant", "session", "turn", "prompt",
                List.of(Map.of("type", "text", "text", "hello")), "sha256:" + "a".repeat(64),
                status, submitted, epoch, 0L, null, Long.MAX_VALUE, failures, failures, 0,
                null, null, null, createdAt, createdAt, null, 1);
    }

    private static final class Fixture implements AutoCloseable {
        private final AgentStateStore store = mock(AgentStateStore.class);
        private final HarnessConnector harness = mock(HarnessConnector.class);
        private final RuntimeWarmer warmer = mock(RuntimeWarmer.class);
        private final WarmFuture<Void> warming = new WarmFuture<>();
        private final ExecutorService threads = Executors.newVirtualThreadPerTaskExecutor();
        private final AtomicReference<Future<?>> drive = new AtomicReference<>();
        private final AtomicBoolean leaseOwned = new AtomicBoolean(true);
        private final CountDownLatch leaseLossObserved = new CountDownLatch(1);
        private final HarnessCoordinator coordinator;
        private volatile TurnRecord current = turn(0, false, "RUNNING", null);
        private volatile SessionRecord session = workspaceSession(null);
        private volatile RuntimeException refusal;
        private volatile String failureCode;
        private volatile String failureMessage;
        private volatile String currentOwner;
        private volatile Long leaseUntil = Long.MAX_VALUE;

        private Fixture(Duration timeout, boolean shortLease) {
            this(timeout, shortLease, Duration.ofMillis(5));
        }

        private Fixture(Duration timeout, boolean shortLease, Duration retryDelay) {
            this(timeout, shortLease, retryDelay, 2);
        }

        private Fixture(Duration timeout, boolean shortLease, Duration retryDelay, int maxPreAdmissionRetries) {
            ExecutorService executor = mock(ExecutorService.class);
            doAnswer(invocation -> {
                FutureTask<Void> task = new FutureTask<>((Runnable) invocation.getArgument(0), null);
                drive.compareAndSet(null, task);
                threads.execute(task);
                return null;
            }).when(executor).execute(any(Runnable.class));
            doAnswer(invocation -> threads.submit((Runnable) invocation.getArgument(0)))
                    .when(executor).submit(any(Runnable.class));
            when(warmer.isEnabled()).thenReturn(true);
            when(warmer.warm("session")).thenReturn(warming);
            when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
            when(store.requireSession("tenant", "session")).thenAnswer(invocation -> session);
            when(store.databaseNow()).thenAnswer(invocation -> System.currentTimeMillis());
            when(store.claimTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                    .thenAnswer(invocation -> {
                        currentOwner = invocation.getArgument(3);
                        return Optional.ofNullable(row());
                    });
            when(store.findTurn("tenant", "session", "turn")).thenAnswer(invocation -> Optional.ofNullable(row()));
            when(store.renewTurn(eq("tenant"), eq("session"), eq("turn"), anyString(), any(Duration.class)))
                    .thenAnswer(invocation -> {
                        if (!leaseOwned.get()) {
                            leaseLossObserved.countDown();
                        }
                        return leaseOwned.get();
                    });
            doAnswer(invocation -> {
                if (leaseOwned.get()) {
                    current = turn(current.retryCount() + 1, current.submissionAttempted(),
                            current.status(), current.harnessEventEpoch());
                }
                return null;
            }).when(store).scheduleTurnRetry(anyString(), anyString(), anyString(), anyString(), anyLong(), anyBoolean());
            doAnswer(invocation -> {
                failureCode = invocation.getArgument(4);
                failureMessage = invocation.getArgument(5);
                return null;
            }).when(store).failTurn(anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
            when(harness.createOrLoad("tenant", "session", false)).thenAnswer(invocation -> load());
            when(harness.recoverManagedRuntime("tenant", "session", false)).thenAnswer(invocation -> load());
            when(store.bindHarness(eq("tenant"), eq("session"), eq("turn"), anyString(), eq("boot")))
                    .thenReturn(true);
            doAnswer(invocation -> {
                current = turn(current.retryCount(), true, current.status(), current.harnessEventEpoch());
                return null;
            }).when(store).markSubmissionAttempted(eq("tenant"), eq("session"), eq("turn"), anyString());
            when(harness.submit(eq("tenant"), eq("session"), eq("prompt"), any(), anyString(), eq("turn"), any()))
                    .thenReturn(new Admission(0, "epoch"));
            doAnswer(invocation -> {
                current = turn(0, true, current.status(), "epoch");
                return true;
            }).when(store).recordAdmissionHandOff(eq("tenant"), eq("session"), eq("turn"), anyString(),
                    eq("epoch"), eq(0L), eq("harness:boot"), any(Duration.class));
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getHarness().setLoadTimeout(timeout);
            properties.getDispatch().setMaxPreAdmissionRetries(maxPreAdmissionRetries);
            properties.getDispatch().setRetryInitialDelay(retryDelay);
            if (shortLease) {
                properties.getDispatch().setLeaseDuration(Duration.ofSeconds(5));
                properties.getDispatch().setLeaseRenewInterval(Duration.ofMillis(20));
            }
            coordinator = new HarnessCoordinator(store, harness, warmer,
                    executor, Clock.systemUTC(), properties);
        }

        private Attachment load() {
            if (refusal != null) {
                throw refusal;
            }
            return new Attachment("boot", null, 0L, "epoch");
        }

        private TurnRecord row() {
            TurnRecord value = current;
            return value == null ? null : new TurnRecord(value.tenantId(), value.sessionId(), value.turnId(),
                    value.promptId(), value.input(), value.payloadDigest(), value.status(), value.submissionAttempted(),
                    value.harnessEventEpoch(), value.harnessLastEventId(), currentOwner, leaseUntil,
                    value.retryCount(), value.consecutiveFailures(), value.budgetExemptFailures(), value.retryAfter(),
                    value.errorCode(), value.errorMessage(), value.createdAt(), value.updatedAt(), value.completedAt(), value.version());
        }

        private void start() {
            drive.set(null);
            coordinator.dispatch("tenant", "session", "turn");
        }

        private void awaitPreparation() throws InterruptedException {
            assertTrue(warming.awaited.await(1, TimeUnit.SECONDS));
        }

        private void join() throws Exception {
            drive.get().get(3, TimeUnit.SECONDS);
        }

        private void verifyNoLoadOrRetry() {
            verify(harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
            verify(harness, never()).submit(anyString(), anyString(), anyString(), any(), anyString(), anyString(), any());
            verify(store, never()).scheduleTurnRetry(anyString(), anyString(), anyString(),
                    anyString(), anyLong(), anyBoolean());
        }

        @Override
        public void close() throws InterruptedException {
            coordinator.close();
            threads.shutdownNow();
            assertTrue(threads.awaitTermination(3, TimeUnit.SECONDS));
        }
    }

    private static final class WarmFuture<T> extends CompletableFuture<T> {
        private final CountDownLatch awaited;

        private WarmFuture() {
            this(new CountDownLatch(1));
        }

        private WarmFuture(CountDownLatch awaited) {
            this.awaited = awaited;
        }

        @Override
        public <U> CompletableFuture<U> newIncompleteFuture() {
            return new WarmFuture<>(awaited);
        }

        @Override
        public T get(long timeout, TimeUnit unit) throws InterruptedException, ExecutionException, TimeoutException {
            awaited.countDown();
            return super.get(timeout, unit);
        }
    }
}
