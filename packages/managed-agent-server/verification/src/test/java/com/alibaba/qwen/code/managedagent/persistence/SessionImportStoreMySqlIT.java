package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;

@Execution(ExecutionMode.SAME_THREAD)
class SessionImportStoreMySqlIT extends SessionImportStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource createDataSource() {
        return database.initializedSource();
    }

    @Test
    void concurrentInitiateSerializesWithoutMySqlDeadlockAndEnforcesIdempotencyAndConcurrencyCap()
            throws Exception {
        long deadline = System.currentTimeMillis() + 3_600_000L;
        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            // 1) Four concurrent initiates with the SAME Idempotency-Key on a brand-new tenant:
            // exactly one fresh admission and three replays, with zero InnoDB 1213 deadlocks.
            String sameKeyTenant = "mysql-conc-same";
            CyclicBarrier sameKeyBarrier = new CyclicBarrier(4);
            List<Future<InitiateAdmission>> sameKeyFutures = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                int idx = i;
                sameKeyFutures.add(pool.submit(() -> {
                    sameKeyBarrier.await(10, TimeUnit.SECONDS);
                    return importStore().initiate(new InitiateCommand(
                            "imp_same_" + idx, sameKeyTenant, "actor-1", null,
                            "idem-shared", "sha256:same", "{}", deadline, 4));
                }));
            }
            List<InitiateAdmission> sameKeyResults = new ArrayList<>();
            for (Future<InitiateAdmission> future : sameKeyFutures) {
                sameKeyResults.add(future.get(15, TimeUnit.SECONDS));
            }
            assertThat(sameKeyResults.stream().filter(a -> !a.replayed()).count()).isEqualTo(1);
            assertThat(sameKeyResults.stream().filter(InitiateAdmission::replayed).count()).isEqualTo(3);
            Set<String> sameIds = sameKeyResults.stream()
                    .map(a -> a.record().importId())
                    .collect(Collectors.toSet());
            assertThat(sameIds).hasSize(1);

            // 2) Four concurrent initiates with DISTINCT keys and maxConcurrentPerTenant=4:
            // all four succeed without InnoDB RR gap-lock deadlock.
            String distinctTenant = "mysql-conc-distinct";
            CyclicBarrier distinctBarrier = new CyclicBarrier(4);
            List<Future<InitiateAdmission>> distinctFutures = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                int idx = i;
                distinctFutures.add(pool.submit(() -> {
                    distinctBarrier.await(10, TimeUnit.SECONDS);
                    return importStore().initiate(new InitiateCommand(
                            "imp_dist_" + idx, distinctTenant, "actor-1", null,
                            "idem-dist-" + idx, "sha256:d" + idx, "{}", deadline, 4));
                }));
            }
            Set<String> distinctIds = new HashSet<>();
            for (Future<InitiateAdmission> future : distinctFutures) {
                InitiateAdmission admission = future.get(15, TimeUnit.SECONDS);
                assertThat(admission.replayed()).isFalse();
                distinctIds.add(admission.record().importId());
            }
            assertThat(distinctIds).hasSize(4);

            // 3) Four concurrent initiates with DISTINCT keys and maxConcurrentPerTenant=1:
            // exactly one admitted and three rejected with HTTP 429 session_import_concurrency_limit.
            String cappedTenant = "mysql-conc-cap1";
            CyclicBarrier capBarrier = new CyclicBarrier(4);
            List<Future<Object>> capFutures = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                int idx = i;
                Callable<Object> task = () -> {
                    capBarrier.await(10, TimeUnit.SECONDS);
                    try {
                        return importStore().initiate(new InitiateCommand(
                                "imp_cap_" + idx, cappedTenant, "actor-1", null,
                                "idem-cap-" + idx, "sha256:c" + idx, "{}", deadline, 1));
                    } catch (ManagedAgentException expected) {
                        return expected;
                    }
                };
                capFutures.add(pool.submit(task));
            }
            int admitted = 0;
            int rateLimited = 0;
            for (Future<Object> future : capFutures) {
                Object outcome = future.get(15, TimeUnit.SECONDS);
                if (outcome instanceof InitiateAdmission) {
                    admitted++;
                } else if (outcome instanceof ManagedAgentException ex) {
                    assertThat(ex.getStatus()).isEqualTo(429);
                    assertThat(ex.getCode()).isEqualTo("session_import_concurrency_limit");
                    rateLimited++;
                }
            }
            assertThat(admitted).isEqualTo(1);
            assertThat(rateLimited).isEqualTo(3);
        } finally {
            pool.shutdownNow();
        }
    }
}
