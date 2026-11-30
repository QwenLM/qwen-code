"""Register Python tool handlers as a Qwen SDK MCP server."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from inspect import iscoroutinefunction
from typing import Any

from .errors import ValidationError

ToolHandler = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


@dataclass(frozen=True)
class McpTool:
    name: str
    description: str
    input_schema: dict[str, Any]
    handler: ToolHandler


@dataclass(frozen=True)
class McpSdkServer:
    name: str
    version: str
    tools: tuple[McpTool, ...]


def tool(
    name: str, description: str, input_schema: dict[str, Any]
) -> Callable[[ToolHandler], McpTool]:
    """Register an async handler that returns an MCP call-tool result."""
    if not name.strip():
        raise ValidationError("MCP tool name cannot be empty")
    if input_schema.get("type") != "object":
        raise ValidationError("MCP tool input schema must describe an object")
    try:
        schema = json.loads(json.dumps(input_schema, allow_nan=False))
    except (TypeError, ValueError) as exc:
        raise ValidationError(
            "MCP tool input schema must be JSON serializable"
        ) from exc

    def decorate(handler: ToolHandler) -> McpTool:
        # Async functions and callable objects with an async __call__ both work.
        handler_call = getattr(handler, "__call__", None)  # noqa: B004
        if not (iscoroutinefunction(handler) or iscoroutinefunction(handler_call)):
            raise ValidationError("MCP tool handler must be async")
        return McpTool(name, description, schema, handler)

    return decorate


def create_sdk_mcp_server(
    name: str, version: str = "1.0.0", tools: Iterable[McpTool] = ()
) -> McpSdkServer:
    """Describe a tool-only MCP server that runs inside the Python SDK."""
    if not name.strip() or not version.strip():
        raise ValidationError("MCP server name and version cannot be empty")
    registered = tuple(tools)
    if any(not isinstance(entry, McpTool) for entry in registered):
        raise ValidationError("MCP server tools must be registered with @tool")
    if len({entry.name for entry in registered}) != len(registered):
        raise ValidationError("MCP server tool names must be unique")
    return McpSdkServer(name, version, registered)
