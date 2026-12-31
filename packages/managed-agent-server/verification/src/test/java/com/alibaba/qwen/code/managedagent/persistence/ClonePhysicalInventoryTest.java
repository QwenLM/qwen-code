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
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class ClonePhysicalInventoryTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Instant TIME = Instant.parse("2026-01-01T00:00:00Z");
    private static final String HOST = "a".repeat(64);
    private static final Identity PARENT = new Identity("/lab", HOST, "7", "1", TIME.toString());
    private static final Directory DOMAIN = new Directory(PARENT, TIME, true);
    private static final String OPERATION = "11111111-1111-4111-8111-111111111111";
    private static final String MOUNT = "22222222-2222-4222-8222-222222222222";
    private static final Reservation RESERVATION = new Reservation("tenant", "actor", "demo", "https://github.com/a/b",
            OPERATION, LocalStorageOwners.physicalKey(PARENT));
    private static final String NAME = RESERVATION.receiptKey();
    private static final Identity ID = new Identity("/lab/" + NAME, HOST, "7", "2", TIME.toString());
    private static final Directory DIRECTORY = new Directory(ID, TIME, true);
    private static final Marker OWNER = new Marker(2, "tenant", "created-" + NAME, ID.root(), HOST, "7", "2",
            TIME.toString(), MOUNT);
    private static final Observation JOB = new Observation("succeeded", 1, NAME, RESERVATION.parentId(),
            LocalStorageOwners.physicalKey(ID));
    private static final Registration ROW = registration(JOB, OPERATION, "OWNER");

    private static Registration registration(Observation job, String completed, String role) {
        return new Registration(RESERVATION, job, "LOCAL", "REGISTERED", "READY", 1, completed, OWNER,
                "workspace-" + NAME, "ACTIVE", "actor", role);
    }

    private static MarkerFile file(String json, String inode, boolean regular, int links) {
        return new MarkerFile(".qwen-managed-storage.json", "7", inode, TIME, regular, links, json);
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

    private static Identity identity(Path path) throws Exception {
        var stat = Files.readAttributes(path, "unix:dev,ino,creationTime", LinkOption.NOFOLLOW_LINKS);
        return new Identity(path.toString(), HOST, Long.toUnsignedString((Long) stat.get("dev")),
                Long.toUnsignedString((Long) stat.get("ino")), ((FileTime) stat.get("creationTime")).toInstant().toString());
    }

    @Test
    @EnabledOnOs(OS.LINUX)
    void readsOnlyExpectedDirectoriesAndRegularMarkers(@TempDir Path lab) throws Exception {
        Path parent = Files.createDirectory(lab.resolve("domain"));
        Identity pin = identity(parent);
        var reservation = new Reservation("tenant", "actor", "demo", RESERVATION.url(), OPERATION,
                LocalStorageOwners.physicalKey(pin));
        String receipt = reservation.receiptKey();
        Path root = Files.createDirectory(parent.resolve(receipt));
        Identity id = identity(root);
        var owner = new Marker(2, "tenant", "created-" + receipt, id.root(), HOST, id.device(), id.inode(),
                id.birthTime(), MOUNT);
        String json = JSON.writeValueAsString(owner);
        Path marker = Files.writeString(root.resolve(WorkspaceStorageMarkers.FILE_NAME), json);
        var file = new MarkerFile(WorkspaceStorageMarkers.FILE_NAME, id.device(), identity(marker).inode(), TIME,
                true, 1, json);
        var directory = new Directory(id, TIME, true);
        var domain = new Directory(pin, TIME, true);
        var roots = List.of(new Root(receipt, directory, directory, file, false));
        var first = new Scan(domain, domain, roots, true);
        var second = new Scan(domain, domain, roots, true);
        var job = new Observation("succeeded", 1, receipt, reservation.parentId(), LocalStorageOwners.physicalKey(id));
        var rows = List.of(new Registration(reservation, job, "LOCAL", "REGISTERED", "READY", 1, OPERATION,
                owner, "workspace-" + receipt, "ACTIVE", "actor", "OWNER"));
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isTrue();
        Path orphan = Files.createDirectory(parent.resolve(".orphan"));
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isFalse();
        Files.move(orphan, lab.resolve("aside"));
        Path saved = Files.move(marker, lab.resolve("saved"));
        Files.createSymbolicLink(marker, saved);
        assertThat(CloneInventoryReader.matches(pin, "tenant", "actor", rows, first, second)).isFalse();
        assertThat(Files.isSymbolicLink(marker)).isTrue();
        assertThat(Files.readString(saved)).isEqualTo(json);
    }

    @Test
    void requiresTwoCompleteStableScansEvenWhenEmpty() {
        assertThat(matches(List.of(), scan(), scan())).isTrue();
        assertThat(matches(List.of(), scan(), new Scan(DOMAIN, DOMAIN, List.of(), false))).isFalse();
        Directory changed = new Directory(PARENT, TIME.plusNanos(1), true);
        assertThat(matches(List.of(), scan(), new Scan(changed, changed, List.of(), true))).isFalse();
        assertThat(matches(List.of(), scan(), new Scan(DOMAIN, changed, List.of(), true))).isFalse();
    }

    @Test
    void comparesEachMarkerFieldEvenWhenBothScansAgree() throws Exception {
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
            Scan scan = scan(root(file(JSON.writeValueAsString(changed), "3", true, 1)));
            assertThat(matches(List.of(ROW), scan, scan)).as(field).isFalse();
        }
    }

    @Test
    void comparesRegistrationsIndependentlyOfDisk() throws Exception {
        Root root = root(file(JSON.writeValueAsString(OWNER), "3", true, 1));
        Scan scan = scan(root);
        assertThat(matches(List.of(ROW), scan, scan(root))).isTrue();
        assertThat(matches(List.of(), scan, scan)).isFalse();
        assertThat(matches(List.of(ROW), scan(), scan())).isFalse();
        Scan duplicate = scan(root, root);
        assertThat(matches(List.of(ROW, ROW), duplicate, duplicate)).isFalse();
        var failed = new Observation("failed", 1, NAME, JOB.parentId(), null);
        var wrongId = new Observation("succeeded", 1, NAME, JOB.parentId(), JOB.parentId());
        for (var row : List.of(registration(failed, OPERATION, "OWNER"), registration(wrongId, OPERATION, "OWNER"),
                registration(JOB, MOUNT, "OWNER"), registration(JOB, OPERATION, "VIEWER"))) {
            assertThat(matches(List.of(row), scan, scan)).isFalse();
        }
    }

    @Test
    void rejectsOrphansAliasesAndReplacement() throws Exception {
        String json = JSON.writeValueAsString(OWNER);
        MarkerFile marker = file(json, "3", true, 1);
        Scan first = scan(root(marker));
        Directory link = new Directory(ID, TIME, false);
        Directory changed = new Directory(ID, TIME.plusNanos(1), true);
        Directory replaced = new Directory(new Identity(ID.root(), HOST, "7", "8", ID.birthTime()), TIME, true);
        for (Root invalid : List.of(new Root(".hidden", DIRECTORY, DIRECTORY, marker, false),
                new Root(NAME, DIRECTORY, DIRECTORY, marker, true), new Root(NAME, link, link, marker, false),
                new Root(NAME, DIRECTORY, changed, marker, false), new Root(NAME, replaced, replaced, marker, false),
                root(null), root(file(json, "3", false, 1)), root(file(json, "3", true, 2)),
                root(file(json, "2", true, 1)), root(file("x".repeat(4097), "3", true, 1)))) {
            assertThat(matches(List.of(ROW), scan(invalid), scan(invalid))).isFalse();
        }
        assertThat(matches(List.of(ROW), first, scan(root(file(json, "4", true, 1))))).isFalse();
        assertThat(matches(List.of(ROW), first, scan(new Root(NAME, changed, changed, marker, false)))).isFalse();
    }
}
