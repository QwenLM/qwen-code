package com.alibaba.qwen.code.managedagent.automation;

import com.alibaba.qwen.code.managedagent.repository.AutomationShards;
import org.junit.jupiter.api.Test;

import java.util.HashSet;
import java.util.List;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;

class AutomationShardsTest {
    @Test
    void partitionsAllShardsIncludingWhenSomeReplicasAreIdle() {
        for (int count : List.of(1, 2, 3, 7, 257)) {
            var owners = IntStream.range(0, count).mapToObj(Integer::toString).toList();
            var assigned = owners.stream().flatMap(owner -> AutomationShards.ownedBy(owners, owner)
                    .ids().stream()).sorted().toList();
            assertThat(assigned).containsExactlyElementsOf(IntStream.range(0, 256).boxed().toList());
        }
    }

    @Test
    void skewedHeartbeatSnapshotsCanOverlapButNeverLeaveAShardUncovered() {
        var all = List.of("a", "b", "c");
        var b = AutomationShards.ownedBy(List.of("c", "b"), "b");
        assertThat(b.ids()).containsAll(AutomationShards.ownedBy(all, "b").ids());
        var covered = new HashSet<>(b.ids());
        covered.addAll(AutomationShards.ownedBy(all, "a").ids());
        covered.addAll(AutomationShards.ownedBy(all, "c").ids());
        assertThat(covered).containsExactlyInAnyOrderElementsOf(AutomationShards.ALL.ids());
    }

    @Test
    void missingOwnerNeverBorrowsWorkFromSurvivors() {
        assertThat(AutomationShards.ownedBy(List.of(), "a").isEmpty()).isTrue();
        assertThat(AutomationShards.ownedBy(List.of("b"), "a").isEmpty()).isTrue();
        assertThat(AutomationShards.ownedBy(List.of("a"), "a")).isEqualTo(AutomationShards.ALL);
    }

    @Test
    void derivesOnlyTheFirstHexByteOfAGeneratedId() {
        assertThat(AutomationShards.shardFor("asch_aB01")).isEqualTo(171);
        assertThat(AutomationShards.shardFor("asch_ff00")).isEqualTo(255);
        for (String legacy : List.of("old", "otherff", "asch_9", "asch_fz", "asch_４a")) {
            assertThat(AutomationShards.shardFor(legacy)).isZero();
        }
    }
}
