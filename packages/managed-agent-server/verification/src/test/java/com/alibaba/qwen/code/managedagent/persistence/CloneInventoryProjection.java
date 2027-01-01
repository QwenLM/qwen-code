package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Directory;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.MarkerFile;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Registration;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Root;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Scan;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

final class CloneInventoryProjection {
    enum Diagnostic { HOLD_MATCH, HOLD_REJECT }

    record Domain(String runtimeHostId, String storageHostId, long mount, Identity parent) {}

    private CloneInventoryProjection() {}

    static Diagnostic compare(byte[] frame, Path creationRoot, Domain expected, Domain observed,
            String tenant, String actor, List<Registration> registrations) {
        try {
            require(expected.equals(observed) && expected.runtimeHostId().matches("[0-9a-f]{32}")
                    && expected.storageHostId().matches("[0-9a-f]{64}") && expected.mount() > 0);
            Identity parent = expected.parent();
            require(expected.storageHostId().equals(parent.hostId()) && creationRoot.isAbsolute()
                    && creationRoot.normalize().equals(creationRoot)
                    && creationRoot.resolve(ManagedSchemaKeys.key(tenant)).toString().equals(parent.root()));
            require(registrations.size() <= 1024);
            var rows = List.copyOf(registrations);
            var names = rows.stream().map(row -> row.reservation().receiptKey()).sorted().toList();
            var scans = decode(frame, expected, names);
            if (CloneInventoryReader.matches(parent, tenant, actor, rows, scans.getFirst(), scans.getLast())) {
                return Diagnostic.HOLD_MATCH;
            }
        } catch (RuntimeException | CharacterCodingException invalid) {
            return Diagnostic.HOLD_REJECT;
        }
        return Diagnostic.HOLD_REJECT;
    }

    static List<Scan> decode(byte[] frame, Domain domain, List<String> receipts) throws CharacterCodingException {
        require(frame.length >= 292 && frame.length <= 9 * 1024 * 1024);
        var input = ByteBuffer.wrap(frame.clone());
        require(input.getInt() == 0x43495631 && input.getInt() == input.remaining() && input.remaining() % 2 == 0);
        int half = input.remaining() / 2;
        var first = input.slice(input.position(), half);
        var second = input.slice(input.position() + half, half);
        require(first.equals(second));
        return List.of(round(first, domain, receipts), round(second, domain, receipts));
    }

    private static Scan round(ByteBuffer input, Domain domain, List<String> receipts) throws CharacterCodingException {
        int count = Short.toUnsignedInt(input.getShort());
        require(count <= 1024 && count == receipts.size());
        String parent = domain.parent().root();
        Directory directory = directory(input, domain, parent);
        require(directory.identity().equals(domain.parent()));
        var roots = new ArrayList<Root>(count);
        String previous = "";
        for (String receipt : receipts) {
            require(receipt.compareTo(previous) > 0 && receipt.matches("[0-9a-f]{64}")
                    && input.remaining() >= 64
                    && input.slice(input.position(), 64).equals(StandardCharsets.US_ASCII.encode(receipt)));
            previous = receipt;
            input.position(input.position() + 64);
            Directory child = directory(input, domain, Path.of(parent).resolve(receipt).toString());
            Stamp marker = stamp(input, domain, 0100000);
            require(marker.links() == 1 && marker.size() >= 1 && marker.size() <= 4096);
            int length = (int) marker.size();
            require(input.remaining() >= length);
            String json = StandardCharsets.UTF_8.newDecoder().decode(input.slice(input.position(), length)).toString();
            input.position(input.position() + length);
            var file = new MarkerFile(WorkspaceStorageMarkers.FILE_NAME, domain.parent().device(), marker.inode(),
                    marker.change(), true, 1, json);
            roots.add(new Root(receipt, child, child, file, false));
        }
        require(!input.hasRemaining());
        return new Scan(directory, directory, roots, true);
    }

    private static Directory directory(ByteBuffer input, Domain domain, String path) {
        Stamp before = stamp(input, domain, 0040000);
        require(before.equals(stamp(input, domain, 0040000)));
        var identity = new Identity(path, domain.storageHostId(), domain.parent().device(), before.inode(),
                before.birth().toString());
        return new Directory(identity, before.change(), true);
    }

    private record Stamp(String inode, int links, long size, Instant birth, Instant change) {}

    private static Stamp stamp(ByteBuffer input, Domain domain, int kind) {
        require(input.remaining() >= 70);
        long device = input.getLong();
        long inode = input.getLong();
        require(device != 0 && Long.toUnsignedString(device).equals(domain.parent().device()) && inode != 0
                && input.getLong() == domain.mount());
        int links = input.getInt();
        require(links != 0 && Short.toUnsignedInt(input.getShort()) == kind);
        return new Stamp(Long.toUnsignedString(inode), links, input.getLong(), time(input), time(input));
    }

    private static Instant time(ByteBuffer input) {
        long seconds = input.getLong();
        long nanos = input.getLong();
        require(seconds > 0 && seconds <= 31556889864403199L && nanos >= 0 && nanos < 1_000_000_000);
        return Instant.ofEpochSecond(seconds, nanos);
    }

    private static void require(boolean valid) {
        if (!valid) {
            throw new IllegalArgumentException("Invalid offline inventory");
        }
    }
}
