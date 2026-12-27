package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeMountOperation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Proxy;
import java.time.Duration;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;

class RuntimeBrokerReservedExecutionCallIdTest {
    private static <T> T stub(Class<T> iface) {
        return iface.cast(Proxy.newProxyInstance(iface.getClassLoader(),
                new Class<?>[] {iface}, (proxy, method, args) -> {
                    if ("close".equals(method.getName())) {
                        return null;
                    }
                    if (iface == RuntimeSessionRepository.class && "mountOperations".equals(method.getName())) {
                        return stub(RuntimeMountOperation.Store.class);
                    }
                    throw new UnsupportedOperationException(method.getName());
                }));
    }

    private static void assertReservedRejected(org.junit.jupiter.api.function.Executable call) {
        RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class, call);
        assertEquals(400, error.getStatusCode());
        assertEquals("runtime_reference_invalid", error.getCode());
        assertFalse(error.isRetryable());
    }

    @Test
    void reservedTerminalHoldNamespaceIsRejectedAtAllToolExecutionEntries() {
        String reserved = TerminalHolds.RESERVED_CALL_ID_PREFIX + "abc:process";
        assertReservedRejected(() -> TerminalHolds.checkedExecutionCallId(reserved));
        assertEquals("exec-1", TerminalHolds.checkedExecutionCallId("exec-1"));
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                stub(HarnessSessionResolver.class),
                stub(RuntimeProvisioner.class), stub(RuntimeTransport.class),
                stub(RuntimeBindingRepository.class),
                stub(RuntimeSessionRepository.class),
                stub(ToolExecutionRepository.class), "owner",
                Duration.ofSeconds(30), Duration.ofSeconds(30))) {
            List<org.junit.jupiter.api.function.Executable> entries = List.of(
                    () -> service.startExecution("harness", "runtime", reserved, "{}"),
                    () -> service.startExecution("harness", "runtime", reserved),
                    () -> service.getExecution("harness", "runtime", reserved),
                    () -> service.acknowledgeExecution("harness", "runtime", reserved, Map.of()),
                    () -> service.cancelExecution("harness", "runtime", reserved),
                    () -> service.reconcileExecution("harness", "runtime", reserved),
                    () -> service.observeExecution("harness", "runtime", reserved));
            entries.forEach(RuntimeBrokerReservedExecutionCallIdTest::assertReservedRejected);
        }
    }
}
