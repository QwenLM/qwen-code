package com.alibaba.qwen.code.managedagent.example;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.channels.SeekableByteChannel;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.Objects;

/** Local immutable object store for the example's external-shell tool publication lane. */
@Component
@ConditionalOnProperty(prefix = "qwen.managed-agent.tool-publication",
        name = "enabled", havingValue = "true")
public final class ExampleToolPublicationObjectStore implements ToolPublicationObjectStore {
    private final Path root;

    ExampleToolPublicationObjectStore(
            @Value("${example.tool-publication-directory:/var/lib/qwen-managed-agent/tool-publications}")
            String directory) {
        this.root = Path.of(Objects.requireNonNull(directory, "directory")).toAbsolutePath().normalize();
        validateConfiguration();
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
    public InputStream open(String key) {
        return open(key, () -> {});
    }

    @Override
    public InputStream open(String key, Runnable guard) {
        guard.run();
        try {
            return Files.newInputStream(resolve(key));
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

    private Path resolve(String key) {
        if (key == null || key.isEmpty()) {
            throw new IllegalArgumentException("Tool publication key is required");
        }
        return root.resolve(DigestUtils.sha256Hex(key) + ".bin");
    }
}
