package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Observation;
import com.alibaba.qwen.code.managedagent.persistence.CloneInventoryProjection.Domain;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Registration;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitClone.Reservation;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageMarkers.Marker;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

import static com.alibaba.qwen.code.managedagent.persistence.CloneInventoryProjection.Diagnostic.HOLD_MATCH;
import static com.alibaba.qwen.code.managedagent.persistence.CloneInventoryProjection.Diagnostic.HOLD_REJECT;
import static com.alibaba.qwen.code.managedagent.persistence.CloneInventoryProjection.compare;
import static com.alibaba.qwen.code.managedagent.persistence.CloneInventoryProjection.decode;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CloneInventoryProjectionTest {
    private static final String MACHINE = "b".repeat(32);
    private static final String HOST = "a".repeat(64);
    private static final String OPERATION = "11111111-1111-4111-8111-111111111111";
    private static final long MAX_SECONDS = 31556889864403199L;
    private static final Identity PARENT = new Identity("/lab/" + ManagedSchemaKeys.key("tenant"), HOST,
            "18446744073709551615", "1", "1970-01-01T00:00:01.123456789Z");
    private static final Domain PIN = new Domain(MACHINE, HOST, 7, PARENT);
    private static final List<String> NAMES = List.of(reservation(PARENT).receiptKey());

    private static Reservation reservation(Identity parent) {
        return new Reservation("tenant", "actor", "demo", "https://github.com/a/b", OPERATION,
                LocalStorageOwners.physicalKey(parent));
    }

    private static byte[] vector() throws Exception {
        try (var stream = CloneInventoryProjectionTest.class.getResourceAsStream("/inventory-v1.hex")) {
            return HexFormat.of().parseHex(new String(stream.readAllBytes(), StandardCharsets.US_ASCII)
                    .replaceAll("\\s", ""));
        }
    }

    @Test
    void preservesUnsignedBitsNanosAndNonCanonicalMarker() throws Exception {
        var scans = decode(vector(), PIN, NAMES);
        assertThat(scans).hasSize(2);
        assertThat(scans.getFirst()).isEqualTo(scans.getLast()).isNotSameAs(scans.getLast());
        var root = scans.getFirst().roots().getFirst();
        assertThat(root.before().identity()).isEqualTo(new Identity(PARENT.root() + "/" + NAMES.getFirst(), HOST,
                PARENT.device(), "9223372036854775808", PARENT.birthTime()));
        assertThat(root.marker().changeTime()).isEqualTo(Instant.ofEpochSecond(2, 999999999));
        assertThat(root.marker().json()).isEqualTo("\"é\"\n");
    }

    @Test
    void rejectsIncompleteOrDivergentRounds() throws Exception {
        byte[] frame = vector();
        for (int length : new int[] {0, 429, 849, 851}) {
            assertThatThrownBy(() -> decode(Arrays.copyOf(frame, length), PIN, NAMES))
                    .isInstanceOf(IllegalArgumentException.class);
        }
        for (int offset : new int[] {3, 7, 10, 428}) {
            byte[] changed = frame.clone();
            changed[offset] ^= 1;
            assertThatThrownBy(() -> decode(changed, PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);
        }
        byte[] odd = Arrays.copyOf(frame, frame.length + 1);
        ByteBuffer.wrap(odd).putInt(4, odd.length - 8);
        assertThatThrownBy(() -> decode(odd, PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);
        var padded = ByteBuffer.allocate(852).putInt(0x43495631).putInt(844);
        padded.put(frame, 8, 421).put((byte) 0).put(frame, 429, 421).put((byte) 0);
        assertThatThrownBy(() -> decode(padded.array(), PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> decode(frame, PIN, List.of("../outside"))).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> decode(frame, PIN, List.of())).isInstanceOf(IllegalArgumentException.class);
        var alias = new Identity(PARENT.root(), HOST, PARENT.device(), PARENT.inode(),
                "1970-01-01T00:00:01.123456789+00:00");
        assertThat(Instant.parse(alias.birthTime())).isEqualTo(Instant.parse(PARENT.birthTime()));
        assertThatThrownBy(() -> decode(frame, new Domain(MACHINE, HOST, 7, alias), NAMES))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void checksDeclaredCountMarkerBoundsAndBirthSeconds() throws Exception {
        byte[] full = frame(PARENT, NAMES, PARENT, PARENT, new byte[4096], 7);
        assertThat(decode(full, PIN, NAMES).getFirst().roots().getFirst().marker().json()).hasSize(4096);
        byte[] tooLong = frame(PARENT, NAMES, PARENT, PARENT, new byte[4097], 7);
        assertThatThrownBy(() -> decode(tooLong, PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);

        var wrongCount = ByteBuffer.wrap(vector()).putShort(8, (short) 2).putShort(429, (short) 2);
        assertThatThrownBy(() -> decode(wrongCount.array(), PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);
        var zeroSeconds = ByteBuffer.wrap(vector()).putLong(392, 0).putLong(813, 0);
        assertThatThrownBy(() -> decode(zeroSeconds.array(), PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void rejectsMalformedFramesWithIllegalArgumentException() throws Exception {
        byte[] base = vector();
        byte[] beyond = base.clone();
        for (int offset : new int[] {48, 118, 469, 539}) {
            ByteBuffer.wrap(beyond).putLong(offset, MAX_SECONDS + 1);
        }
        assertThatThrownBy(() -> decode(beyond, PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);

        byte[] maximum = base.clone();
        for (int offset : new int[] {48, 118, 469, 539}) {
            ByteBuffer.wrap(maximum).putLong(offset, MAX_SECONDS);
        }
        var maxParent = new Identity(PARENT.root(), HOST, PARENT.device(), PARENT.inode(),
                Instant.ofEpochSecond(MAX_SECONDS, 123456789).toString());
        assertThat(decode(maximum, new Domain(MACHINE, HOST, 7, maxParent), NAMES)).hasSize(2);

        assertThatThrownBy(() -> decode(cut(base, 150), PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> decode(cut(base, 400), PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);

        byte[] longMarker = base.clone();
        ByteBuffer.wrap(longMarker).putLong(384, 4096).putLong(805, 4096);
        assertThatThrownBy(() -> decode(longMarker, PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void rejectsExcessiveLengthAndCountBeforeDecodingMarkers() {
        byte[] invalid = frame(PARENT, NAMES, PARENT, PARENT, new byte[] {(byte) 0xff}, 7);
        assertThatThrownBy(() -> decode(invalid, PIN, NAMES)).isInstanceOf(CharacterCodingException.class);

        int half = (invalid.length - 8) / 2;
        var oversized = ByteBuffer.allocate(9 * 1024 * 1024 + 2);
        oversized.putInt(0x43495631).putInt(oversized.capacity() - 8);
        oversized.put(invalid, 8, half);
        oversized.position(8 + (oversized.capacity() - 8) / 2).put(invalid, 8, half);
        assertThatThrownBy(() -> decode(oversized.array(), PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);

        ByteBuffer.wrap(invalid).putShort(8, (short) 1025).putShort(8 + half, (short) 1025);
        assertThatThrownBy(() -> decode(invalid, PIN, Collections.nCopies(1025, NAMES.getFirst())))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void requiresStrictReceiptOrderEvenWhenTheFrameAndListAgree() throws Exception {
        String first = "a".repeat(64);
        String last = "b".repeat(64);
        var sorted = List.of(first, last);
        byte[] bytes = {1};
        assertThat(decode(frame(PARENT, sorted, PARENT, PARENT, bytes, 7), PIN, sorted).getFirst().roots())
                .extracting(root -> root.name()).containsExactly(first, last);
        for (var names : List.of(List.of(last, first), List.of(first, first), List.of("A".repeat(64)))) {
            byte[] frame = frame(PARENT, names, PARENT, PARENT, bytes, 7);
            assertThatThrownBy(() -> decode(frame, PIN, names)).isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void checksBothIdenticalRoundsBeforeDiscardingMetadata() throws Exception {
        for (int offset : new int[] {8, 34, 150, 214, 354, 370, 378, 382, 384, 400, 425}) {
            byte[] frame = vector();
            frame[offset] ^= (byte) 0xff;
            frame[offset + 421] = frame[offset];
            assertThatThrownBy(() -> decode(frame, PIN, NAMES)).as("offset %s", offset)
                    .isInstanceOfAny(IllegalArgumentException.class, CharacterCodingException.class);
        }
        for (long nanos : new long[] {-1, 1_000_000_000, 1L << 32}) {
            var frame = ByteBuffer.wrap(vector());
            frame.putLong(400, nanos).putLong(821, nanos);
            assertThatThrownBy(() -> decode(frame.array(), PIN, NAMES)).isInstanceOf(IllegalArgumentException.class);
        }
    }

    private static Identity identity(Path path) throws Exception {
        var stat = Files.readAttributes(path, "unix:dev,ino,creationTime");
        return new Identity(path.toString(), HOST, Long.toUnsignedString((Long) stat.get("dev")),
                Long.toUnsignedString((Long) stat.get("ino")), ((FileTime) stat.get("creationTime")).toInstant().toString());
    }

    private static void stamp(ByteBuffer out, Identity id, int kind, int size, long mount) {
        Instant birth = Instant.parse(id.birthTime());
        out.putLong(Long.parseUnsignedLong(id.device())).putLong(Long.parseUnsignedLong(id.inode())).putLong(mount)
                .putInt(1).putShort((short) kind).putLong(size).putLong(birth.getEpochSecond()).putLong(birth.getNano())
                .putLong(2).putLong(0);
    }

    private static byte[] emptyFrame(Identity parent, long mount) {
        var frame = ByteBuffer.allocate(292).putInt(0x43495631).putInt(284);
        for (int i = 0; i < 2; i++) {
            frame.putShort((short) 0);
            stamp(frame, parent, 0040000, 4096, mount);
            stamp(frame, parent, 0040000, 4096, mount);
        }
        return frame.array();
    }

    private static byte[] cut(byte[] frame, int half) {
        byte[] out = new byte[8 + 2 * half];
        ByteBuffer.wrap(out).putInt(0x43495631).putInt(2 * half);
        System.arraycopy(frame, 8, out, 8, half);
        System.arraycopy(frame, 8, out, 8 + half, half);
        return out;
    }

    private record Entry(Identity child, Identity marker, byte[] bytes) {}

    private static byte[] frame(Identity parent, Map<String, Entry> entries, long mount) {
        int length = 2 * (142 + entries.values().stream()
                .mapToInt(entry -> 274 + entry.bytes().length).sum());
        var frame = ByteBuffer.allocate(length + 8).putInt(0x43495631).putInt(length);
        for (int i = 0; i < 2; i++) {
            frame.putShort((short) entries.size());
            stamp(frame, parent, 0040000, 4096, mount);
            stamp(frame, parent, 0040000, 4096, mount);
            for (var entry : new TreeMap<>(entries).entrySet()) {
                frame.put(entry.getKey().getBytes(StandardCharsets.US_ASCII));
                var value = entry.getValue();
                stamp(frame, value.child(), 0040000, 4096, mount);
                stamp(frame, value.child(), 0040000, 4096, mount);
                stamp(frame, value.marker(), 0100000, value.bytes().length, mount);
                frame.put(value.bytes());
            }
        }
        return frame.array();
    }

    private static byte[] frame(Identity parent, List<String> names, Identity child, Identity marker, byte[] bytes,
            long mount) {
        int length = 2 * (142 + names.size() * (274 + bytes.length));
        var frame = ByteBuffer.allocate(length + 8).putInt(0x43495631).putInt(length);
        for (int i = 0; i < 2; i++) {
            frame.putShort((short) names.size());
            stamp(frame, parent, 0040000, 4096, mount);
            stamp(frame, parent, 0040000, 4096, mount);
            for (String name : names) {
                frame.put(name.getBytes(StandardCharsets.US_ASCII));
                stamp(frame, child, 0040000, 4096, mount);
                stamp(frame, child, 0040000, 4096, mount);
                stamp(frame, marker, 0100000, bytes.length, mount);
                frame.put(bytes);
            }
        }
        return frame.array();
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void rereadsOnlyThePinnedTenantAndRegisteredChild(@TempDir Path base) throws Exception {
        Path parent = Files.createDirectory(base.resolve(ManagedSchemaKeys.key("tenant")));
        Identity pin = identity(parent);
        Domain domain = new Domain(MACHINE, HOST, 7, pin);
        byte[] empty = emptyFrame(pin, 7);
        assertThat(compare(empty, base, domain, domain, "tenant", "actor", List.of())).isEqualTo(HOLD_MATCH);
        var badRuntime = new Domain("not-a-machine-id", HOST, 7, pin);
        assertThat(compare(empty, base, badRuntime, badRuntime, "tenant", "actor", List.of())).isEqualTo(HOLD_REJECT);
        var zero = new Domain(MACHINE, HOST, 0, pin);
        assertThat(compare(emptyFrame(pin, 0), base, zero, zero, "tenant", "actor", List.of())).isEqualTo(HOLD_REJECT);
        for (var other : List.of(new Domain("c".repeat(32), HOST, 7, pin), new Domain(MACHINE, "d".repeat(64), 7, pin),
                new Domain(MACHINE, HOST, 8, pin), new Domain(MACHINE, HOST, 7, null))) {
            assertThat(compare(empty, base, domain, other, "tenant", "actor", List.of())).isEqualTo(HOLD_REJECT);
        }
        assertThat(compare(empty, parent, domain, domain, "tenant", "actor", List.of())).isEqualTo(HOLD_REJECT);
        assertThat(compare(empty, base, domain, domain, "other", "actor", List.of())).isEqualTo(HOLD_REJECT);
        var reservation = reservation(pin);
        String name = reservation.receiptKey();
        Path child = Files.createDirectory(parent.resolve(name));
        assertThat(compare(empty, base, domain, domain, "tenant", "actor", List.of())).isEqualTo(HOLD_REJECT);
        Identity id = identity(child);
        var owner = new Marker(2, "tenant", "created-" + name, id.root(), HOST, id.device(), id.inode(), id.birthTime(),
                "22222222-2222-4222-8222-222222222222");
        var job = new Observation("succeeded", 1, name, reservation.parentId(), LocalStorageOwners.physicalKey(id));
        String mountRegistrationId = "22222222-2222-4222-8222-222222222222";
        var rows = List.of(new Registration(reservation, job, "LOCAL", "REGISTERED", "READY", 1, OPERATION,
                mountRegistrationId, owner, "workspace-" + name, "ACTIVE", "actor", "OWNER"));
        byte[] bytes = new ObjectMapper().writeValueAsBytes(owner);
        Path file = Files.write(child.resolve(WorkspaceStorageMarkers.FILE_NAME), bytes);
        byte[] frame = frame(pin, List.of(name), id, identity(file), bytes, 7);
        assertThat(compare(frame, base, domain, domain, "tenant", "actor", rows)).isEqualTo(HOLD_MATCH);
        var wrongMount = List.of(new Registration(reservation, job, "LOCAL", "REGISTERED", "READY", 1, OPERATION,
                "33333333-3333-4333-8333-333333333333", owner, "workspace-" + name, "ACTIVE", "actor", "OWNER"));
        assertThat(compare(frame, base, domain, domain, "tenant", "actor", wrongMount)).isEqualTo(HOLD_REJECT);
        bytes[0] = ' ';
        Files.write(file, bytes);
        assertThat(compare(frame, base, domain, domain, "tenant", "actor", rows)).isEqualTo(HOLD_REJECT);
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void comparesPublisherBytesForSupplementaryPaths(@TempDir Path temp) throws Exception {
        Path base = Files.createDirectory(temp.resolve("🐚"));
        Path parent = Files.createDirectory(base.resolve(ManagedSchemaKeys.key("tenant")));
        Identity pin = identity(parent);
        var reservation = reservation(pin);
        String name = reservation.receiptKey();
        Path child = Files.createDirectory(parent.resolve(name));
        Identity id = identity(child);
        String mount = "22222222-2222-4222-8222-222222222222";
        var owner = new Marker(2, "tenant", "created-" + name, id.root(), HOST, id.device(), id.inode(), id.birthTime(),
                mount);
        var job = new Observation("succeeded", 1, name, reservation.parentId(), LocalStorageOwners.physicalKey(id));
        var rows = List.of(new Registration(reservation, job, "LOCAL", "REGISTERED", "READY", 1, OPERATION, mount, owner,
                "workspace-" + name, "ACTIVE", "actor", "OWNER"));
        var domain = new Domain(MACHINE, HOST, 7, pin);
        Path marker = child.resolve(WorkspaceStorageMarkers.FILE_NAME);
        new WorkspaceStorageMarkers(new ObjectMapper()).publish(child, owner);
        byte[] escaped = Files.readAllBytes(marker);
        assertThat(new String(escaped, StandardCharsets.UTF_8)).contains("\\uD83D\\uDC1A");
        assertThat(compare(frame(pin, List.of(name), id, identity(marker), escaped, 7), base, domain, domain, "tenant", "actor", rows))
                .isEqualTo(HOLD_MATCH);
        byte[] literal = new ObjectMapper().writeValueAsString(owner).getBytes(StandardCharsets.UTF_8);
        assertThat(new String(literal, StandardCharsets.UTF_8)).contains("🐚");
        Files.write(marker, literal);
        assertThat(compare(frame(pin, List.of(name), id, identity(marker), literal, 7), base, domain, domain, "tenant", "actor", rows))
                .isEqualTo(HOLD_REJECT);
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void sortsReversedRegistrationsForTwoChildren(@TempDir Path base) throws Exception {
        Path parent = Files.createDirectory(base.resolve(ManagedSchemaKeys.key("tenant")));
        Identity pin = identity(parent);
        Domain domain = new Domain(MACHINE, HOST, 7, pin);
        var reservations = new ArrayList<>(List.of(
                new Reservation("tenant", "actor", "demo", "https://github.com/a/b", OPERATION,
                        LocalStorageOwners.physicalKey(pin)),
                new Reservation("tenant", "actor", "demo", "https://github.com/a/b",
                        "22222222-2222-4222-8222-222222222222", LocalStorageOwners.physicalKey(pin))));
        reservations.sort(Comparator.comparing(Reservation::receiptKey));
        var entries = new HashMap<String, Entry>();
        var rows = new ArrayList<Registration>();
        for (int i = 0; i < reservations.size(); i++) {
            Reservation reservation = reservations.get(i);
            String name = reservation.receiptKey();
            Path child = Files.createDirectory(parent.resolve(name));
            Identity id = identity(child);
            String mount = i == 0 ? "44444444-4444-4444-8444-444444444444"
                    : "55555555-5555-4555-8555-555555555555";
            var owner = new Marker(2, "tenant", "created-" + name, id.root(), HOST, id.device(), id.inode(),
                    id.birthTime(), mount);
            new WorkspaceStorageMarkers(new ObjectMapper()).publish(child, owner);
            Path marker = child.resolve(WorkspaceStorageMarkers.FILE_NAME);
            byte[] bytes = Files.readAllBytes(marker);
            entries.put(name, new Entry(id, identity(marker), bytes));
            var job = new Observation("succeeded", 1, name, reservation.parentId(), LocalStorageOwners.physicalKey(id));
            rows.add(new Registration(reservation, job, "LOCAL", "REGISTERED", "READY", 1,
                    reservation.registrationId(), mount, owner, "workspace-" + name, "ACTIVE", "actor", "OWNER"));
        }
        byte[] frame = frame(pin, entries, 7);
        assertThat(compare(frame, base, domain, domain, "tenant", "actor", List.of(rows.get(1), rows.get(0))))
                .isEqualTo(HOLD_MATCH);
        assertThat(compare(frame, base, domain, domain, "tenant", "actor", rows)).isEqualTo(HOLD_MATCH);
    }
}
