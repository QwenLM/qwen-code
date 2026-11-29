"""qwen_code_sdk package exports."""

from __future__ import annotations

from collections.abc import AsyncIterable, Iterable, Mapping
from typing import Any

from .errors import (
    AbortError,
    ControlRequestTimeoutError,
    ProcessExitError,
    QwenSDKError,
    ValidationError,
)
from .mcp import McpSdkServer, McpTool, create_sdk_mcp_server, tool
from .protocol import (
    APIAssistantMessage,
    APIUserMessage,
    ContentBlock,
    SDKAssistantMessage,
    SDKMessage,
    SDKPartialAssistantMessage,
    SDKResultMessage,
    SDKSystemMessage,
    SDKUserMessage,
    TextBlock,
    ThinkingBlock,
    ToolResultBlock,
    ToolUseBlock,
    Usage,
    is_control_cancel,
    is_control_request,
    is_control_response,
    is_sdk_assistant_message,
    is_sdk_partial_assistant_message,
    is_sdk_result_message,
    is_sdk_system_message,
    is_sdk_user_message,
)
from .query import Query, query
from .sync_query import SyncQuery
from .types import (
    AuthType,
    CanUseTool,
    CanUseToolContext,
    Effort,
    EffortOverride,
    EffortStatus,
    PermissionAllowResult,
    PermissionDenyResult,
    PermissionMode,
    PermissionResult,
    PermissionSuggestion,
    QueryOptions,
    QueryOptionsDict,
    TimeoutOptions,
    TimeoutOptionsDict,
)


def query_sync(
    prompt: str | Iterable[SDKUserMessage] | AsyncIterable[SDKUserMessage],
    options: QueryOptions | QueryOptionsDict | Mapping[str, Any] | None = None,
) -> SyncQuery:
    return SyncQuery(prompt=prompt, options=options)


__all__ = [
    "APIAssistantMessage",
    "APIUserMessage",
    "AbortError",
    "AuthType",
    "CanUseTool",
    "CanUseToolContext",
    "ContentBlock",
    "ControlRequestTimeoutError",
    "Effort",
    "EffortOverride",
    "EffortStatus",
    "McpSdkServer",
    "McpTool",
    "PermissionAllowResult",
    "PermissionDenyResult",
    "PermissionMode",
    "PermissionResult",
    "PermissionSuggestion",
    "ProcessExitError",
    "Query",
    "QueryOptions",
    "QueryOptionsDict",
    "QwenSDKError",
    "SDKAssistantMessage",
    "SDKMessage",
    "SDKPartialAssistantMessage",
    "SDKResultMessage",
    "SDKSystemMessage",
    "SDKUserMessage",
    "SyncQuery",
    "TextBlock",
    "ThinkingBlock",
    "TimeoutOptions",
    "TimeoutOptionsDict",
    "ToolResultBlock",
    "ToolUseBlock",
    "Usage",
    "ValidationError",
    "create_sdk_mcp_server",
    "is_control_cancel",
    "is_control_request",
    "is_control_response",
    "is_sdk_assistant_message",
    "is_sdk_partial_assistant_message",
    "is_sdk_result_message",
    "is_sdk_system_message",
    "is_sdk_user_message",
    "query",
    "query_sync",
    "tool",
]
