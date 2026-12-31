package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.fasterxml.jackson.core.exc.StreamConstraintsException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.http.converter.HttpMessageConverter;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.mock.http.MockHttpInputMessage;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedSessionJsonConfigurationTest {
    @Test
    void readsLargeBase64OnlyForInternalCommitRequests() throws Exception {
        var mapper = new ObjectMapper();
        var converter = new MappingJackson2HttpMessageConverter(mapper);
        new ManagedSessionJsonConfiguration(mapper).extendMessageConverters(new ArrayList<>(List.of(converter)));
        String encoded = "A".repeat(21_000_000);
        byte[] body = ("{\"resources\":[{\"bytesBase64\":\"" + encoded + "\"}]}").getBytes(StandardCharsets.UTF_8);
        var input = new MockHttpInputMessage(body);
        input.getHeaders().setContentType(MediaType.APPLICATION_JSON);
        var decoded = (CommitTransactionRequest) converter.read(CommitTransactionRequest.class, input);
        assertThat(decoded.resources().getFirst().bytesBase64()).isEqualTo(encoded);
        assertThatThrownBy(() -> mapper.readTree(body)).isInstanceOf(StreamConstraintsException.class);
    }

    @Test
    void readsOnlyTheInternalPathsOfItsProtocolVersion() {
        var converters = new ArrayList<HttpMessageConverter<?>>();
        new ManagedSessionJsonConfiguration(new ObjectMapper()).extendMessageConverters(converters);
        try {
            for (String path : List.of("/internal/managed-session-store/", "/internal/managed-harness-work/")) {
                for (var version : Map.of("v1", true, "v10", false).entrySet()) {
                    RequestContextHolder.setRequestAttributes(new ServletRequestAttributes(
                            new MockHttpServletRequest("POST", path + version.getKey() + "/requests")));
                    assertThat(converters.getFirst().canRead(Map.class, MediaType.APPLICATION_JSON))
                            .as(path + version.getKey()).isEqualTo(version.getValue());
                }
            }
        } finally {
            RequestContextHolder.resetRequestAttributes();
        }
    }
}
