package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.PreparedPackage;
import com.alibaba.qwen.code.managedagent.contracts.harness.PackagePreparationLinks;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.binary.Hex;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

/**
 * Package preparation in pull-only mode. The source goes to object storage, and an unaddressed item asks any capable
 * poller to prepare it from a signed link; for a preparation, the poller writes the archive through another link.
 * The caller reads the archive from object storage and verifies it as it saves it.
 */
final class LinkedPackagePreparation {
    // The Harness's own 10-minute preparation deadline, plus the transfers.
    static final long TIMEOUT_MILLIS = TimeUnit.MINUTES.toMillis(11);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final TypeReference<Map<String, Object>> OBJECT = new TypeReference<>() {
    };
    private static final Logger LOG = LoggerFactory.getLogger(LinkedPackagePreparation.class);

    private final HarnessRequestStore requests;
    private final ToolPublicationObjectStore objects;
    private final HolderWaits waits;
    private final Runnable queued;
    private final long unclaimedMillis;
    private final Supplier<ManagedTracer> tracer;

    LinkedPackagePreparation(HarnessRequestStore requests, ToolPublicationObjectStore objects, HolderWaits waits,
            Runnable queued, long unclaimedMillis) {
        this(requests, objects, waits, queued, unclaimedMillis, () -> ManagedTracer.NOOP);
    }

    LinkedPackagePreparation(HarnessRequestStore requests, ToolPublicationObjectStore objects, HolderWaits waits,
            Runnable queued, long unclaimedMillis, Supplier<ManagedTracer> tracer) {
        this.requests = requests;
        this.objects = objects;
        this.waits = waits;
        this.queued = queued;
        this.unclaimedMillis = unclaimedMillis;
        this.tracer = tracer == null ? () -> ManagedTracer.NOOP : tracer;
    }

    PreparedPackage prepare(Map<String, Object> metadata, InputStream source) {
        return prepare(metadata, source, null);
    }

    PreparedPackage prepare(Map<String, Object> metadata, InputStream source, Instant callerDeadline) {
        checkDeadline(callerDeadline);
        String requestId = UUID.randomUUID().toString();
        ManagedTracer active = activeTracer();
        return startSpan(active, "prepare", requestId, metadata).call(span -> {
            boolean returned = false;
            try {
                Map<String, Object> descriptor = run(active, span, "prepare", 201, requestId, metadata, source,
                        callerDeadline);
                String digest = String.valueOf(descriptor.get("packageDigest"));
                if (!digest.matches("[a-f0-9]{64}") || !(descriptor.get("byteLength") instanceof Number length)
                        || length.longValue() < 0 || length.longValue() > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
                    throw unavailable();
                }
                String key = PackagePreparationLinks.archiveKey(requestId);
                InputStream archive = new FilterInputStream(objects.open(key)) {
                    private final AtomicBoolean closed = new AtomicBoolean();

                    @Override
                    public void close() throws IOException {
                        if (closed.compareAndSet(false, true)) {
                            try {
                                super.close();
                            } finally {
                                delete(key);
                            }
                        }
                    }
                };
                returned = true;
                return new PreparedPackage(descriptor, archive);
            } catch (RuntimeException error) {
                throw storage(error);
            } finally {
                if (!returned) {
                    delete(PackagePreparationLinks.archiveKey(requestId));
                }
            }
        });
    }

    Map<String, Object> inspect(Map<String, Object> metadata, InputStream source) {
        String requestId = UUID.randomUUID().toString();
        ManagedTracer active = activeTracer();
        return startSpan(active, "inspect", requestId, metadata)
                .call(span -> run(active, span, "inspect", 200, requestId, metadata, source, null));
    }

    Map<String, Object> preview(Map<String, Object> metadata, InputStream source) {
        String requestId = UUID.randomUUID().toString();
        ManagedTracer active = activeTracer();
        return startSpan(active, "preview", requestId, metadata)
                .call(span -> run(active, span, "preview", 200, requestId, metadata, source, null));
    }

    private ManagedTracer activeTracer() {
        ManagedTracer current = tracer.get();
        return current == null ? ManagedTracer.NOOP : current;
    }

    private static ManagedTracer.SpanBuilder startSpan(ManagedTracer active, String action, String requestId,
            Map<String, Object> metadata) {
        Object tenant = metadata == null ? null : metadata.get("tenantId");
        return active.spanBuilder("managed_agent.package.prepare")
                .kind(ManagedTracer.SpanKind.CLIENT)
                .attribute("managed_agent.package.action", action)
                .attribute("managed_agent.request_id", requestId)
                .attribute("managed_agent.tenant_id",
                        tenant instanceof String value && !value.isBlank() ? value : null);
    }

    private Map<String, Object> run(ManagedTracer active, ManagedTracer.SpanHandle span, String action, int expected,
            String requestId, Map<String, Object> metadata, InputStream source, Instant callerDeadline) {
        checkDeadline(callerDeadline);
        String tenant = String.valueOf(metadata.get("tenantId"));
        String sourceKey = PackagePreparationLinks.sourceKey(requestId);
        try {
            Map<String, Object> staged = stage(span, sourceKey, source, callerDeadline);
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("metadata", metadata);
            body.put("source", staged);
            checkDeadline(callerDeadline);
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("content-type", "application/json");
            headers.put("x-qwen-harness-protocol-version", "1");
            span.traceContext().ifPresent(trace -> active.inject(trace, headers::put));
            var exchange = new Exchange("POST", PackagePreparationLinks.PATH + action,
                    Map.copyOf(headers), JSON.writeValueAsBytes(body));
            requests.enqueueUnaddressed(tenant, requestId, exchange, TIMEOUT_MILLIS);
            queued.run();
            Reply reply = await(tenant, requestId, callerDeadline);
            span.setAttribute("http.response.status_code", reply.status());
            String text = reply.body() == null ? "" : new String(reply.body(), StandardCharsets.UTF_8);
            if (reply.status() != expected) {
                throw new HarnessHttpFailure("Managed package " + action + " failed", null, reply.status(), text,
                        fields(text));
            }
            return JSON.readValue(text, OBJECT);
        } catch (IOException error) {
            throw new ManagedAgentException(503, "package_preparation_unavailable",
                    "Package preparation is unavailable.", error);
        } catch (RuntimeException error) {
            throw storage(error);
        } finally {
            delete(sourceKey);
        }
    }

    /** Streams the source to object storage, bounded, and names it by digest and length. */
    private Map<String, Object> stage(ManagedTracer.SpanHandle span, String key, InputStream source,
            Instant callerDeadline) throws IOException {
        Path file = Files.createTempFile("managed-package-source-", ".input");
        try {
            var hash = DigestUtils.getSha256Digest();
            long length = 0;
            try (OutputStream output = Files.newOutputStream(file)) {
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = source.read(buffer)) != -1) {
                    checkDeadline(callerDeadline);
                    length += count;
                    if (length > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
                        throw new ManagedAgentException(413, "extension_package_too_large",
                                "Extension input exceeds 100 MiB.");
                    }
                    hash.update(buffer, 0, count);
                    output.write(buffer, 0, count);
                }
            }
            checkDeadline(callerDeadline);
            span.setAttribute("managed_agent.byte_length", length);
            objects.putIfAbsent(key, file);
            return Map.of("byteLength", length, "sha256", Hex.encodeHexString(hash.digest()));
        } finally {
            Files.deleteIfExists(file);
        }
    }

    /**
     * The answer, once a poller sends it. An item that no poller receives within the claim deadline, or that ends
     * without an answer, is closed, so no later poll delivers it.
     */
    private Reply await(String tenant, String requestId, Instant callerDeadline) {
        long timeoutNanos = TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MILLIS);
        long defaultClaimNanos = Math.min(TimeUnit.MILLISECONDS.toNanos(unclaimedMillis), timeoutNanos);
        Long callerNanos = callerDeadline == null ? null : remainingNanos(callerDeadline);
        boolean callerCapsReply = callerNanos != null && callerNanos < timeoutNanos;
        long replyNanos = callerCapsReply ? callerNanos : timeoutNanos;
        boolean callerCapsClaim = callerNanos != null && callerNanos < defaultClaimNanos;
        long claimNanos = callerCapsClaim ? callerNanos : defaultClaimNanos;
        long start = System.nanoTime();
        try (var signal = waits.item(tenant, requestId)) {
            while (true) {
                Outcome outcome = requests.find(tenant, requestId);
                if (outcome != null && outcome.state() == HarnessRequestStore.State.ANSWERED) {
                    return outcome.reply();
                }
                if (outcome == null || outcome.state() == HarnessRequestStore.State.EXPIRED) {
                    throw unavailable();
                }
                long elapsed = System.nanoTime() - start;
                boolean delivered = outcome.delivered();
                long limitNanos = delivered ? replyNanos : claimNanos;
                if (elapsed >= limitNanos) {
                    // The item may have been answered since it was read.
                    Outcome closed = requests.close(tenant, requestId);
                    if (closed != null && closed.state() == HarnessRequestStore.State.ANSWERED) {
                        return closed.reply();
                    }
                    if (delivered ? callerCapsReply : callerCapsClaim) {
                        throw deadlineExceeded();
                    }
                    throw unavailable();
                }
                signal.await(limitNanos - elapsed);
            }
        } catch (InterruptedException interrupted) {
            requests.close(tenant, requestId);
            Thread.currentThread().interrupt();
            throw unavailable();
        }
    }

    private static void checkDeadline(Instant callerDeadline) {
        if (callerDeadline != null && !Instant.now().isBefore(callerDeadline)) {
            throw deadlineExceeded();
        }
    }

    private static long remainingNanos(Instant callerDeadline) {
        Duration remaining = Duration.between(Instant.now(), callerDeadline);
        if (remaining.isZero() || remaining.isNegative()) {
            return 0L;
        }
        Duration cap = Duration.ofMillis(TIMEOUT_MILLIS);
        return remaining.compareTo(cap) >= 0 ? TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MILLIS) : remaining.toNanos();
    }

    private static Map<String, String> fields(String body) {
        Map<String, String> fields = new LinkedHashMap<>();
        try {
            JsonNode root = JSON.readTree(body);
            if (root != null && root.isObject()) {
                root.fieldNames().forEachRemaining(name -> {
                    if (root.get(name).isTextual()) {
                        fields.put(name, root.get(name).asText());
                    }
                });
            }
        } catch (IOException malformed) {
            return Map.of();
        }
        return fields;
    }

    private void delete(String key) {
        try {
            objects.deleteIfPresent(key);
        } catch (RuntimeException failure) {
            // The prefix's lifecycle rule removes what is left.
            LOG.warn("package preparation could not delete a staged object key={} failure={}", key,
                    failure.getMessage());
        }
    }

    /** Object storage and other unexpected failures are unavailability, as a Push member's would be. */
    private static RuntimeException storage(RuntimeException error) {
        if (error instanceof ManagedAgentException || error instanceof HarnessHttpFailure) {
            return error;
        }
        LOG.warn("package preparation is unavailable failure={}", error.getMessage(), error);
        return new ManagedAgentException(503, "package_preparation_unavailable", "Package preparation is unavailable.",
                error);
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(503, "package_preparation_unavailable", "Package preparation is unavailable.");
    }

    private static ManagedAgentException deadlineExceeded() {
        return new ManagedAgentException(504, "extension_import_deadline_exceeded",
                "Extension source import exceeded the caller deadline.");
    }
}
