package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import org.apache.commons.codec.digest.DigestUtils;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.SeekableByteChannel;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.FileSystemException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

final class ManagedLocalToolPublicationObjectStore implements ToolPublicationObjectStore {
    private final Path root;

    ManagedLocalToolPublicationObjectStore(Path root) {
        this.root = Objects.requireNonNull(root, "root").toAbsolutePath().normalize();
        validateConfiguration();
    }

    @Override
    public void validateConfiguration() {
        if (!Files.exists(root, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(root)
                || !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)
                || !Files.isWritable(root)) {
            throw new IllegalStateException("Managed local tool publication directory is unavailable: " + root);
        }
    }

    @Override
    public void putIfAbsent(String key, byte[] bytes) {
        Objects.requireNonNull(bytes, "bytes");
        Path target = resolve(key);
        Path temp = root.resolve(".tmp-" + UUID.randomUUID());
        try {
            writePrivateFile(temp, bytes);
            try {
                Files.createLink(target, temp);
            } catch (FileAlreadyExistsException existing) {
                throw existing;
            } catch (UnsupportedOperationException | FileSystemException unsupported) {
                writeTargetDirectly(target, bytes);
            }
            try (FileChannel directory = FileChannel.open(root, StandardOpenOption.READ)) {
                directory.force(true);
            }
        } catch (FileAlreadyExistsException ignored) {
            // Immutable create: preserve the original committed bytes on retry.
        } catch (IOException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE, error);
        } finally {
            try {
                Files.deleteIfExists(temp);
            } catch (IOException ignored) {
                // Best-effort cleanup of unlinked staging file.
            }
        }
    }

    @Override
    public long objectSize(String key) {
        Path path = resolve(key);
        try {
            BasicFileAttributes attrs = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (!attrs.isRegularFile() || attrs.isSymbolicLink()) {
                throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE,
                        new IOException("Tool publication object is not a regular file"));
            }
            return attrs.size();
        } catch (ToolPublicationStorageException error) {
            throw error;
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
        Objects.requireNonNull(guard, "guard");
        Path path = resolve(key);
        guard.run();
        try {
            rejectSymlink(path);
            return Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS);
        } catch (ToolPublicationStorageException error) {
            throw error;
        } catch (IOException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE, error);
        }
    }

    @Override
    public InputStream openRange(String key, long offset, long length, Runnable guard) {
        Objects.requireNonNull(guard, "guard");
        if (offset < 0 || length < 0 || length > Integer.MAX_VALUE) {
            throw new IllegalArgumentException("Invalid object range");
        }
        Path path = resolve(key);
        guard.run();
        try {
            rejectSymlink(path);
            try (SeekableByteChannel channel = Files.newByteChannel(
                    path, Set.of(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS))) {
                long size = channel.size();
                if (length == 0) {
                    if (offset > size) {
                        throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE,
                                new IOException("Range offset exceeds object size"));
                    }
                    return new ByteArrayInputStream(new byte[0]);
                }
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
            }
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

    private void writeTargetDirectly(Path target, byte[] bytes) throws IOException {
        try {
            writePrivateFile(target, bytes);
        } catch (FileAlreadyExistsException existing) {
            throw existing;
        } catch (IOException error) {
            try {
                Files.deleteIfExists(target);
            } catch (IOException cleanup) {
                error.addSuppressed(cleanup);
            }
            throw error;
        }
    }

    private void writePrivateFile(Path file, byte[] bytes) throws IOException {
        try (FileChannel channel = FileChannel.open(
                file,
                Set.of(StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))) {
            writeAll(channel, bytes);
            channel.force(true);
        } catch (UnsupportedOperationException unsupported) {
            try (FileChannel channel = FileChannel.open(
                    file, Set.of(StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE))) {
                writeAll(channel, bytes);
                channel.force(true);
            }
        }
    }

    private static void writeAll(SeekableByteChannel channel, byte[] bytes) throws IOException {
        ByteBuffer buffer = ByteBuffer.wrap(bytes);
        while (buffer.hasRemaining()) {
            channel.write(buffer);
        }
    }

    private static void rejectSymlink(Path path) throws IOException {
        BasicFileAttributes attrs = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        if (attrs.isSymbolicLink() || !attrs.isRegularFile()) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE,
                    new IOException("Tool publication object must be a regular non-symlink file"));
        }
    }

    private Path resolve(String key) {
        if (key == null || key.isEmpty()) {
            throw new IllegalArgumentException("Tool publication key is required");
        }
        return root.resolve(DigestUtils.sha256Hex(key) + ".bin");
    }
}
