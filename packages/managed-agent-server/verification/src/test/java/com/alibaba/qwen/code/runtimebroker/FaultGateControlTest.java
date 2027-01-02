package com.alibaba.qwen.code.runtimebroker;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.persistence.FaultGateRig;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static com.alibaba.qwen.code.runtimebroker.persistence.FaultGateRig.HARNESS;
import static com.alibaba.qwen.code.runtimebroker.persistence.FaultGateRig.SESSION;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** FG1: the rig itself, proven by a run with no fault injected. */
@Tag("fault-gate")
class FaultGateControlTest {
    private FaultGateRig rig;

    @BeforeEach
    void openRig() throws Exception {
        rig = FaultGateRig.open();
    }

    @AfterEach
    void closeRig() throws Exception {
        if (rig != null) {
            rig.close();
        }
    }

    @Test
    void aToolCallSettlesOnceThroughTheRealWorkerAndProxy()
            throws Exception {
        FaultProxy proxy = rig.proxy();
        BrokerProcess broker = rig.broker("control", proxy,
                FaultGateRig.Provisioner.LOCAL_PROCESS);
        assertEquals("READY", broker.warm(HARNESS).object()
                .getString("state"), rig.logs());
        // Warm attests the worker once during startup; the service validates
        // that returned attestation without issuing a duplicate round trip.
        assertEquals(1, proxy.count("attest"),
                "Warm must reuse the provisioner's startup attestation; verify the "
                        + "Broker runs freshly built reactor classes with -am\n"
                        + rig.diagnostics() + rig.logs());
        broker.acquire(HARNESS, SESSION).requireOk();
        // A later use of the in-memory lease re-proves its identity.
        assertEquals(2, proxy.count("attest"));
        String execution = broker.create(HARNESS, SESSION, "key-1",
                FaultGateRig.shell("call-1", "echo ran >> control"))
                .object().getString("executionCallId");

        ToolExecutionRecord settled = rig.awaitExecution(execution,
                ToolExecutionRecord::isSettled, "settled execution");
        assertEquals("success", settled.getExecutionStatus());
        assertEquals(java.util.Set.of("sessionId", "promptId", "callId", "argsDigest", "dispatchMode"),
                settled.getReference().keySet());
        assertEquals("deferred", settled.getReference().get("dispatchMode"));
        assertEquals(List.of("ran"), rig.marker("control"));
        assertEquals(1, proxy.count("execute"));
        // A failed wait would name that execute and the worker it reached.
        String diagnostics = rig.diagnostics();
        assertTrue(diagnostics.contains("execute=1"), diagnostics);
        assertTrue(diagnostics.contains("live workers: ["
                + broker.workers().get(0).pid() + "]"), diagnostics);

        // The Runtime answers a lookup by the original identity with the
        // same result the Broker recorded.
        RuntimeBindingRecord binding = rig.activeBinding();
        Map<String, Object> status = new HttpRuntimeTransport()
                .status(binding.getLease(), rig.session(),
                        settled.getReference(), 0)
                .toCompletableFuture().get(10, TimeUnit.SECONDS);
        assertEquals("settled", status.get("state"));
        assertTrue(BrokerValues.sameJsonMap(settled.getResult(),
                BrokerValues.immutableMap(castMap(status.get("result")))));
        assertEquals(Boolean.TRUE, broker.release(HARNESS, SESSION)
                .requireOk().value());
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> castMap(Object value) {
        return (Map<String, Object>) value;
    }
}
