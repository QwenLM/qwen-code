package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Observation;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Directory;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.MarkerFile;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Registration;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Root;
import com.alibaba.qwen.code.managedagent.persistence.ClonePhysicalInventory.Scan;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitClone.Reservation;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageMarkers.Marker;
import com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.util.Collections;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

class ClonePhysicalInventoryTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Instant TIME = Instant.parse("2026-01-01T00:00:00Z");
    private static final String HOST = "a".repeat(64);
    private static final Identity PARENT = new Identity("/lab", HOST, "7", "1", TIME.toString());
    private static final Directory DOMAIN = new Directory(PARENT, TIME, true);
    private static final String OPERATION = "11111111-1111-4111-8111-111111111111";
    private static final String OPERATION2 = "33333333-3333-4333-8333-333333333333";
    private static final String MOUNT = "22222222-2222-4222-8222-222222222222";
    private static final String MOUNT2 = "44444444-4444-4444-8444-444444444444";
    private static final String PARENT_KEY = LocalStorageOwners.physicalKey(PARENT);
    private static final Reservation RESERVATION = new Reservation("tenant", "actor", "demo", "https://github.com/a/b",
            OPERATION, PARENT_KEY);
    private static final String NAME = RESERVATION.receiptKey();
    private static final Identity ID = new Identity("/lab/" + NAME, HOST, "7", "2", TIME.toString());
    private static final Directory DIRECTORY = new Directory(ID, TIME, true);
    private static final Marker OWNER = markerFor("tenant", NAME, ID, MOUNT);
    private static final Observation JOB = jobFor(NAME, ID);
    private static final String OWNER_JSON = json(OWNER);

    private static Marker markerFor(String tenant, String name, Identity id, String mount) {
        return new Marker(2, tenant, "created-" + name, id.root(), id.hostId(), id.device(), id.inode(),
                id.birthTime(), mount);
    }

    private static Observation jobFor(String name, Identity id) {
        return new Observation("succeeded", 1, name, PARENT_KEY, LocalStorageOwners.physicalKey(id));
    }

    private static String json(Object value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static Registration row(Reservation r, Observation job, Marker owner, String mount) {
        var details = r.details();
        return new Registration(r, job, "LOCAL", "REGISTERED", "READY", 1, r.registrationId(), mount, owner,
                details.workspaceId(), "ACTIVE", "actor", "OWNER");
    }

    private static final Registration ROW = row(RESERVATION, JOB, OWNER, MOUNT);

    private static MarkerFile file(String device, String json, String inode, boolean regular, int links) {
        return new MarkerFile(".qwen-managed-storage.json", device, inode, TIME, regular, links, json);
    }

    private static Root root(MarkerFile marker) {
        return new Root(NAME, DIRECTORY, DIRECTORY, marker, false);
    }

    private static Scan scan(Root... roots) {
        return new Scan(DOMAIN, DOMAIN, List.of(roots), true);
    }

    private static boolean matches(List<Registration> rows, Scan first, Scan second) {
        return ClonePhysicalInventory.matches(PARENT, "tenant", "actor", rows, first, second);
    }

    @Test
    void pinsOwnerProjectionMountColumnAndExactJsonBytesSeparately() {
        Scan good = scan(root(file("7", OWNER_JSON, "3", true, 1)));
        assertThat(matches(List.of(ROW), good, good)).isTrue();

        ObjectNode original = JSON.valueToTree(OWNER);
        assertThat(original.size()).isEqualTo(9);
        for (var fields = original.fieldNames(); fields.hasNext();) {
            String field = fields.next();
            ObjectNode changed = original.deepCopy();
            if (field.equals("version")) {
                changed.put(field, 3);
            } else {
                changed.put(field, field.equals("registrationId") ? OPERATION : original.get(field).asText() + "x");
            }
            Marker alteredOwner = treeToMarker(changed);
            assertThat(matches(List.of(row(RESERVATION, JOB, alteredOwner, MOUNT)), good, good))
                    .as("owner-only:" + field).isFalse();
            Scan alteredDisk = scan(root(file("7", json(alteredOwner), "3", true, 1)));
            assertThat(matches(List.of(ROW), alteredDisk, alteredDisk)).as("disk-only:" + field).isFalse();
        }

        // Same nine values with added whitespace or reordered keys must fail exact bytes.
        var spaced = scan(root(file("7", OWNER_JSON.replaceFirst(":", ": "), "3", true, 1)));
        assertThat(matches(List.of(ROW), spaced, spaced)).isFalse();
        ObjectNode reversed = JSON.createObjectNode();
        var nameList = new java.util.ArrayList<String>();
        original.fieldNames().forEachRemaining(nameList::add);
        for (int i = nameList.size() - 1; i >= 0; i--) {
            String name = nameList.get(i);
            reversed.set(name, original.get(name));
        }
        var reordered = scan(root(file("7", json(reversed), "3", true, 1)));
        assertThat(matches(List.of(ROW), reordered, reordered)).isFalse();
        // mountRegistrationId disagreeing with owner is refused; both agreeing against disk bytes is also refused.
        assertThat(matches(List.of(row(RESERVATION, JOB, OWNER, OPERATION)), good, good)).isFalse();
        assertThat(matches(List.of(row(RESERVATION, JOB, markerFor("tenant", NAME, ID, OPERATION), OPERATION)),
                good, good)).isFalse();
    }

    private static Marker treeToMarker(ObjectNode node) {
        try {
            return JSON.treeToValue(node, Marker.class);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    @Test
    void requiresOnePublishedJobPerReceiptAndBoundsScans() {
        Root entry = root(file("7", OWNER_JSON, "3", true, 1));
        Scan good = scan(entry);
        Scan duplicate = scan(entry, entry);
        assertThat(matches(List.of(), good, good)).isFalse();
        assertThat(matches(List.of(ROW), duplicate, duplicate)).isFalse();
        for (var job : List.of(
                new Observation("failed", 1, NAME, PARENT_KEY, JOB.physicalId()),
                new Observation("succeeded", 2, NAME, PARENT_KEY, JOB.physicalId()),
                new Observation("succeeded", 1, NAME, PARENT_KEY, "other-physical"))) {
            assertThat(matches(List.of(row(RESERVATION, job, OWNER, MOUNT)), good, good)).isFalse();
        }
        assertThat(new Scan(DOMAIN, DOMAIN, Collections.nCopies(1024, entry), true).roots()).hasSize(1024);
        assertThatIllegalArgumentException().isThrownBy(
                () -> new Scan(DOMAIN, DOMAIN, Collections.nCopies(1025, entry), true));
    }

    @Test
    void pinsSingleRegistrationClausesAndReservationBindings() {
        MarkerFile mf = file("7", OWNER_JSON, "3", true, 1);
        Scan scan = scan(root(mf));
        assertThat(matches(List.of(ROW), scan, scan)).isTrue();
        for (Registration bad : List.of(
                copy(row(RESERVATION, JOB, OWNER, MOUNT), "SSH_LOCAL", "REGISTERED", "READY", 1),
                copy(row(RESERVATION, JOB, OWNER, MOUNT), "LOCAL", "FENCE_ONLY", "READY", 1),
                copy(row(RESERVATION, JOB, OWNER, MOUNT), "LOCAL", "REGISTERED", "PREPARING", 1),
                copy(row(RESERVATION, JOB, OWNER, MOUNT), "LOCAL", "REGISTERED", "READY", 2),
                withWorkspace(RESERVATION, JOB, OWNER, MOUNT, "other-ws", "ACTIVE", "actor", "OWNER"),
                withWorkspace(RESERVATION, JOB, OWNER, MOUNT, "workspace-" + NAME, "CLOSED", "actor", "OWNER"),
                withWorkspace(RESERVATION, JOB, OWNER, MOUNT, "workspace-" + NAME, "ACTIVE", "other", "OWNER"),
                withWorkspace(RESERVATION, JOB, OWNER, MOUNT, "workspace-" + NAME, "ACTIVE", "actor", "VIEWER"),
                new Registration(RESERVATION, JOB, "LOCAL", "REGISTERED", "READY", 1, MOUNT, MOUNT, OWNER,
                        "workspace-" + NAME, "ACTIVE", "actor", "OWNER"))) {
            assertThat(matches(List.of(bad), scan, scan)).isFalse();
        }
        assertThat(ClonePhysicalInventory.matches(PARENT, "other", "actor", List.of(ROW), scan, scan)).isFalse();
        assertThat(ClonePhysicalInventory.matches(PARENT, "tenant", "other", List.of(ROW), scan, scan)).isFalse();
        var wrongParent = new Reservation("tenant", "actor", "demo", RESERVATION.url(), OPERATION, "other-physical");
        assertThat(matches(List.of(row(wrongParent, JOB, OWNER, MOUNT)), scan, scan)).isFalse();
        assertThat(matches(List.of(), scan(), scan())).isTrue();
        assertThat(matches(List.of(), scan(), new Scan(DOMAIN, DOMAIN, List.of(), false))).isFalse();
        Directory changed = new Directory(PARENT, TIME.plusNanos(1), true);
        assertThat(matches(List.of(), scan(), new Scan(changed, changed, List.of(), true))).isFalse();
    }

    private static Registration copy(Registration b, String kind, String s, String o, long rev) {
        return new Registration(b.reservation(), b.job(), kind, s, o, rev, b.completedOperation(),
                b.mountRegistrationId(), b.owner(), b.workspaceId(), b.workspaceState(), b.actor(), b.role());
    }

    private static Registration withWorkspace(Reservation r, Observation j, Marker o, String m, String ws, String st,
            String actor, String role) {
        return new Registration(r, j, "LOCAL", "REGISTERED", "READY", 1, r.registrationId(), m, o, ws, st, actor, role);
    }

    @Test
    void pinsIdentityPathHostDeviceInodesAndCrossRootUniqueness() {
        Root goodRoot = root(file("7", OWNER_JSON, "3", true, 1));
        Scan good = scan(goodRoot);
        assertThat(matches(List.of(ROW), good, good)).isTrue();

        Identity wrongRoot = new Identity("/other/" + NAME, ID.hostId(), ID.device(), ID.inode(), ID.birthTime());
        Marker rootMarker = markerFor("tenant", NAME, wrongRoot, MOUNT);
        Scan wrongRootScan = scan(new Root(NAME,
                new Directory(wrongRoot, TIME, true), new Directory(wrongRoot, TIME, true),
                file("7", json(rootMarker), "3", true, 1), false));
        assertThat(matches(List.of(row(RESERVATION, JOB, rootMarker, MOUNT)), wrongRootScan, wrongRootScan)).isFalse();

        Identity wrongHost = new Identity(ID.root(), "b".repeat(64), ID.device(), ID.inode(), ID.birthTime());
        Marker hostMarker = markerFor("tenant", NAME, wrongHost, MOUNT);
        Root hostRoot = new Root(NAME, new Directory(wrongHost, TIME, true), new Directory(wrongHost, TIME, true),
                file("7", json(hostMarker), "3", true, 1), false);
        Scan hostScan = scan(hostRoot);
        assertThat(matches(List.of(row(RESERVATION, new Observation("succeeded", 1, NAME, PARENT_KEY,
                LocalStorageOwners.physicalKey(wrongHost)), hostMarker, MOUNT)), hostScan, hostScan)).isFalse();

        assertThat(matches(List.of(ROW), scan(root(file("8", OWNER_JSON, "3", true, 1))),
                scan(root(file("8", OWNER_JSON, "3", true, 1))))).isFalse();

        Identity wrongDev = new Identity(ID.root(), HOST, "8", ID.inode(), ID.birthTime());
        Marker devMarker = markerFor("tenant", NAME, wrongDev, MOUNT);
        Root devRoot = new Root(NAME, new Directory(wrongDev, TIME, true), new Directory(wrongDev, TIME, true),
                file("7", json(devMarker), "3", true, 1), false);
        Scan devScan = scan(devRoot);
        assertThat(matches(List.of(row(RESERVATION, new Observation("succeeded", 1, NAME, PARENT_KEY,
                LocalStorageOwners.physicalKey(wrongDev)), devMarker, MOUNT)), devScan, devScan)).isFalse();

        Identity nonCanonicalBirth = new Identity(ID.root(), HOST, "7", "2", "2026-01-01T00:00:00.000Z");
        Marker birthMarker = markerFor("tenant", NAME, nonCanonicalBirth, MOUNT);
        Root birthRoot = new Root(NAME, new Directory(nonCanonicalBirth, TIME, true),
                new Directory(nonCanonicalBirth, TIME, true), file("7", json(birthMarker), "3", true, 1), false);
        Scan birthScan = scan(birthRoot);
        assertThat(matches(List.of(row(RESERVATION, jobFor(NAME, nonCanonicalBirth), birthMarker, MOUNT)),
                birthScan, birthScan)).isFalse();

        // Two distinct roots differing only in shared mount id or shared inode.
        var r2 = new Reservation("tenant", "actor", "demo2", "https://github.com/a/c", OPERATION2, PARENT_KEY);
        Identity id2 = new Identity("/lab/" + r2.receiptKey(), HOST, "7", "20", TIME.toString());
        Marker m2SameMount = markerFor("tenant", r2.receiptKey(), id2, MOUNT);
        Registration sharedMount = row(r2, jobFor(r2.receiptKey(), id2), m2SameMount, MOUNT);
        Scan twoSharedMount = scan(goodRoot, root2(r2, id2, m2SameMount));
        assertThat(matches(List.of(ROW, sharedMount), twoSharedMount, twoSharedMount)).isFalse();

        Marker m2 = markerFor("tenant", r2.receiptKey(), id2, MOUNT2);
        Registration row2 = row(r2, jobFor(r2.receiptKey(), id2), m2, MOUNT2);
        Scan twoGood = scan(goodRoot, root2(r2, id2, m2));
        assertThat(matches(List.of(ROW, row2), twoGood, twoGood)).isTrue();
        Root sharedMarkerInode = new Root(r2.receiptKey(), root2(r2, id2, m2).before(), root2(r2, id2, m2).after(),
                file("7", json(m2), "3", true, 1), false);
        Scan twoSharedInode = scan(goodRoot, sharedMarkerInode);
        assertThat(matches(List.of(ROW, row2), twoSharedInode, twoSharedInode)).isFalse();

        Identity idSameDirIno = new Identity(id2.root(), HOST, "7", "2", TIME.toString());
        Marker mSameDirIno = markerFor("tenant", r2.receiptKey(), idSameDirIno, MOUNT2);
        Registration rSameDirIno = row(r2, jobFor(r2.receiptKey(), idSameDirIno), mSameDirIno, MOUNT2);
        Scan dirCollision = scan(goodRoot, root2(r2, idSameDirIno, mSameDirIno));
        assertThat(matches(List.of(ROW, rSameDirIno), dirCollision, dirCollision)).isFalse();

        Identity parentIno = new Identity(ID.root(), HOST, "7", "1", TIME.toString());
        Marker pm = markerFor("tenant", NAME, parentIno, MOUNT);
        Scan pCollision = scan(root2(RESERVATION, parentIno, pm));
        assertThat(matches(List.of(row(RESERVATION, jobFor(NAME, parentIno), pm, MOUNT)), pCollision, pCollision)).isFalse();
    }

    private static Root root2(Reservation r, Identity id, Marker m) {
        Directory d = new Directory(id, TIME, true);
        return new Root(r.receiptKey(), d, d, new MarkerFile(WorkspaceStorageMarkers.FILE_NAME, id.device(),
                "30", TIME, true, 1, json(m)), false);
    }

    @Test
    void rejectsOrphansAliasesAndReplacement() {
        String json = OWNER_JSON;
        MarkerFile marker = file("7", json, "3", true, 1);
        Scan first = scan(root(marker));
        Directory link = new Directory(ID, TIME, false);
        Directory changed = new Directory(ID, TIME.plusNanos(1), true);
        Directory epoch = new Directory(ID, Instant.EPOCH, true);
        Directory replaced = new Directory(new Identity(ID.root(), HOST, "7", "8", ID.birthTime()), TIME, true);
        for (Root invalid : List.of(new Root(".hidden", DIRECTORY, DIRECTORY, marker, false),
                new Root(NAME, DIRECTORY, DIRECTORY, marker, true), new Root(NAME, link, link, marker, false),
                new Root(NAME, DIRECTORY, changed, marker, false), new Root(NAME, epoch, epoch, marker, false),
                new Root(NAME, replaced, replaced, marker, false), root(null), root(file("7", json, "3", false, 1)),
                root(file("7", json, "3", true, 2)), root(file("7", json, "2", true, 1)),
                root(file("7", "x".repeat(4097), "3", true, 1)))) {
            assertThat(matches(List.of(ROW), scan(invalid), scan(invalid))).isFalse();
        }
        assertThat(matches(List.of(ROW), first, scan(root(file("7", json, "4", true, 1))))).isFalse();
        assertThat(matches(List.of(ROW), first, scan(new Root(NAME, changed, changed, marker, false)))).isFalse();
    }

    private static Identity productionIdentity(Path path) throws Exception {
        return new NativeStorageIdentityReader().read(path);
    }

    private static Scan liveCollect(Path parent, Identity pin) throws Exception {
        Directory db = new Directory(pin, ctime(parent), true);
        List<Root> roots;
        try (var list = Files.list(parent)) {
            roots = list.map(p -> {
                try {
                    Identity id = productionIdentity(p);
                    Directory cb = new Directory(id, ctime(p), true);
                    Path marker = p.resolve(WorkspaceStorageMarkers.FILE_NAME);
                    if (!Files.exists(marker, LinkOption.NOFOLLOW_LINKS)) {
                        return new Root(p.getFileName().toString(), cb, cb, null, false);
                    }
                    String text = Files.isRegularFile(marker, LinkOption.NOFOLLOW_LINKS)
                            ? Files.readString(marker, StandardCharsets.UTF_8) : "";
                    long ino = ((Number) Files.getAttribute(marker, "unix:ino", LinkOption.NOFOLLOW_LINKS)).longValue();
                    MarkerFile mf = new MarkerFile(WorkspaceStorageMarkers.FILE_NAME, id.device(), Long.toUnsignedString(ino),
                            ctime(marker), Files.isRegularFile(marker, LinkOption.NOFOLLOW_LINKS),
                            ((Number) Files.getAttribute(marker, "unix:nlink", LinkOption.NOFOLLOW_LINKS)).intValue(), text);
                    return new Root(p.getFileName().toString(), cb, cb, mf, false);
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            }).toList();
        }
        return new Scan(db, new Directory(pin, ctime(parent), true), roots, true);
    }

    private static Instant ctime(Path p) throws Exception {
        return ((FileTime) Files.getAttribute(p, "unix:ctime", LinkOption.NOFOLLOW_LINKS)).toInstant();
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void readsOnlyExpectedDirectoriesAndRegularMarkers(@TempDir Path lab) throws Exception {
        Path parent = Files.createDirectory(lab.resolve("domain-目录"));
        Identity pin = productionIdentity(parent);
        var reservation = new Reservation("tenant", "actor", "demo", RESERVATION.url(), OPERATION,
                LocalStorageOwners.physicalKey(pin));
        String receipt = reservation.receiptKey();
        Path root = Files.createDirectory(parent.resolve(receipt));
        Identity id = productionIdentity(root);
        Marker owner = markerFor("tenant", receipt, id, MOUNT);
        new WorkspaceStorageMarkers(JSON).publish(root, owner);
        Path marker = root.resolve(WorkspaceStorageMarkers.FILE_NAME);
        byte[] bytes = Files.readAllBytes(marker);
        Scan first = liveCollect(parent, pin);
        Scan second = liveCollect(parent, pin);
        var job = new Observation("succeeded", 1, receipt, reservation.parentId(), LocalStorageOwners.physicalKey(id));
        var rows = List.of(new Registration(reservation, job, "LOCAL", "REGISTERED", "READY", 1, OPERATION,
                MOUNT, owner, "workspace-" + receipt, "ACTIVE", "actor", "OWNER"));
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isTrue();

        Path orphan = Files.createDirectory(parent.resolve(".orphan"));
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isFalse();
        Files.delete(orphan);

        Path tmp = root.resolve(WorkspaceStorageMarkers.FILE_NAME + "." + OPERATION + ".tmp");
        Files.writeString(tmp, "partial");
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isFalse();
        Files.delete(tmp);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isTrue();

        Path replacement = root.resolve("replacement.json");
        Files.write(replacement, bytes);
        Files.move(replacement, marker, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isFalse();
        first = liveCollect(parent, pin);
        second = liveCollect(parent, pin);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isTrue();

        Files.write(marker, new byte[]{0x20}, StandardOpenOption.APPEND);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isFalse();
        Files.write(marker, bytes, StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING);
        first = liveCollect(parent, pin);
        second = liveCollect(parent, pin);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isTrue();

        // Same inode, size and mtime, one byte differs: only the live byte comparison can refuse.
        long inoBefore = (Long) Files.getAttribute(marker, "unix:ino", LinkOption.NOFOLLOW_LINKS);
        var mtimeBefore = Files.getLastModifiedTime(marker, LinkOption.NOFOLLOW_LINKS);
        Marker edited = markerFor("tenant", receipt, id, "3" + MOUNT.substring(1));
        Files.write(marker, JSON.writeValueAsBytes(edited), StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING);
        Files.setLastModifiedTime(marker, mtimeBefore);
        assertThat(Files.getAttribute(marker, "unix:ino", LinkOption.NOFOLLOW_LINKS)).isEqualTo(inoBefore);
        assertThat(Files.size(marker)).isEqualTo(bytes.length);
        assertThat(Files.getLastModifiedTime(marker)).isEqualTo(mtimeBefore);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isFalse();
        Files.write(marker, bytes, StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING);
        Files.setLastModifiedTime(marker, mtimeBefore);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isTrue();

        Path saved = Files.move(marker, lab.resolve("saved"));
        Files.createSymbolicLink(marker, saved);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isFalse();
        assertThat(Files.isSymbolicLink(marker)).isTrue();
        assertThat(Files.readAllBytes(saved)).isEqualTo(bytes);
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void refusesPathsDeeperThan64Components(@TempDir Path lab) throws Exception {
        Path sixtyFour = lab;
        while (sixtyFour.getNameCount() < 64) {
            sixtyFour = Files.createDirectory(sixtyFour.resolve("d"));
        }
        Identity id64 = productionIdentity(sixtyFour);
        assertThat(CloneInventoryReader.matches(id64, "tenant", "actor", List.of(),
                liveCollect(sixtyFour, id64), liveCollect(sixtyFour, id64))).isTrue();
        Path deep65 = Files.createDirectory(sixtyFour.resolve("d"));
        assertThat(deep65.getNameCount()).isEqualTo(65);
        Identity id65 = productionIdentity(deep65);
        assertThat(CloneInventoryReader.matches(id65, "tenant", "actor", List.of(),
                liveCollect(deep65, id65), liveCollect(deep65, id65))).isFalse();
    }

    @Test
    void usesPublisherByteEncodingForNonAsciiPaths() throws Exception {
        Identity parent = new Identity("/lab🚀?", HOST, "7", "1", TIME.toString());
        var r = new Reservation("tenant", "actor", "demo", RESERVATION.url(), OPERATION,
                LocalStorageOwners.physicalKey(parent));
        String name = r.receiptKey();
        Identity id = new Identity(parent.root() + "/" + name, HOST, "7", "2", TIME.toString());
        Marker m = markerFor("tenant", name, id, MOUNT);
        String publisherText = new String(JSON.writeValueAsBytes(m), StandardCharsets.UTF_8);
        var reg = row(r, jobFor(name, id), m, MOUNT);
        Directory pd = new Directory(parent, TIME, true);
        Directory d = new Directory(id, TIME, true);
        var good = new Scan(pd, pd, List.of(new Root(name, d, d, file("7", publisherText, "3", true, 1), false)), true);
        assertThat(ClonePhysicalInventory.matches(parent, "tenant", "actor", List.of(reg), good, good)).isTrue();

        // String.getBytes would silently replace the unpaired surrogate with the original '?'.
        var malformed = file("7", publisherText.replace('?', '\uD800'), "3", true, 1);
        var bad = new Scan(pd, pd, List.of(new Root(name, d, d, malformed, false)), true);
        assertThat(ClonePhysicalInventory.matches(parent, "tenant", "actor", List.of(reg), bad, bad)).isFalse();
    }
}
