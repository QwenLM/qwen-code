package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.persistence.CloneColdDrain.Observation;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceGitClone.Reservation;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageMarkers.Marker;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.nio.file.Path;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;

/** Offline comparison only. Even identical inventories do not establish writer exclusion. */
final class ClonePhysicalInventory {
    private static final ObjectMapper JSON = new ObjectMapper();

    record Registration(Reservation reservation, Observation job, String storageKind, String storageState,
            String ownerState, long mountRevision, String completedOperation, String mountRegistrationId,
            Marker owner, String workspaceId, String workspaceState, String actor, String role) {}

    record Directory(Identity identity, Instant changeTime, boolean directory) {}

    record MarkerFile(String name, String device, String inode, Instant changeTime, boolean regular, int links, String json) {}

    record Root(String name, Directory before, Directory after, MarkerFile marker, boolean temporaryMarker) {}

    record Scan(Directory before, Directory after, List<Root> roots, boolean complete) {
        Scan {
            require(roots.size() <= 1024);
            roots = List.copyOf(roots);
        }
    }

    private ClonePhysicalInventory() {}

    static boolean matches(Identity parent, String tenant, String actor, List<Registration> registrations,
            Scan first, Scan second) {
        try {
            require(StringUtils.isNotBlank(tenant) && StringUtils.isNotBlank(actor) && registrations.size() <= 1024);
            Path path = Path.of(parent.root());
            require(path.isAbsolute() && path.getParent() != null && path.normalize().toString().equals(parent.root())
                    && parent.hostId().matches("[0-9a-f]{64}") && positive(parent.device()) && positive(parent.inode())
                    && canonicalBirth(parent.birthTime()));
            require(first.complete() && second.complete() && first.before().directory());
            require(parent.equals(first.before().identity()) && first.before().equals(second.before())
                    && first.before().equals(first.after()) && second.before().equals(second.after())
                    && first.before().changeTime().isAfter(Instant.EPOCH));
            var roots = index(first);
            require(roots.equals(index(second)) && roots.size() == registrations.size());
            var inodes = new HashSet<String>();
            inodes.add(parent.inode());
            var mounts = new HashSet<String>();
            String parentId = LocalStorageOwners.physicalKey(parent);
            for (var registration : registrations) {
                Reservation reservation = registration.reservation();
                require(tenant.equals(reservation.tenant()) && actor.equals(reservation.actor())
                        && parentId.equals(reservation.parentId()) && WorkspaceStorageGuard.validId(reservation.registrationId()));
                String receipt = reservation.receiptKey();
                Root root = roots.remove(receipt);
                require(root != null && root.before().equals(root.after()) && root.before().changeTime().isAfter(Instant.EPOCH)
                        && root.before().directory() && !root.temporaryMarker());
                Identity identity = root.before().identity();
                require(path.resolve(receipt).toString().equals(identity.root()) && parent.hostId().equals(identity.hostId())
                        && parent.device().equals(identity.device()) && positive(identity.inode()) && inodes.add(identity.inode())
                        && canonicalBirth(identity.birthTime()));
                require(new Observation("succeeded", 1, receipt, parentId, LocalStorageOwners.physicalKey(identity))
                        .equals(registration.job()));
                var details = reservation.details();
                require("LOCAL".equals(registration.storageKind()) && "REGISTERED".equals(registration.storageState())
                        && "READY".equals(registration.ownerState()) && registration.mountRevision() == 1
                        && reservation.registrationId().equals(registration.completedOperation())
                        && details.workspaceId().equals(registration.workspaceId()) && "ACTIVE".equals(registration.workspaceState())
                        && actor.equals(registration.actor()) && "OWNER".equals(registration.role()));
                String mount = registration.mountRegistrationId();
                require(WorkspaceStorageGuard.validId(mount) && mounts.add(mount));
                Marker expected = new Marker(2, tenant, details.storageId(), identity.root(), identity.hostId(),
                        identity.device(), identity.inode(), identity.birthTime(), mount);
                MarkerFile file = root.marker();
                require(expected.equals(registration.owner()) && WorkspaceStorageMarkers.FILE_NAME.equals(file.name())
                        && file.regular() && file.links() == 1
                        && parent.device().equals(file.device()) && positive(file.inode()) && inodes.add(file.inode())
                        && file.changeTime().isAfter(Instant.EPOCH) && file.json().length() <= 4096);
                byte[] observed = ManagedSchemaKeys.identity(file.json());
                require(observed.length <= 4096 && Arrays.equals(JSON.writeValueAsBytes(expected), observed));
            }
            return roots.isEmpty();
        } catch (IOException | RuntimeException invalid) {
            return false;
        }
    }

    private static Map<String, Root> index(Scan scan) {
        var roots = new HashMap<String, Root>();
        for (Root root : scan.roots()) {
            require(roots.putIfAbsent(root.name(), root) == null);
        }
        return roots;
    }

    private static boolean positive(String value) {
        return value.matches("[1-9][0-9]{0,19}") && Long.parseUnsignedLong(value) != 0;
    }

    private static boolean canonicalBirth(String value) {
        Instant birth = Instant.parse(value);
        return birth.isAfter(Instant.EPOCH) && birth.toString().equals(value);
    }

    private static void require(boolean condition) {
        if (!condition) {
            throw new IllegalArgumentException("Invalid Clone inventory");
        }
    }
}
