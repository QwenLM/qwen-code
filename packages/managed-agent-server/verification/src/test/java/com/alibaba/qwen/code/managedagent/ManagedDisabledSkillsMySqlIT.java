package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.TestContext;
import org.springframework.test.context.TestExecutionListeners;
import org.springframework.test.context.support.AbstractTestExecutionListener;
import org.springframework.test.context.support.DirtiesContextTestExecutionListener;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
@TestExecutionListeners(listeners = ManagedDisabledSkillsMySqlIT.OwnedDatabaseCleanup.class,
        mergeMode = TestExecutionListeners.MergeMode.MERGE_WITH_DEFAULTS)
class ManagedDisabledSkillsMySqlIT extends ManagedDisabledSkillsAdmissionTest {
    private static IsolatedManagedSchemaMySqlTestDatabase database;

    @DynamicPropertySource
    static void nativeDatabase(DynamicPropertyRegistry registry) {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        var source = (DriverManagerDataSource) database.source();
        registry.add("spring.datasource.url", source::getUrl);
        registry.add("spring.datasource.username", source::getUsername);
        registry.add("spring.datasource.password", source::getPassword);
        registry.add("spring.datasource.driver-class-name", () -> "com.mysql.cj.jdbc.Driver");
    }

    static class OwnedDatabaseCleanup extends AbstractTestExecutionListener {
        @Override
        public int getOrder() {
            // After-class listeners run in reverse order: stop Spring before dropping its database.
            return DirtiesContextTestExecutionListener.ORDER - 1;
        }

        @Override
        public void afterTestClass(TestContext testContext) {
            if (database != null) {
                database.close();
            }
        }
    }

    @Test
    void aTurnAndAReplacementTakeEffectInCommitOrder() {
        var created = create("create", "loop");
        settle(created);
        String session = created.sessionId();

        var after = whileUncommitted(() -> replace(session, "switch", 1, "review"),
                () -> submit(session, "after", (String[]) null));
        assertThat(frozen(after)).containsExactly("review");
        settle(after);

        var before = new AtomicReference<CommandAdmission>();
        var replaced = whileUncommitted(() -> before.updateAndGet(none -> submit(session, "before", (String[]) null)),
                () -> replace(session, "again", 2, "export"));
        assertThat(replaced).isEqualTo(skills(3, "export"));
        assertThat(frozen(before.get())).containsExactly("review");
    }

    @Test
    void oneOfTwoReplacementsOfTheSameRevisionWins() {
        String session = create("create", "loop").sessionId();
        assertThatThrownBy(() -> whileUncommitted(() -> replace(session, "first", 1, "review"),
                () -> replace(session, "second", 1, "export"))).hasRootCauseInstanceOf(ManagedAgentException.class)
                .rootCause().hasMessage("The revision of the disabled Skills changed.");
        // Two attempts of the same request answer the same revision.
        var repeated = whileUncommitted(() -> replace(session, "third", 2, "export"),
                () -> replace(session, "third", 2, "export"));
        assertThat(repeated).isEqualTo(skills(3, "export"));
    }

    /** Runs {@code second} on another connection while {@code first} holds its locks, and returns its result. */
    private <T> T whileUncommitted(Supplier<?> first, Supplier<T> second) {
        CompletableFuture<T> waiting = in(() -> {
            first.get();
            var started = CompletableFuture.supplyAsync(second);
            assertThatThrownBy(() -> started.get(1, TimeUnit.SECONDS)).isInstanceOf(TimeoutException.class);
            return started;
        });
        return waiting.orTimeout(30, TimeUnit.SECONDS).join();
    }
}
