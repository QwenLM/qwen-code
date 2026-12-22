package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Proxy;
import java.time.Duration;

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
                    throw new UnsupportedOperationException(method.getName());
                }));
    }

    @Test
    void reservedTerminalHoldNamespaceIsRejectedAtToolExecutionEntry() {
        String reserved = TerminalHolds.RESERVED_CALL_ID_PREFIX + "abc:process";
        assertThrows(RuntimeBrokerException.class,
                () -> TerminalHolds.checkedExecutionCallId(reserved));
        assertEquals("exec-1", TerminalHolds.checkedExecutionCallId("exec-1"));
        try (RuntimeBrokerService service = new RuntimeBrokerService(
                stub(HarnessSessionResolver.class),
                stub(RuntimeProvisioner.class), stub(RuntimeTransport.class),
                stub(RuntimeBindingRepository.class),
                stub(RuntimeSessionRepository.class),
                stub(ToolExecutionRepository.class), "owner",
                Duration.ofSeconds(30), Duration.ofSeconds(30))) {
            RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                    () -> service.startExecution("harness", "runtime", reserved, "{}"));
            assertEquals(400, error.getStatusCode());
            assertEquals("runtime_reference_invalid", error.getCode());
            assertFalse(error.isRetryable());
        }
    }
}
