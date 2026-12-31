package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.MarkerFile;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Registration;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Root;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Scan;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SecureDirectoryStream;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributeView;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.HashMap;
import java.util.List;
import java.util.Set;

/**
 * Offline read-only verifier for a quiescent Linux Clone domain. Requires no concurrent directory writer or
 * mount mutator during verification; even a match never establishes writer exclusion.
 */
final class CloneInventoryReader {
    private static final Path MARKER = Path.of(WorkspaceStorageMarkers.FILE_NAME);

    private CloneInventoryReader() {}

    static boolean matches(Identity parent, String tenant, String actor, List<Registration> registrations,
            Scan first, Scan second) {
        if (!"Linux".equals(System.getProperty("os.name"))
                || !ClonePhysicalInventory.matches(parent, tenant, actor, registrations, first, second)) {
            return false;
        }
        Path path = Path.of(parent.root());
        try (var root = Files.newDirectoryStream(path.getRoot())) {
            return root instanceof SecureDirectoryStream<Path> secure && inspect(secure, path, 0, first);
        } catch (IOException | RuntimeException unavailable) {
            return false;
        }
    }

    private static boolean inspect(SecureDirectoryStream<Path> directory, Path path, int depth, Scan scan)
            throws IOException {
        if (depth < path.getNameCount()) {
            if (depth >= 64) {
                return false;
            }
            try (var child = directory.newDirectoryStream(path.getName(depth), LinkOption.NOFOLLOW_LINKS)) {
                var before = attributes(child);
                if (!inspect(child, path, depth + 1, scan)) {
                    return false;
                }
                var binding = directory.getFileAttributeView(path.getName(depth), BasicFileAttributeView.class,
                        LinkOption.NOFOLLOW_LINKS).readAttributes();
                return depth + 1 == path.getNameCount() ? unchanged(before, binding) && unchanged(before, attributes(child))
                        : before.fileKey().equals(binding.fileKey());
            }
        }
        if (!sameDirectory(directory, scan.before().identity())) {
            return false;
        }
        var expected = new HashMap<Path, Root>();
        for (Root root : scan.roots()) {
            expected.put(Path.of(root.name()), root);
        }
        for (Path entry : directory) {
            Path name = entry.getFileName();
            Root root = expected.remove(name);
            if (root == null) {
                return false;
            }
            try (var child = directory.newDirectoryStream(name, LinkOption.NOFOLLOW_LINKS)) {
                var before = attributes(child);
                if (!sameDirectory(child, root.before().identity()) || !markerMatches(child, root.marker())
                        || !unchanged(before, attributes(child)) || !unchanged(before, directory.getFileAttributeView(
                                name, BasicFileAttributeView.class, LinkOption.NOFOLLOW_LINKS).readAttributes())) {
                    return false;
                }
            }
        }
        if (!expected.isEmpty()) {
            return false;
        }
        for (Root root : scan.roots()) {
            Identity identity = root.before().identity();
            var binding = directory.getFileAttributeView(Path.of(root.name()), BasicFileAttributeView.class,
                    LinkOption.NOFOLLOW_LINKS).readAttributes();
            if (!binding.isDirectory() || !key(binding, identity.device(), identity.inode())
                    || !binding.creationTime().toInstant().toString().equals(identity.birthTime())) {
                return false;
            }
        }
        return true;
    }

    private static boolean markerMatches(SecureDirectoryStream<Path> child, MarkerFile marker) throws IOException {
        for (Path entry : child) {
            String name = entry.getFileName().toString();
            if (name.startsWith(WorkspaceStorageMarkers.FILE_NAME + ".") && name.endsWith(".tmp")) {
                return false;
            }
        }
        var view = child.getFileAttributeView(MARKER, BasicFileAttributeView.class, LinkOption.NOFOLLOW_LINKS);
        var before = view.readAttributes();
        byte[] expected = marker.json().getBytes(StandardCharsets.UTF_8);
        if (!before.isRegularFile() || before.size() != expected.length || !key(before, marker.device(), marker.inode())) {
            return false;
        }
        try (var channel = child.newByteChannel(MARKER, Set.of(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS))) {
            if (channel.size() != expected.length || !unchanged(before, view.readAttributes())) {
                return false;
            }
            ByteBuffer bytes = ByteBuffer.allocate(expected.length);
            while (bytes.hasRemaining()) {
                if (channel.read(bytes) <= 0) {
                    return false;
                }
            }
            return channel.size() == expected.length && channel.read(ByteBuffer.allocate(1)) == -1
                    && bytes.flip().equals(ByteBuffer.wrap(expected)) && unchanged(before, view.readAttributes());
        }
    }

    private static BasicFileAttributes attributes(SecureDirectoryStream<Path> directory) throws IOException {
        return directory.getFileAttributeView(BasicFileAttributeView.class).readAttributes();
    }

    private static boolean sameDirectory(SecureDirectoryStream<Path> directory, Identity identity) throws IOException {
        var attributes = attributes(directory);
        return attributes.isDirectory() && key(attributes, identity.device(), identity.inode())
                && attributes.creationTime().toInstant().toString().equals(identity.birthTime());
    }

    private static boolean key(BasicFileAttributes attributes, String device, String inode) {
        // Only accept the pinned Linux OpenJDK UnixFileKey representation; never reopen by absolute path.
        String expected = "(dev=" + Long.toHexString(Long.parseUnsignedLong(device))
                + ",ino=" + Long.parseUnsignedLong(inode) + ")";
        return expected.equals(String.valueOf(attributes.fileKey()));
    }

    private static boolean unchanged(BasicFileAttributes before, BasicFileAttributes after) {
        return before.fileKey().equals(after.fileKey()) && before.creationTime().equals(after.creationTime())
                && before.lastModifiedTime().equals(after.lastModifiedTime()) && before.size() == after.size();
    }
}
