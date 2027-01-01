package com.alibaba.qwen.code.managedagent;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class SessionPrBindContractTest {
    private static final String POINTER = "/components/schemas/WebShellSessionPrBindRequest";
    private final ObjectMapper json = new ObjectMapper();
    private final OpenApiContract contract = OpenApiContract.load();

    @Test
    void rejectsNullRefAndNullUrlNumberAndAcceptsValidIdentifiers() throws Exception {
        assertThat(contract.validate(POINTER, json.readTree("""
                {"sessionId":"sess-1","ref":null}"""))).isNotEmpty();
        assertThat(contract.validate(POINTER, json.readTree("""
                {"sessionId":"sess-1","url":null,"number":null}"""))).isNotEmpty();
        assertThat(contract.validate(POINTER, json.readTree("""
                {"sessionId":"sess-1"}"""))).isNotEmpty();

        assertThat(contract.validate(POINTER, json.readTree("""
                {"sessionId":"sess-1","ref":"#42"}"""))).isEmpty();
        assertThat(contract.validate(POINTER, json.readTree("""
                {"sessionId":"sess-1","url":"https://github.com/org/repo/pull/42","number":42}"""))).isEmpty();
        assertThat(contract.validate(POINTER, json.readTree("""
                {"sessionId":"sess-1","ref":"#42","url":"https://github.com/org/repo/pull/42","number":42}""")))
                .isEmpty();
    }
}
