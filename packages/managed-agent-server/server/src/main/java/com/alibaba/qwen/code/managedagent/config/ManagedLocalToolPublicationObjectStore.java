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
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.time.Instant;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

final class ManagedLocalToolPublicationObjectStore implements ToolPublicationObjectStore {
    @FunctionalInterface
    interface LinkCreator {
        void create(Path link, Path probe) throws IOException;
    }

    private final Path root;
    private final LinkCreator linkCreator;

    ManagedLocalToolPublicationObjectStore(Path root) {
        this(root, Files::createLink);
    }

    ManagedLocalToolPublicationObjectStore(Path root, LinkCreator linkCreator) {
        this.root = Objects.requireNonNull(root, "root").toAbsolutePath().normalize();
        this.linkCreator = Objects.requireNonNull(linkCreator, "linkCreator");
        validateConfiguration();
        requireHardLinkSupport();
    }

    // Publication is atomic only via Files.createLink, so fail fast at startup on
    // a filesystem without hard links (FAT/FUSE/SMB) instead of per Shell command.
    private void requireHardLinkSupport() {
        Path probe = root.resolve(".tmp-" + UUID.randomUUID());
        Path link = root.resolve(".tmp-" + UUID.randomUUID());
        try {
            Files.createFile(probe);
            linkCreator.create(link, probe);
        } catch (UnsupportedOperationException error) {
            throw new IllegalStateException(
                    "Managed local tool publication directory does not support hard links: " + root, error);
        } catch (IOException error) {
            throw new IllegalStateException(
                    "Hard link probe failed in managed local tool publication directory"
                            + " (check directory permissions and disk space): " + root,
                    error);
        } finally {
            try {
                Files.deleteIfExists(link);
            } catch (IOException ignored) {
                // Reclaimed after the deletion grace on a later startup.
            }
            try {
                Files.deleteIfExists(probe);
            } catch (IOException ignored) {
                // Reclaimed after the deletion grace on a later startup.
            }
        }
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
            FileChannel staging = createStagingFile(temp);
            try {
                try (staging) {
                    ByteBuffer buffer = ByteBuffer.wrap(bytes);
                    while (buffer.hasRemaining()) {
                        staging.write(buffer);
                    }
                    staging.force(true);
                }
                // ATOMIC_MOVE can replace an existing object even without REPLACE_EXISTING.
                try {
                    Files.createLink(target, temp);
                } catch (FileAlreadyExistsException ignored) {
                    // Keep the original immutable object.
                    return;
                }
                if (root.getFileSystem().supportedFileAttributeViews().contains("posix")) {
                    try (FileChannel directory = FileChannel.open(root, StandardOpenOption.READ)) {
                        directory.force(true);
                    }
                }
            } finally {
                try {
                    Files.deleteIfExists(temp);
                } catch (IOException ignored) {
                    // Reclaimed after the deletion grace on a later startup.
                }
            }
        } catch (IOException | UnsupportedOperationException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE, error);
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
        } catch (NoSuchFileException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.NOT_FOUND, error);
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
        } catch (NoSuchFileException error) {
            throw new ToolPublicationStorageException(ToolPublicationStorageException.Reason.NOT_FOUND, error);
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

    private static FileChannel createStagingFile(Path temp) throws IOException {
        if (temp.getFileSystem().supportedFileAttributeViews().contains("posix")) {
            return FileChannel.open(temp, Set.of(StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE),
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
        }
        return FileChannel.open(temp, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
    }

    void removeStaleStagingFiles(Duration grace) throws IOException {
        if (grace == null || grace.isNegative()) {
            throw new IllegalStateException("Tool output deletion grace must be nonnegative");
        }
        Instant cutoff = Instant.now().minus(grace);
        try (var entries = Files.newDirectoryStream(root, ".tmp-*")) {
            for (Path path : entries) {
                if (!path.getFileName().toString().matches("\\.tmp-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}")) {
                    continue;
                }
                try {
                    var attrs = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                    if (attrs.isRegularFile() && attrs.lastModifiedTime().toInstant().isBefore(cutoff)) {
                        Files.deleteIfExists(path);
                    }
                } catch (IOException ignored) {
                    // Best effort, including a concurrent writer removing its own staging file.
                }
            }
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
