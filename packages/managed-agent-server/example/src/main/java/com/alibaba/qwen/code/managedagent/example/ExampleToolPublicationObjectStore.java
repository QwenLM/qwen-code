package com.alibaba.qwen.code.managedagent.example;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.annotation.PreDestroy;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.channels.Channels;
import java.nio.channels.SeekableByteChannel;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Local immutable object store for the example's external-shell tool publication and linked package lanes.
 *
 * <p>Signed GET/PUT links are served on container loopback ({@code 127.0.0.1}) for the local Compose bridge
 * example, where the {@code harness} service shares {@code example}'s network namespace via
 * {@code network_mode: service:example}.
 */
@Component
@ConditionalOnProperty(prefix = "qwen.managed-agent.tool-publication",
        name = "enabled", havingValue = "true")
public final class ExampleToolPublicationObjectStore implements ToolPublicationObjectStore, AutoCloseable {
    private static final Logger LOG = LoggerFactory.getLogger(ExampleToolPublicationObjectStore.class);
    private static final String OBJECT_PATH_PREFIX = "/objects/";
    private final Path root;
    private final Map<String, Grant> grants = new ConcurrentHashMap<>();
    private final HttpServer linkServer;
    private final ExecutorService linkExecutor;

    ExampleToolPublicationObjectStore(
            @Value("${example.tool-publication-directory:/var/lib/qwen-managed-agent/tool-publications}")
            String directory) {
        this.root = Path.of(Objects.requireNonNull(directory, "directory")).toAbsolutePath().normalize();
        validateConfiguration();
        this.linkExecutor = Executors.newVirtualThreadPerTaskExecutor();
        try {
            this.linkServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            this.linkServer.setExecutor(this.linkExecutor);
            this.linkServer.createContext(OBJECT_PATH_PREFIX, this::handleSignedLink);
            this.linkServer.start();
        } catch (IOException error) {
            this.linkExecutor.close();
            throw new IllegalStateException("Local signed object server failed to start", error);
        }
    }

    @PreDestroy
    @Override
    public void close() {
        linkServer.stop(0);
        linkExecutor.close();
    }

    @Override
    public void validateConfiguration() {
        try {
            Files.createDirectories(root);
            if (!Files.isDirectory(root) || !Files.isWritable(root)) {
                throw new IllegalStateException("Tool publication directory is not writable: " + root);
            }
        } catch (IOException error) {
            throw new IllegalStateException("Tool publication directory is unavailable: " + root, error);
        }
    }

    @Override
    public void putIfAbsent(String key, byte[] bytes) {
        Path path = resolve(key);
        try {
            Files.write(path, bytes, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
        } catch (FileAlreadyExistsException ignored) {
            // Immutable create: keep the original bytes on retry.
        } catch (IOException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE, error);
        }
    }

    @Override
    public URI presign(String key, String method, Instant expiresAt) {
        resolve(key);
        if (!"GET".equals(method) && !"PUT".equals(method)) {
            throw new IllegalArgumentException("Unsupported presign method: " + method);
        }
        Objects.requireNonNull(expiresAt, "expiresAt");
        Instant now = Instant.now();
        grants.entrySet().removeIf(entry -> now.isAfter(entry.getValue().expiresAt()));
        String token = UUID.randomUUID().toString();
        grants.put(token, new Grant(key, method, expiresAt));
        return URI.create("http://127.0.0.1:" + linkServer.getAddress().getPort() + OBJECT_PATH_PREFIX + token);
    }

    @Override
    public InputStream open(String key) {
        return open(key, () -> {});
    }

    @Override
    public InputStream open(String key, Runnable guard) {
        guard.run();
        try {
            return Files.newInputStream(resolve(key));
        } catch (NoSuchFileException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.NOT_FOUND, error);
        } catch (IOException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE, error);
        }
    }

    @Override
    public InputStream openRange(String key, long offset, long length, Runnable guard) {
        if (offset < 0 || length < 0 || length > Integer.MAX_VALUE) {
            throw new IllegalArgumentException("Invalid object range");
        }
        if (length == 0) {
            return new ByteArrayInputStream(new byte[0]);
        }
        guard.run();
        Path path = resolve(key);
        try (SeekableByteChannel channel = Files.newByteChannel(path, StandardOpenOption.READ)) {
            long size = channel.size();
            if (offset >= size) {
                throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE,
                        new IOException("Range offset exceeds object size"));
            }
            int count = (int) Math.min(length, size - offset);
            byte[] slice = new byte[count];
            channel.position(offset);
            ByteBuffer buffer = ByteBuffer.wrap(slice);
            while (buffer.hasRemaining()) {
                int read = channel.read(buffer);
                if (read < 0) {
                    break;
                }
            }
            return new ByteArrayInputStream(slice, 0, buffer.position());
        } catch (ToolPublicationStorageException error) {
            throw error;
        } catch (NoSuchFileException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.NOT_FOUND, error);
        } catch (IOException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE, error);
        }
    }

    @Override
    public void deleteIfPresent(String key) {
        try {
            Files.deleteIfExists(resolve(key));
        } catch (IOException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE, error);
        }
    }

    private void handleSignedLink(HttpExchange exchange) {
        String requestMethod = exchange.getRequestMethod();
        String key = null;
        try (exchange) {
            try {
                String rawPath = exchange.getRequestURI().getPath();
                String token = rawPath != null && rawPath.startsWith(OBJECT_PATH_PREFIX)
                        ? rawPath.substring(OBJECT_PATH_PREFIX.length()) : "";
                Grant grant = grants.get(token);
                if (grant == null || Instant.now().isAfter(grant.expiresAt())) {
                    grants.remove(token);
                    exchange.sendResponseHeaders(403, -1);
                    return;
                }
                key = grant.key();
                if (!grant.method().equals(requestMethod)) {
                    exchange.sendResponseHeaders(405, -1);
                    return;
                }
                if ("GET".equals(grant.method())) {
                    Path path = resolve(key);
                    try (SeekableByteChannel channel = Files.newByteChannel(path, StandardOpenOption.READ)) {
                        long length = channel.size();
                        exchange.getResponseHeaders().set("Content-Type", "application/octet-stream");
                        exchange.sendResponseHeaders(200, length);
                        try (InputStream input = Channels.newInputStream(channel);
                                OutputStream output = exchange.getResponseBody()) {
                            input.transferTo(output);
                        }
                    } catch (NoSuchFileException missing) {
                        exchange.sendResponseHeaders(404, -1);
                    }
                    return;
                }
                String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
                if (contentType == null || !"application/octet-stream".equalsIgnoreCase(contentType.trim())) {
                    exchange.sendResponseHeaders(415, -1);
                    return;
                }
                byte[] bytes = readBounded(exchange.getRequestBody());
                if (bytes == null) {
                    exchange.sendResponseHeaders(413, -1);
                    return;
                }
                putIfAbsent(key, bytes);
                exchange.sendResponseHeaders(200, -1);
            } catch (IOException | RuntimeException error) {
                LOG.warn("Local signed object link failed method={} key={} failure={}",
                        requestMethod, key, error.getMessage(), error);
                if (exchange.getResponseCode() == -1) {
                    try {
                        exchange.sendResponseHeaders(500, -1);
                    } catch (IOException ignored) {
                        // Connection already closed while writing failure status.
                    }
                }
            }
        }
    }

    private static byte[] readBounded(InputStream input) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[64 * 1024];
        long total = 0;
        int read;
        while ((read = input.read(buffer)) != -1) {
            total += read;
            if (total > ManagedExtensionPackages.MAX_ARCHIVE_BYTES) {
                return null;
            }
            output.write(buffer, 0, read);
        }
        return output.toByteArray();
    }

    private Path resolve(String key) {
        if (key == null || key.isEmpty()) {
            throw new IllegalArgumentException("Tool publication key is required");
        }
        return root.resolve(DigestUtils.sha256Hex(key) + ".bin");
    }

    private record Grant(String key, String method, Instant expiresAt) {
    }
}
