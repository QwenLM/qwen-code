package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore.CatalogEntry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedModelCatalogStore.CatalogSnapshot;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;

/**
 * Internal host model-catalog management routes: per-tenant runtime model
 * catalog publication, readback, and reset to static configuration.
 */
@RestController
@RequestMapping("/internal/managed-model-catalog/v1/catalog")
public final class ManagedModelCatalogController {
    private static final int BODY_LIMIT = 256 * 1024;
    private final ManagedModelCatalogStore store;
    private final ManagedAgentProperties properties;
    private final ServerProperties server;
    private final ObjectMapper json = new ObjectMapper()
            .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT);

    public ManagedModelCatalogController(ManagedModelCatalogStore store,
            ManagedAgentProperties properties, ServerProperties server) {
        this.store = store;
        this.properties = properties;
        this.server = server;
    }

    public record PutCatalogRequest(Long expectedRevision, List<CatalogEntry> models) { }

    @GetMapping
    public ResponseEntity<CatalogSnapshot> getCatalog(HttpServletRequest request) {
        requireCatalogOperator(request, properties, server);
        return noStore(store.getCatalog(tenant(request)));
    }

    @PutMapping(consumes = "application/json")
    public ResponseEntity<CatalogSnapshot> putCatalog(HttpServletRequest request) throws IOException {
        requireCatalogOperator(request, properties, server);
        byte[] bytes = request.getInputStream().readNBytes(BODY_LIMIT + 1);
        if (bytes.length > BODY_LIMIT) {
            throw new ManagedAgentException(413, "model_catalog_too_large",
                    "The request body exceeds " + (BODY_LIMIT / 1024) + " KiB.");
        }
        PutCatalogRequest input;
        try {
            input = json.readValue(bytes, PutCatalogRequest.class);
            if (input == null || input.models() == null) {
                throw invalid();
            }
        } catch (IOException error) {
            throw invalid();
        }
        return noStore(store.putCatalog(tenant(request), input.expectedRevision(), input.models()));
    }

    @DeleteMapping
    public ResponseEntity<CatalogSnapshot> deleteCatalog(HttpServletRequest request,
            @RequestParam(name = "expectedRevision", required = false) Long expectedRevision) {
        requireCatalogOperator(request, properties, server);
        return noStore(store.deleteCatalog(tenant(request), expectedRevision));
    }

    private static void requireCatalogOperator(HttpServletRequest request,
            ManagedAgentProperties properties, ServerProperties server) {
        var internal = properties.getInternalServer();
        boolean allowedListener = internal.getPort() > 0
                ? request.getLocalPort() == internal.getPort()
                        && (!loopback(internal.getAddress())
                                || (loopback(request.getLocalAddr()) && loopback(request.getRemoteAddr())))
                : server.getAddress() != null && server.getAddress().isLoopbackAddress()
                        && loopback(request.getLocalAddr()) && loopback(request.getRemoteAddr());
        String token = properties.getRuntimeBroker().getToken();
        String authorization = request.getHeader("Authorization");
        if (!allowedListener || token == null || token.isBlank()
                || authorization == null || authorization.length() > 4096
                || !MessageDigest.isEqual(("Bearer " + token).getBytes(StandardCharsets.UTF_8),
                        authorization.getBytes(StandardCharsets.UTF_8))) {
            throw new RuntimeBrokerException(403, "operator_credential_required",
                    "Operator operations require an internal operator credential.", false);
        }
    }

    private static boolean loopback(String address) {
        return "127.0.0.1".equals(address) || "::1".equals(address) || "0:0:0:0:0:0:0:1".equals(address);
    }

    private static String tenant(HttpServletRequest request) {
        return request.getHeader(TenantContextFilter.HEADER);
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_model_catalog", "Invalid host model catalog.");
    }

    private static <T> ResponseEntity<T> noStore(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
