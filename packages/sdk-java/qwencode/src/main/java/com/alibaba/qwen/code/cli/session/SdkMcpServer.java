package com.alibaba.qwen.code.cli.session;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

import com.alibaba.fastjson2.JSONObject;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** Local, tools-only MCP server. Finish registration before creating a Session. */
public final class SdkMcpServer {
    private static final Logger log = LoggerFactory.getLogger(SdkMcpServer.class);

    @FunctionalInterface
    public interface Handler {
        /** Validate arguments and return text. Respect thread interruption on cancellation. */
        String call(JSONObject arguments) throws Exception;
    }

    final String name;
    private final Map<String, Map<String, Object>> definitions = new LinkedHashMap<>();
    private final Map<String, Handler> handlers = new LinkedHashMap<>();

    public SdkMcpServer(String name) {
        if (name == null || name.isBlank()) {
            throw new IllegalArgumentException("Missing server name");
        }
        this.name = name;
    }

    public synchronized SdkMcpServer tool(String tool, String description, JSONObject inputSchema, Handler handler) {
        if (tool == null || tool.isBlank() || handlers.containsKey(tool)) {
            throw new IllegalArgumentException("Missing or duplicate tool: " + tool);
        }
        if (inputSchema == null || !"object".equals(inputSchema.getString("type"))) {
            throw new IllegalArgumentException("Expected object input schema");
        }
        if (description == null) {
            throw new IllegalArgumentException("Missing tool description");
        }
        Objects.requireNonNull(handler, "Missing tool handler");
        definitions.put(tool, Map.of("name", tool, "description", description, "inputSchema", JSONObject.parseObject(inputSchema.toJSONString())));
        handlers.put(tool, handler);
        return this;
    }

    synchronized SdkMcpServer snapshot() {
        SdkMcpServer copy = new SdkMcpServer(name);
        copy.definitions.putAll(definitions);
        copy.handlers.putAll(handlers);
        return copy;
    }

    List<Map<String, Object>> tools() {
        return List.copyOf(definitions.values());
    }

    Map<String, Object> invoke(JSONObject params) {
        Handler handler = handlers.get(params.getString("name"));
        if (handler == null) {
            return text("Unknown tool", true);
        }
        try {
            JSONObject args = params.getJSONObject("arguments");
            return text(handler.call(args == null ? new JSONObject() : args), false);
        } catch (VirtualMachineError | ThreadDeath fatal) {
            throw fatal;
        } catch (Throwable e) {
            if (e instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            } else {
                log.warn("MCP tool {} failed ({})", params.getString("name"), e.getClass().getName());
            }
            return text("Tool execution failed", true);
        }
    }

    private static Map<String, Object> text(String value, boolean error) {
        return Map.of("content", List.of(Map.of("type", "text", "text", value)), "isError", error);
    }
}
