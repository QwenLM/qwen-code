package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.runtimebroker.RuntimeLease;

import java.net.http.HttpClient;
import java.time.Duration;

public final class HttpRuntimeTransportTestAccess {
    private HttpRuntimeTransportTestAccess() {
    }

    public static HttpRuntimeTransport create(HttpClient client, Duration timeout) {
        return new HttpRuntimeTransport(client, timeout);
    }

    public static HttpRuntimeTransport create(WorkerHttpAdapter adapter, Duration timeout) {
        return new HttpRuntimeTransport(adapter, timeout, RuntimeLease::getEndpoint);
    }
}
