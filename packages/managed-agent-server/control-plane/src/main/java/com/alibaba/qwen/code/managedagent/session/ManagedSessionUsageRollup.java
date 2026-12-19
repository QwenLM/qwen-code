package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionAdmissionStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ModelDiagnostics;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.StringUtils;

import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class ManagedSessionUsageRollup {
    static final int MAX_ROLLUP_DEPTH = 8;
    static final int MAX_ROLLUP_SESSIONS = 64;
    private static final long MAX_SAFE = 9_007_199_254_740_991L;
    private static final JsonNodeFactory JSON = JsonNodeFactory.instance;
    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;
    private final SessionAdmissionStore lineage;
    private final String tenant;
    private final String actor;
    private final Set<String> visited = new HashSet<>();
    private final Set<String> reasons = new LinkedHashSet<>();
    private int candidates;
    private int omitted;
    private boolean truncated;

    private ManagedSessionUsageRollup(ManagedAgentService sessions, ManagedExtensionRecordStore records,
            SessionAdmissionStore lineage, String tenant, String actor, SessionRecord root) {
        this.sessions = sessions;
        this.records = records;
        this.lineage = lineage;
        this.tenant = tenant;
        this.actor = actor;
        visited.add(root.sessionId());
    }

    static ObjectNode modelRollup(ManagedAgentService sessions, ManagedExtensionRecordStore records,
            SessionAdmissionStore lineage, String tenant, String actor, SessionRecord root, ModelDiagnostics model) {
        var rollup = new ManagedSessionUsageRollup(sessions, records, lineage, tenant, actor, root);
        var models = rollup.new Models();
        models.collect(root, model, 0);
        ObjectNode result = rollup.envelope(models.observed || rollup.candidates > 0 || rollup.truncated,
                root.workspace() == null ? "unsupported" : "not_recorded");
        result.set("sources", models.agents);
        result.set("statistics", models.observed ? models.snapshot() : JSON.nullNode());
        return result;
    }

    static ObjectNode activityRollup(ManagedAgentService sessions, ManagedExtensionRecordStore records,
            SessionAdmissionStore lineage, String tenant, String actor, SessionRecord root, JsonNode rootActivity) {
        var rollup = new ManagedSessionUsageRollup(sessions, records, lineage, tenant, actor, root);
        var activity = rollup.new Activity();
        activity.collect(root, rootActivity, 0);
        return activity.result();
    }

    private ObjectNode envelope(boolean observed, String absent) {
        ObjectNode result = JSON.objectNode().put("scope", "subtree")
                .put("availability", !observed ? absent : reasons.isEmpty() ? "available" : "partial")
                .put("childSessionsIncluded", visited.size() - 1).put("childSessionsOmitted", omitted)
                .put("truncated", truncated);
        reasons.forEach(result.putArray("coverageReasons")::add);
        return result;
    }

    private record Invocation(TaskRow task, SessionRecord child) { }

    private List<Invocation> children(String parent, int depth) {
        List<Invocation> children = new ArrayList<>();
        Set<String> tasks = new HashSet<>();
        int remaining = MAX_ROLLUP_SESSIONS - candidates;
        if (remaining == 0) {
            // This parent's descendants were not checked, so coverage is uncertain.
            truncate();
            return children;
        }
        int limit = depth >= MAX_ROLLUP_DEPTH ? 1 : remaining + 1;
        for (TaskRow task : records.listUsageTasks(tenant, parent, limit)) {
            if (!tasks.add(task.taskId())) {
                continue;
            }
            if (depth >= MAX_ROLLUP_DEPTH || candidates >= MAX_ROLLUP_SESSIONS) {
                truncate();
                break;
            }
            candidates++;
            SessionRecord child = readableChild(parent, task);
            if (child == null) {
                omitted++;
                reasons.add("child_session_unavailable");
            } else {
                visited.add(child.sessionId());
            }
            children.add(new Invocation(task, child));
        }
        return children;
    }

    private void truncate() {
        truncated = true;
        reasons.add("child_aggregation_truncated");
    }

    private SessionRecord readableChild(String parent, TaskRow task) {
        try {
            var target = records.findTaskTargetByRecord(tenant, parent, task.domain(), task.recordId()).orElse(null);
            if (target == null || lineage == null || !task.kind().equals(target.kind())
                    || !task.recordId().equals(target.recordId()) || !task.domain().equals(target.domain())) {
                return null;
            }
            JsonNode body = target.body();
            String child = body.path("childSessionId").textValue();
            if (StringUtils.isBlank(child) || visited.contains(child)) {
                return null;
            }
            var relation = lineage.findChildLineage(tenant, child);
            if (relation == null || !parent.equals(relation.parentSessionId())
                    || !task.recordId().equals(relation.parentChildRunId())
                    || !task.recordId().equals(body.path("childRunId").textValue())
                    || !task.kind().equals(body.path("kind").textValue())
                    || relation.rootSessionId() == null || !relation.rootSessionId().equals(body.path("rootSessionId").textValue())
                    || relation.depth() != body.path("depth").asInt(-1)) {
                return null;
            }
            return sessions.requireReadableSession(tenant, actor, child);
        } catch (ManagedAgentException error) {
            if (error.getStatus() != 403 && error.getStatus() != 404 && error.getStatus() != 409) {
                throw error;
            }
            return null;
        } catch (InvalidRecordException error) {
            return null;
        }
    }

    private final class Models {
        private final ArrayNode agents = JSON.arrayNode();
        private final ObjectNode totals = JSON.objectNode();
        private final ObjectNode sources = JSON.objectNode();
        private final ObjectNode overflow = JSON.objectNode();
        private final Map<String, ObjectNode> models = new LinkedHashMap<>();
        private final Map<String, JsonNode> recent = new LinkedHashMap<>();
        private boolean observed;
        private boolean allV2 = true;
        private boolean samplesTruncated;
        private boolean breakdownOmitted;
        private long revision;
        private long observedAt;

        void collect(SessionRecord session, ModelDiagnostics read, int depth) {
            reasons.addAll(read.coverageGaps());
            if (read.statistics() != null) {
                add(read.statistics());
            } else if (depth > 0) {
                reasons.add("child_statistics_unavailable");
            }
            for (Invocation link : children(session.sessionId(), depth)) {
                if (link.child() != null) {
                    var child = records.findModelDiagnostics(tenant, link.child().sessionId());
                    source(link, child, depth + 1);
                    collect(link.child(), child, depth + 1);
                }
            }
            if (depth == 0 && observed && read.statistics() == null) {
                reasons.add("root_statistics_unavailable");
            }
        }

        private void source(Invocation link, ModelDiagnostics read, int depth) {
            String id = link.child().sessionId();
            TaskRow task = link.task();
            JsonNode stats = read.statistics();
            String absent = link.child().workspace() == null ? "unsupported" : "not_recorded";
            boolean partial = !read.coverageGaps().isEmpty() || stats != null && !stats.path("coverage").path("gaps").isEmpty();
            ObjectNode source = agents.addObject().put("id", id).put("sessionId", id).put("taskId", task.taskId())
                    .put("type", task.kind()).put("depth", depth).put("name", wrapper(task) + " · " + StringUtils.left(task.taskId(), 12))
                    .put("availability", stats == null ? absent : partial ? "partial" : "available");
            JsonNode own = stats == null ? JSON.nullNode() : stats.path("totals");
            source.put("latencyMs", own.path("latencyMs").asLong());
            for (String field : List.of("tokens", "usageKnown")) {
                ObjectNode counters = source.putObject(field);
                for (String key : List.of("prompt", "candidates", "total", "cached", "thoughts")) {
                    counters.put(key, own.path(field).path(key).asLong());
                }
            }
        }

        private void add(JsonNode stats) {
            observed = true;
            if (stats.path("version").asInt(1) < 2) {
                allV2 = false;
            }
            revision = sum(revision, stats.path("snapshotRevision").asLong());
            observedAt = Math.max(observedAt, stats.path("observedAt").asLong());
            stats.path("coverage").path("gaps").forEach(gap -> reasons.add(gap.asText()));
            merge(totals, stats.path("totals"));
            merge(sources, stats.path("sources"));
            // The writer folds omitted models into overflow before dropping the names.
            merge(overflow, stats.path("overflow"));
            breakdownOmitted |= stats.path("modelBreakdownOmitted").asBoolean();
            for (JsonNode model : stats.path("models")) {
                String key = model.path("key").asText();
                ObjectNode entry = models.get(key);
                if (entry == null && models.size() >= 16) {
                    merge(overflow, model.path("metrics"));
                    breakdownOmitted = true;
                    reasons.add("model_breakdown_truncated");
                } else if (entry == null) {
                    models.put(key, model.deepCopy());
                } else {
                    merge((ObjectNode) entry.get("metrics"), model.path("metrics"));
                    if (entry.path("name").isNull() && model.path("name").isTextual()) {
                        entry.put("name", model.path("name").asText()).put("nameTruncated", model.path("nameTruncated").asBoolean());
                    }
                }
            }
            samplesTruncated |= stats.path("samplesTruncated").asBoolean();
            for (JsonNode sample : stats.path("recent")) {
                recent.putIfAbsent(sample.path("executionId").asText(), sample);
            }
        }

        // Validated statistics buckets contain only nested groups of nonnegative counters.
        private void merge(ObjectNode target, JsonNode bucket) {
            for (var field : bucket.properties()) {
                String key = field.getKey();
                if (field.getValue().isObject()) {
                    merge(target.has(key) ? (ObjectNode) target.get(key) : target.putObject(key), field.getValue());
                } else {
                    target.put(key, sum(target.path(key).asLong(), field.getValue().asLong()));
                }
            }
        }

        private long sum(long first, long second) {
            if (first > MAX_SAFE - second) {
                reasons.add("counter_overflow");
                return MAX_SAFE;
            }
            return first + second;
        }

        ObjectNode snapshot() {
            int version = allV2 ? 2 : 1;
            ObjectNode result = JSON.objectNode().put("version", version).put("snapshotRevision", revision)
                    .put("observedAt", observedAt)
                    .put("modelBreakdownOmitted", breakdownOmitted)
                    .put("samplesTruncated", samplesTruncated || recent.size() > 20);
            ManagedModelDiagnostics.GAPS.stream().filter(reasons::contains).forEach(result.putObject("coverage").putArray("gaps")::add);
            if (!allV2) {
                stripV2Timing(totals);
                sources.elements().forEachRemaining(ManagedSessionUsageRollup::stripV2Timing);
                stripV2Timing(overflow);
                models.values().forEach(model -> stripV2Timing(model.path("metrics")));
            }
            result.set("totals", totals);
            result.set("sources", sources);
            result.set("overflow", overflow);
            models.values().forEach(result.putArray("models")::add);
            ArrayNode recentArray = result.putArray("recent");
            recent.values().stream().sorted(Comparator.comparingLong((JsonNode sample) -> sample.path("at").asLong())
                    .thenComparing(sample -> sample.path("executionId").asText()))
                    .skip(Math.max(0, recent.size() - 20))
                    .forEach(sample -> recentArray.add(allV2 ? scrubTurnIdentity(sample) : stripV2Sample(sample)));
            return result;
        }
    }

    private static void stripV2Timing(JsonNode bucket) {
        if (bucket.path("timing") instanceof ObjectNode timing) {
            timing.remove(List.of("totalTimedGenerationMs", "totalOutputSpeedTokens", "totalOutputSpeedDurationMs"));
        }
    }

    /**
     * Samples of a subtree come from different Sessions, and their turn and attempt identities are only meaningful
     * inside their own Session; the parent rollup must not present them as its own.
     */
    private static ObjectNode scrubTurnIdentity(JsonNode sample) {
        ObjectNode copy = (ObjectNode) sample.deepCopy();
        copy.putNull("turnId").putNull("attemptId");
        return copy;
    }

    private static ObjectNode stripV2Sample(JsonNode sample) {
        ObjectNode copy = (ObjectNode) sample.deepCopy();
        copy.remove(List.of("startedAt", "model", "turnId", "attemptId", "firstVisibleOffsetMs",
                "inputTokens", "cachedTokens", "thoughtsTokens", "totalTokens"));
        return copy;
    }

    private static String wrapper(TaskRow task) {
        return "workflow".equals(task.kind()) ? "workflow" : "agent";
    }

    private final class Activity {
        private final Map<String, Tool> tools = new LinkedHashMap<>();
        private final Tool other = new Tool("other", "other");
        private boolean observed;

        BigInteger collect(SessionRecord session, JsonNode activity, int depth) {
            BigInteger accounted = BigInteger.ZERO;
            Map<String, Tool> wrappers = new LinkedHashMap<>();
            boolean ready = activity != null && "ready".equals(activity.path("readiness").asText());
            boolean hasOther = ready && activity.path("otherTools").path("requested").asLong() > 0;
            if (activity != null) {
                activity.path("coverageReasons").forEach(reason -> reasons.add(reason.asText()));
            }
            if (ready) {
                observed = true;
                for (JsonNode bucket : activity.path("toolBuckets")) {
                    String label = bucket.path("name").asText();
                    String name = StringUtils.substringAfter(label, ": ");
                    String key = bucket.path("key").asText();
                    JsonNode metrics = bucket.path("metrics");
                    if (("agent".equals(name) || "workflow".equals(name))
                            && (label.startsWith("hosted: ") || label.startsWith("builtin: "))) {
                        wrappers.computeIfAbsent(name, ignored -> new Tool(key, name)).counts(metrics);
                    } else {
                        Tool tool = tools.computeIfAbsent(key, ignored -> new Tool(key, StringUtils.defaultIfBlank(name, label)));
                        accounted = accounted.add(tool.ordinary(metrics));
                    }
                }
                if (hasOther) {
                    accounted = accounted.add(other.ordinary(activity.path("otherTools")));
                }
            } else if (depth > 0 || activity != null) {
                reasons.add(depth == 0 ? "root_activity_unavailable" : "child_activity_unavailable");
            }
            for (Invocation link : children(session.sessionId(), depth)) {
                observed = true;
                String name = wrapper(link.task());
                // A closed/unknown bucket may already count this task. Never synthesize a second call.
                Tool tool = hasOther ? wrappers.getOrDefault(name, other)
                        : wrappers.computeIfAbsent(name, ignored -> new Tool("hosted:" + name, name));
                if (tool == other) {
                    tool.complete = false;
                } else {
                    tool.call(link.task().projection().state());
                }
                BigInteger childTime = BigInteger.ZERO;
                boolean measured = false;
                if (link.child() != null) {
                    String id = link.child().sessionId();
                    ModelDiagnostics model = records.findModelDiagnostics(tenant, id);
                    childTime = collect(link.child(), records.findActivityStatistics(tenant, id), depth + 1);
                    measured = model.statistics() != null;
                    if (measured) {
                        reasons.addAll(model.coverageGaps());
                        model.statistics().path("coverage").path("gaps").forEach(gap -> reasons.add(gap.asText()));
                        childTime = childTime.add(counter(model.statistics().path("totals"), "latencyMs"));
                    } else {
                        reasons.add("child_statistics_unavailable");
                    }
                }
                accounted = accounted.add(childTime).add(tool.wall(link.task(), measured && tool != other, childTime));
            }
            for (Tool tool : wrappers.values()) {
                tool.reconcileOutcomes();
                tool.complete = tool.complete && tool.samples.compareTo(tool.expected) >= 0
                        && tool.samples.compareTo(tool.count) <= 0;
                tools.computeIfAbsent(tool.key, ignored -> new Tool(tool.key, tool.name)).merge(tool);
            }
            if (depth == 0 && observed && !ready) {
                reasons.add("root_activity_unavailable");
            }
            return accounted;
        }

        ObjectNode result() {
            ArrayNode rows = JSON.arrayNode();
            Tool total = new Tool("total", "total");
            tools.values().stream().sorted(Comparator.comparing((Tool tool) -> tool.attributed).reversed()
                    .thenComparing(Comparator.comparing((Tool tool) -> tool.duration).reversed())
                    .thenComparing(Comparator.comparing((Tool tool) -> tool.count).reversed()).thenComparing(tool -> tool.key))
                    .forEach(tool -> {
                        if (rows.size() >= 64) {
                            other.merge(tool);
                        } else {
                            rows.add(tool.json());
                            total.merge(tool);
                        }
                    });
            total.merge(other);
            if (!total.complete) {
                reasons.add("tool_timing_incomplete");
            }
            ObjectNode result = envelope(observed || !reasons.isEmpty(), "not_recorded").put("totalCalls", total.count.toString())
                    .put("totalSuccess", total.success.toString()).put("totalFail", total.fail.toString())
                    .put("totalDurationMs", total.duration.toString()).put("totalAttributedMs", total.attributed.toString())
                    .put("totalOverlapMs", total.overlap.toString());
            result.set("tools", rows);
            if (other.count.signum() > 0) {
                result.set("otherTools", other.json());
            }
            return result;
        }
    }

    private static BigInteger counter(JsonNode node, String key) {
        return new BigInteger(node.path(key).asText("0"));
    }

    private static final class Tool {
        private final String key;
        private final String name;
        private BigInteger count = BigInteger.ZERO;
        private BigInteger success = BigInteger.ZERO;
        private BigInteger fail = BigInteger.ZERO;
        private BigInteger expected = BigInteger.ZERO;
        private BigInteger executionFailures = BigInteger.ZERO;
        private BigInteger duration = BigInteger.ZERO;
        private BigInteger samples = BigInteger.ZERO;
        private BigInteger attributed = BigInteger.ZERO;
        private BigInteger overlap = BigInteger.ZERO;
        private boolean complete = true;
        private boolean projected;
        private BigInteger unknown = BigInteger.ZERO;
        private int completedTasks;
        private int failedTasks;

        Tool(String key, String name) {
            this.key = key;
            this.name = name;
        }

        BigInteger counts(JsonNode metrics) {
            projected = true;
            JsonNode execution = metrics.path("execution");
            JsonNode admission = metrics.path("admission");
            BigInteger ok = counter(execution, "success");
            BigInteger errors = counter(execution, "error").add(counter(execution, "cancelled"));
            count = count.add(counter(metrics, "requested"));
            success = success.add(ok);
            fail = fail.add(errors).add(counter(admission, "denied")).add(counter(admission, "invalid"));
            BigInteger unresolved = counter(execution, "unknown");
            BigInteger expectedSamples = ok.add(errors).add(unresolved).add(counter(execution, "running"));
            expected = expected.add(expectedSamples);
            executionFailures = executionFailures.add(errors);
            unknown = unknown.add(unresolved);
            return expectedSamples;
        }

        BigInteger ordinary(JsonNode metrics) {
            BigInteger calls = counts(metrics);
            JsonNode timing = metrics.path("timing");
            BigInteger ms = counter(timing, "executionDurationMs");
            BigInteger measured = counter(timing, "executionDurationSamples");
            duration = duration.add(ms);
            samples = samples.add(measured);
            attributed = attributed.add(ms);
            complete = complete && measured.compareTo(calls) >= 0;
            return ms;
        }

        void call(String state) {
            if (!projected) {
                count = count.add(BigInteger.ONE);
            }
            if ("completed".equals(state)) {
                completedTasks++;
            } else if ("failed".equals(state) || "cancelled".equals(state)) {
                failedTasks++;
            }
        }

        void reconcileOutcomes() {
            // Task outcomes overlap projected execution outcomes; only fill unknown slots.
            BigInteger missingFailures = BigInteger.valueOf(failedTasks).subtract(executionFailures).max(BigInteger.ZERO);
            BigInteger missingSuccesses = BigInteger.valueOf(completedTasks).subtract(success).max(BigInteger.ZERO);
            BigInteger slots = projected ? unknown : count;
            if (failedTasks > 0 && completedTasks > 0 && missingFailures.add(missingSuccesses).compareTo(slots) > 0) {
                // Competing outcomes cannot be matched to individual unknown calls.
                return;
            }
            fail = fail.add(missingFailures.min(slots));
            success = success.add(missingSuccesses.min(slots));
        }

        BigInteger wall(TaskRow task, boolean measured, BigInteger childTime) {
            Long start = task.projection().startedAt();
            Long end = task.projection().settledAt();
            if (start == null || end == null || end < start) {
                complete = false;
                return BigInteger.ZERO;
            }
            BigInteger ms = BigInteger.valueOf(end - start);
            duration = duration.add(ms);
            if (!measured) {
                complete = false;
                return BigInteger.ZERO;
            }
            BigInteger shared = ms.min(childTime);
            samples = samples.add(BigInteger.ONE);
            overlap = overlap.add(shared);
            attributed = attributed.add(ms.subtract(shared));
            return ms.subtract(shared);
        }

        void merge(Tool tool) {
            count = count.add(tool.count);
            success = success.add(tool.success);
            fail = fail.add(tool.fail);
            duration = duration.add(tool.duration);
            samples = samples.add(tool.samples);
            overlap = overlap.add(tool.overlap);
            attributed = attributed.add(tool.attributed);
            complete &= tool.complete;
        }

        ObjectNode json() {
            return JSON.objectNode().put("key", key).put("name", name).put("count", count.toString())
                    .put("success", success.toString()).put("fail", fail.toString()).put("durationMs", duration.toString())
                    .put("measuredCount", samples.toString()).put("attributedMs", attributed.toString())
                    .put("overlapMs", overlap.toString()).put("timingComplete", complete);
        }
    }
}
