package com.alibaba.qwen.code.managedagent.contracts.security;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WriterCredentialPolicyTest {
    private static final String KEY = "0123456789abcdef0123456789abcdef";

    @Test
    void unboundKeepsFirstWriterWins() {
        WriterCredentialPolicy policy = WriterCredentialPolicy.unbound();
        assertThat(policy.isBound()).isFalse();
        assertThatThrownBy(() -> policy.issue("tenant", "workspace", "s"))
                .isInstanceOf(IllegalStateException.class);
        assertThatCode(() -> policy.require("tenant", "workspace", "s",
                "anything-at-all")).doesNotThrowAnyException();
        assertThatCode(() -> policy.require("tenant", "workspace", "s", null))
                .doesNotThrowAnyException();
    }

    @Test
    void boundIssuesDeterministicScopeCredentials() {
        WriterCredentialPolicy policy = policy(KEY);
        assertThat(policy.isBound()).isTrue();
        String token = policy.issue("tenant", "workspace", "session");
        assertThat(token).startsWith("qwt1_").hasSize(48)
                .matches("^[A-Za-z0-9_-]{32,512}$");
        assertThat(token).isEqualTo(
                "qwt1_cnFu0wrzOhZP43aYv2E0ACcENiAQbMLbW3fvovzacMA");
        assertThat(policy.issue("tenant", "workspace", "session"))
                .isEqualTo(token);
        assertThat(policy.issue("tenant", "workspace", "other"))
                .isNotEqualTo(token);
        assertThat(policy(KEY).issue("tenant", "workspace", "session"))
                .isEqualTo(token);
        assertThat(policy("ffffffffffffffffffffffffffffffff")
                .issue("tenant", "workspace", "session")).isNotEqualTo(token);
    }

    @Test
    void rejectsAWeakBindingKey() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("short");
        assertThatThrownBy(() -> new WriterCredentialPolicy(properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-key");
    }

    @Test
    void placementCredentialsBindScopeOwnerBootAndEpoch() {
        var policy = policy(KEY);
        String token = policy.issue("tenant", "workspace", "session", "pod-a", "boot-a", 1);
        assertThat(token).startsWith("qwp1_").matches("[A-Za-z0-9_-]{32,512}");
        assertThatCode(() -> policy.require("tenant", "workspace", "session", token)).doesNotThrowAnyException();
        assertThatCode(() -> policy.requirePlacement("tenant", "workspace", "session", "pod-a", "boot-a", 1, token))
                .doesNotThrowAnyException();
        assertThatThrownBy(() -> policy.require("other", "workspace", "session", token)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.requirePlacement("tenant", "workspace", "session", "pod-b", "boot-a", 1, token))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.requirePlacement("tenant", "workspace", "session", "pod-a", "boot-b", 1, token))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.requirePlacement("tenant", "workspace", "session", "pod-a", "boot-a", 2, token))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> WriterCredentialPolicy.unbound().require("tenant", "workspace", "session", token))
                .isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void boundRejectsForeignAndSelfMintedTokens() {
        WriterCredentialPolicy policy = policy(KEY);
        String token = policy.issue("tenant", "workspace", "session");
        assertThatCode(() -> policy.require("tenant", "workspace", "session",
                token)).doesNotThrowAnyException();
        assertThatThrownBy(() -> policy.require("tenant", "workspace",
                "session", "self-minted-token-self-minted-token-0"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(403);
                    assertThat(error.getCode())
                            .isEqualTo("writer_credential_invalid");
                });
        assertThatThrownBy(() -> policy.require("tenant", "workspace",
                "other", token)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.require("tenant", "other-workspace",
                "session", token)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.require("other", "workspace",
                "session", token)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.require("tenant", "workspace",
                "session", null)).isInstanceOf(ManagedAgentException.class);
    }

    @Test
    void bodyTokensAreDerivedPerPurposeWithAKeyAndRandomWithout() {
        var policy = policy(KEY);
        String claim = policy.sideQueryClaim("tenant", "query", "pod-a", "boot-a", 1);
        assertThat(claim).matches("[A-Za-z0-9_-]{43}")
                .isEqualTo(policy(KEY).sideQueryClaim("tenant", "query", "pod-a", "boot-a", 1))
                .isNotEqualTo(policy.sideQueryClaim("other", "query", "pod-a", "boot-a", 1))
                .isNotEqualTo(policy.sideQueryClaim("tenant", "query", "pod-b", "boot-a", 1))
                .isNotEqualTo(policy.sideQueryClaim("tenant", "query", "pod-a", "boot-a", 2))
                .isNotEqualTo(policy(KEY.toUpperCase()).sideQueryClaim("tenant", "query", "pod-a", "boot-a", 1));
        String files = policy.clientFilesToken("tenant", "session", "local-files", "nonce");
        assertThat(files).isEqualTo(policy.clientFilesToken("tenant", "session", "local-files", "nonce"))
                .isNotEqualTo(policy.clientFilesToken("tenant", "session", "local-files", "other-nonce"))
                .isNotEqualTo(policy.clientFilesToken("tenant", "other", "local-files", "nonce"));
        // The purpose prefix keeps one kind of token from standing in for the other on the same inputs.
        assertThat(policy.sideQueryClaim("a", "b", "c", "d", 1))
                .isNotEqualTo(policy.clientFilesToken("a", "b", "c", "d\u00001"));

        var unbound = WriterCredentialPolicy.unbound();
        assertThat(unbound.sideQueryClaim("tenant", "query", "pod-a", "boot-a", 1)).matches("[A-Za-z0-9_-]{43}")
                .isNotEqualTo(unbound.sideQueryClaim("tenant", "query", "pod-a", "boot-a", 1));
        assertThat(unbound.clientFilesToken("tenant", "session", "local-files", "nonce"))
                .isNotEqualTo(unbound.clientFilesToken("tenant", "session", "local-files", "nonce"));
    }

    private static WriterCredentialPolicy policy(String key) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey(key);
        return new WriterCredentialPolicy(properties);
    }
}
