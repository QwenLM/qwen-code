package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceFileUploadStore;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import com.fasterxml.jackson.databind.cfg.CoercionAction;
import com.fasterxml.jackson.databind.cfg.CoercionInputShape;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Collections;

@RestController
public class WorkspaceFileSaveController {
    private static final int BODY_LIMIT = 2 * 1024 * 1024;
    private final WorkspaceFileUploadStore uploads;
    private final ObjectReader reader;

    public WorkspaceFileSaveController(WorkspaceFileUploadStore uploads, @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.uploads = uploads;
        var json = mapper.copy();
        json.coercionConfigFor(String.class)
                .setCoercion(CoercionInputShape.Boolean, CoercionAction.Fail)
                .setCoercion(CoercionInputShape.Integer, CoercionAction.Fail)
                .setCoercion(CoercionInputShape.Float, CoercionAction.Fail);
        reader = json.readerFor(SaveRequest.class).with(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .with(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    }

    public record SaveRequest(String sessionId, String workspaceId, String cwdRelative, String path,
            String expectedScopeRevision, String expectedSha256, String uploadId, String text) {
        @Override
        public String toString() {
            return "SaveRequest[redacted]";
        }
    }

    @PostMapping(value = "/api/agent/web-shell/v1/workspaces/files/save", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<WorkspaceFileUploadStore.UploadResult> save(TenantContext tenant, HttpServletRequest request) throws IOException {
        String actor = tenant.requireActorId();
        var encodings = request.getHeaders("Content-Encoding");
        if (encodings != null && Collections.list(encodings).stream()
                .anyMatch(encoding -> encoding == null || !"identity".equalsIgnoreCase(encoding.trim()))) {
            throw new ManagedAgentException(415, "invalid_request", "Encoded Workspace saves are unsupported.");
        }
        byte[] bytes = request.getInputStream().readNBytes(BODY_LIMIT + 1);
        if (bytes.length > BODY_LIMIT) {
            throw new ManagedAgentException(413, "workspace_file_too_large", "Workspace save request is too large.");
        }
        SaveRequest input;
        try {
            input = reader.readValue(StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString());
        } catch (IOException error) {
            throw new ManagedAgentException(400, "invalid_request", "Workspace save request is invalid.");
        }
        if (input == null) {
            throw new ManagedAgentException(400, "invalid_request", "Workspace save request is invalid.");
        }
        var locator = new WorkspaceFileStore.Locator(input.sessionId(), input.workspaceId(), input.cwdRelative());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(uploads.save(tenant.tenantId(), actor,
                locator, input.path(), input.expectedScopeRevision(), input.expectedSha256(), input.uploadId(), input.text()));
    }
}
