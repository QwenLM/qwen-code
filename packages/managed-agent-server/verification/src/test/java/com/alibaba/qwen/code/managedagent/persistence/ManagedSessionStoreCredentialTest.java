package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.jdbc.core.JdbcTemplate;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.reset;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * The tool-publication surface funnels every writer-credential check through
 * {@code JdbcManagedSessionStore.lockPublicationWriter}; with a bound policy a
 * self-minted token is refused before any state lookup.
 */
class ManagedSessionStoreCredentialTest {
    private static final String KEY = "0123456789abcdef0123456789abcdef";

    @ParameterizedTest
    @CsvSource({"ordinary", "ordinary-read-only", "approval", "lifecycle", "acquire", "renew", "seal", "commit",
            "commit-batch"})
    void lifecycleWriterPathsRefuseForeignCredentialsBeforeStateLookup(String route) {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        when(jdbc.getDataSource()).thenReturn(new JdbcDataSource());
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey(KEY);
        WriterCredentialPolicy policy = new WriterCredentialPolicy(properties);
        JdbcManagedSessionStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc, policy);
        reset(jdbc);

        for (String token : new String[]{null, "self-minted-token-self-minted-token-0",
                policy.issue("foreign-tenant", "workspace", "session"),
                policy.issue("tenant", "foreign-workspace", "session"),
                policy.issue("tenant", "workspace", "foreign-session")}) {
            assertThatThrownBy(() -> invokeWriterPath(store, route, token))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(403);
                        assertThat(error.getCode()).isEqualTo("writer_credential_invalid");
                    });
            verifyNoInteractions(jdbc);
        }
    }

    @Test
    void commitBatchRefusesForeignWorkspaceEntryBeforeStateLookup() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        when(jdbc.getDataSource()).thenReturn(new JdbcDataSource());
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey(KEY);
        WriterCredentialPolicy policy = new WriterCredentialPolicy(properties);
        JdbcManagedSessionStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(
                jdbc, policy);
        reset(jdbc);

        String token = policy.issue("tenant", "workspace", "session");
        var valid = new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "writer", 1, 0, 0,
                "transaction-1", "commitMessage", "command-1", "0".repeat(64), 0, 0, 0, null, null, null,
                0, null, 1, "", "0".repeat(64), java.util.List.of());
        var foreign = new ManagedSessionStoreModels.CommitTransactionRequest("foreign-workspace", "writer", 1, 0, 0,
                "transaction-2", "commitMessage", "command-2", "0".repeat(64), 0, 0, 0, null, null, null,
                0, null, 1, "", "0".repeat(64), java.util.List.of());

        assertThatThrownBy(() -> store.commitBatch("tenant", "session", token, java.util.List.of(valid, foreign)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(403);
                    assertThat(error.getCode()).isEqualTo("writer_credential_invalid");
                });
        verifyNoInteractions(jdbc);
    }

    private static void invokeWriterPath(JdbcManagedSessionStore store, String route, String token) {
        var authority = new com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority("operation", 1);
        switch (route) {
            case "ordinary" -> store.authorizeOrdinary("tenant", "session", token,
                    new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", 1));
            case "ordinary-read-only" -> store.authorizeOrdinaryReadOnly("tenant", "session", token,
                    new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", 1));
            case "approval" -> store.approvalSelection("tenant", "session", token,
                    new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", 1));
            case "lifecycle" -> store.authorizeLifecycle("tenant", "session", token,
                    new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", 1), authority);
            case "acquire" -> store.acquireWriter("tenant", "session", token,
                    new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60_000L), authority);
            case "renew" -> store.renewWriter("tenant", "session", token,
                    new ManagedSessionStoreModels.RenewWriterRequest("workspace", "writer", 1, 60_000L), authority);
            case "seal" -> store.sealWriter("tenant", "session", token,
                    new ManagedSessionStoreModels.SealWriterRequest("workspace", "writer", 1), authority);
            case "commit" -> store.commit("tenant", "session", token,
                    new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "writer", 1, 0, 0,
                            "transaction", "operation", "command", "0".repeat(64), 0, 0, 0, null, null, null,
                            0, null, 1, "", "0".repeat(64), java.util.List.of()), authority);
            case "commit-batch" -> store.commitBatch("tenant", "session", token,
                    java.util.List.of(new ManagedSessionStoreModels.CommitTransactionRequest("workspace", "writer", 1,
                            0, 0, "transaction", "commitMessage", "command", "0".repeat(64), 0, 0, 0, null, null, null,
                            0, null, 1, "", "0".repeat(64), java.util.List.of())));
            default -> throw new IllegalArgumentException(route);
        }
    }

    @Test
    void publicationWriterLockRequiresTheBoundCredential() {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:credential-check;MODE=MySQL");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey(KEY);
        JdbcManagedSessionStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource),
                new WriterCredentialPolicy(properties));

        assertThatThrownBy(() -> store.lockPublicationWriter("tenant",
                "workspace", "session", "writer", 1,
                "self-minted-token-self-minted-token-0"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(403);
                    assertThat(error.getCode())
                            .isEqualTo("writer_credential_invalid");
                });
    }

    @Test
    void publicationWriterLockAdmitsTheIssuedCredential() {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:credential-accept;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(dataSource)
                .locations("classpath:db/managed-schema").load().migrate();
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey(KEY);
        WriterCredentialPolicy policy = new WriterCredentialPolicy(properties);
        JdbcManagedSessionStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(
                new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource), policy);

        // Any outcome other than the credential refusal means the issued
        // credential passed the gate; the session itself does not exist.
        try {
            store.lockPublicationWriter("tenant", "workspace", "session",
                    "writer", 1,
                    policy.issue("tenant", "workspace", "session"));
        } catch (ManagedAgentException error) {
            assertThat(error.getCode())
                    .isNotEqualTo("writer_credential_invalid");
        }
    }
}
