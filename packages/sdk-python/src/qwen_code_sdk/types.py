"""Public type definitions for qwen_code_sdk."""

from __future__ import annotations

import math
from collections.abc import Awaitable, Callable, Mapping, MutableMapping
from dataclasses import dataclass
from functools import partial
from inspect import Signature, isasyncgenfunction, iscoroutinefunction, signature
from typing import (
    Any,
    Literal,
    TypeAlias,
    TypedDict,
    cast,
)

from typing_extensions import NotRequired

PermissionMode: TypeAlias = Literal["default", "plan", "auto-edit", "auto", "yolo"]
AuthType: TypeAlias = Literal[
    "openai",
    "openai-responses",
    "anthropic",
    "qwen-oauth",
    "gemini",
    "vertex-ai",
]
Effort: TypeAlias = Literal["low", "medium", "high", "xhigh", "max"]


class EffortOverride(TypedDict):
    source: Literal["extra_body", "samplingParams"]
    field: Literal["enable_thinking", "reasoning_effort", "thinking_budget"]


class EffortStatus(TypedDict):
    applied: bool
    override: EffortOverride | None
    reason: NotRequired[str]


class PermissionSuggestion(TypedDict):
    type: Literal["allow", "deny", "modify"]
    label: str
    description: NotRequired[str]
    modifiedInput: NotRequired[Any]


class PermissionAllowResult(TypedDict):
    behavior: Literal["allow"]
    updatedInput: NotRequired[dict[str, Any]]


class PermissionDenyResult(TypedDict):
    behavior: Literal["deny"]
    message: NotRequired[str]
    interrupt: NotRequired[bool]


PermissionResult: TypeAlias = PermissionAllowResult | PermissionDenyResult


class CanUseToolContext(TypedDict):
    cancel_event: Any
    suggestions: list[PermissionSuggestion] | None
    blocked_path: str | None


CanUseTool: TypeAlias = Callable[
    [str, dict[str, Any], CanUseToolContext],
    Awaitable[PermissionResult],
]


class TimeoutOptionsDict(TypedDict, total=False):
    """Timeout configuration. All values are in seconds."""

    can_use_tool: float
    control_request: float
    stream_close: float


@dataclass(frozen=True)
class TimeoutOptions:
    can_use_tool: float = 60.0
    control_request: float = 60.0
    stream_close: float = 60.0

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any] | None) -> TimeoutOptions:
        if value is None:
            return cls()

        def _read(name: str, default: float) -> float:
            raw = value.get(name, default)
            if isinstance(raw, bool) or not isinstance(raw, (int, float)):
                raise TypeError(f"timeout.{name} must be a positive number")
            if raw <= 0:
                raise ValueError(f"timeout.{name} must be a positive number")
            return float(raw)

        options = cls(
            can_use_tool=_read("can_use_tool", 60.0),
            control_request=_read("control_request", 60.0),
            stream_close=_read("stream_close", 60.0),
        )
        options.validate_control_request_serializable()
        return options

    def control_request_milliseconds(self) -> float:
        return self.control_request * 1000

    def validate_control_request_serializable(self) -> None:
        """Reject a control-request budget the initialize payload cannot carry.

        The CLI parses that payload with the strict `JSON.parse`, which rejects
        the non-standard `Infinity` literal and would kill the session at
        startup. The millisecond product overflows for a finite number of
        seconds, and `can_use_tool`/`stream_close` never reach the wire, so they
        keep accepting `inf` as "wait indefinitely".
        """
        if not math.isfinite(self.control_request_milliseconds()):
            raise ValueError(
                "timeout.control_request is too large to serialize in milliseconds"
            )


class QueryOptionsDict(TypedDict, total=False):
    cwd: str
    model: str
    path_to_qwen_executable: str
    permission_mode: PermissionMode
    can_use_tool: CanUseTool
    env: dict[str, str]
    system_prompt: str
    append_system_prompt: str
    debug: bool
    max_session_turns: int
    core_tools: list[str]
    exclude_tools: list[str]
    allowed_tools: list[str]
    auth_type: AuthType
    include_partial_messages: bool
    resume: str
    continue_session: bool
    session_id: str
    timeout: TimeoutOptionsDict
    mcp_servers: dict[str, dict[str, Any]]
    stderr: Callable[[str], object]
    fork_session: bool
    max_tool_calls: int
    max_subagent_depth: int
    agents: list[dict[str, Any]]
    include_directories: list[str]
    extra_args: list[str]
    extensions: list[str]
    allowed_mcp_server_names: list[str]
    fallback_model: list[str]
    proxy: str
    sandbox: bool
    safe_mode: bool
    insecure: bool
    worktree: bool
    disabled_slash_commands: list[str]
    effort: Effort


@dataclass
class QueryOptions:
    cwd: str | None = None
    model: str | None = None
    path_to_qwen_executable: str | None = None
    permission_mode: PermissionMode | None = None
    can_use_tool: CanUseTool | None = None
    env: dict[str, str] | None = None
    system_prompt: str | None = None
    append_system_prompt: str | None = None
    debug: bool = False
    max_session_turns: int | None = None
    core_tools: list[str] | None = None
    exclude_tools: list[str] | None = None
    allowed_tools: list[str] | None = None
    auth_type: AuthType | None = None
    include_partial_messages: bool = False
    resume: str | None = None
    continue_session: bool = False
    session_id: str | None = None
    timeout: TimeoutOptions = TimeoutOptions()
    mcp_servers: dict[str, dict[str, Any]] | None = None
    stderr: Callable[[str], object] | None = None
    fork_session: bool = False
    max_tool_calls: int | None = None
    max_subagent_depth: int | None = None
    agents: list[dict[str, Any]] | None = None
    include_directories: list[str] | None = None
    extra_args: list[str] | None = None
    extensions: list[str] | None = None
    allowed_mcp_server_names: list[str] | None = None
    fallback_model: list[str] | None = None
    proxy: str | None = None
    sandbox: bool = False
    safe_mode: bool = False
    insecure: bool = False
    worktree: bool = False
    disabled_slash_commands: list[str] | None = None
    effort: Effort | None = None

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any] | None) -> QueryOptions:
        if value is None:
            return cls()

        data: MutableMapping[str, Any] = dict(value)
        timeout = TimeoutOptions.from_mapping(data.get("timeout"))

        return cls(
            cwd=_as_optional_str(data, "cwd"),
            model=_as_optional_str(data, "model"),
            path_to_qwen_executable=_as_optional_str(data, "path_to_qwen_executable"),
            permission_mode=cast(
                PermissionMode | None,
                _as_optional_str(data, "permission_mode"),
            ),
            can_use_tool=cast(
                CanUseTool | None,
                _as_optional_callable(data, "can_use_tool"),
            ),
            env=_as_optional_str_dict(data, "env"),
            system_prompt=_as_optional_str(data, "system_prompt"),
            append_system_prompt=_as_optional_str(data, "append_system_prompt"),
            debug=_as_optional_bool(data, "debug") or False,
            max_session_turns=_as_optional_int(data, "max_session_turns"),
            core_tools=_as_optional_str_list(data, "core_tools"),
            exclude_tools=_as_optional_str_list(data, "exclude_tools"),
            allowed_tools=_as_optional_str_list(data, "allowed_tools"),
            auth_type=cast(
                AuthType | None,
                _as_optional_str(data, "auth_type"),
            ),
            include_partial_messages=_as_optional_bool(data, "include_partial_messages")
            or False,
            resume=_as_optional_str(data, "resume"),
            continue_session=_as_optional_bool(data, "continue_session") or False,
            session_id=_as_optional_str(data, "session_id"),
            timeout=timeout,
            mcp_servers=_as_optional_nested_dict(data, "mcp_servers"),
            stderr=cast(
                Callable[[str], object] | None,
                _as_optional_callable(data, "stderr"),
            ),
            fork_session=_as_optional_bool(data, "fork_session") or False,
            max_tool_calls=_as_optional_int(data, "max_tool_calls"),
            max_subagent_depth=_as_optional_int(data, "max_subagent_depth"),
            agents=_as_optional_list_of_dicts(data, "agents"),
            include_directories=_as_optional_str_list(data, "include_directories"),
            extra_args=_as_optional_str_list(data, "extra_args"),
            extensions=_as_optional_str_list(data, "extensions"),
            allowed_mcp_server_names=_as_optional_str_list(
                data, "allowed_mcp_server_names"
            ),
            fallback_model=_as_optional_str_list(data, "fallback_model"),
            proxy=_as_optional_str(data, "proxy"),
            sandbox=_as_optional_bool(data, "sandbox") or False,
            safe_mode=_as_optional_bool(data, "safe_mode") or False,
            insecure=_as_optional_bool(data, "insecure") or False,
            worktree=_as_optional_bool(data, "worktree") or False,
            disabled_slash_commands=_as_optional_str_list(
                data, "disabled_slash_commands"
            ),
            effort=cast(
                Effort | None,
                _as_optional_str(data, "effort"),
            ),
        )


def _as_optional_str(data: Mapping[str, Any], key: str) -> str | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise TypeError(f"{key} must be a string")
    return raw


def _as_optional_int(data: Mapping[str, Any], key: str) -> int | None:
    raw = data.get(key)
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise TypeError(f"{key} must be an integer")
    return int(raw)


def _as_optional_bool(data: Mapping[str, Any], key: str) -> bool | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, bool):
        raise TypeError(f"{key} must be a boolean")
    return raw


def _as_optional_callable(
    data: Mapping[str, Any], key: str
) -> Callable[..., Any] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not callable(raw):
        raise TypeError(f"{key} must be callable")
    if key == "can_use_tool":
        _validate_can_use_tool_callable(raw, error_type=TypeError)
    elif key == "stderr":
        _validate_stderr_callable(raw, error_type=TypeError)
    return cast(Callable[..., Any], raw)


def _validate_can_use_tool_callable(value: object, error_type: type[Exception]) -> None:
    if not callable(value):
        raise error_type("can_use_tool must be callable")

    if not _is_async_callable(value):
        raise error_type("can_use_tool must be an async callable")

    try:
        sig = signature(value, follow_wrapped=False)
    except (TypeError, ValueError):
        return

    if not _supports_argument_count(sig, 3):
        raise error_type(
            "can_use_tool must accept exactly 3 positional arguments "
            "and no required keyword-only arguments"
        )


def _validate_stderr_callable(value: object, error_type: type[Exception]) -> None:
    if not callable(value):
        raise error_type("stderr must be callable")

    inspected: dict[int, object] = {}
    while callable(value):
        target: object = value
        while isinstance(target, partial):
            target = target.func
        if (
            _is_async_callable(target)
            or isasyncgenfunction(target)
            or isasyncgenfunction(type(target).__call__)
        ):
            raise error_type("stderr must be a sync callable")

        try:
            sig = signature(value, follow_wrapped=False)
        except (TypeError, ValueError):
            value = _unwrap_stderr_callable(value, inspected)
            continue

        if not _supports_argument_count(sig, 1):
            raise error_type(
                "stderr must accept exactly 1 positional argument "
                "and no required keyword-only arguments"
            )
        return


def _unwrap_stderr_callable(value: object, inspected: dict[int, object]) -> object:
    if id(value) in inspected:
        return None
    # Keep reconstructed partials alive so their IDs cannot be reused.
    inspected[id(value)] = value
    if isinstance(value, partial):
        wrapped = _unwrap_stderr_callable(value.func, inspected)
        if callable(wrapped):
            return partial(wrapped, *value.args, **value.keywords)
        return None
    return getattr(value, "__wrapped__", None)


def _is_async_callable(value: object) -> bool:
    while isinstance(value, partial):
        value = value.func
    return iscoroutinefunction(value) or iscoroutinefunction(type(value).__call__)


def _supports_argument_count(sig: Signature, count: int) -> bool:
    try:
        sig.bind(*([None] * count))
    except TypeError:
        return False
    return True


def _as_optional_str_dict(data: Mapping[str, Any], key: str) -> dict[str, str] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise TypeError(f"{key} must be a mapping of string to string")

    parsed: dict[str, str] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, str):
            raise TypeError(f"{key} must be a mapping of string to string")
        parsed[k] = v
    return parsed


def _as_optional_str_list(data: Mapping[str, Any], key: str) -> list[str] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise TypeError(f"{key} must be a list of strings")
    if any(not isinstance(item, str) for item in raw):
        raise TypeError(f"{key} must be a list of strings")
    return list(raw)


def _as_optional_nested_dict(
    data: Mapping[str, Any], key: str
) -> dict[str, dict[str, Any]] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise TypeError(f"{key} must be a mapping")

    parsed: dict[str, dict[str, Any]] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, Mapping):
            raise TypeError(f"{key} must be a mapping of string to mapping")
        parsed[k] = dict(v)
    return parsed


def _as_optional_list_of_dicts(
    data: Mapping[str, Any], key: str
) -> list[dict[str, Any]] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise TypeError(f"{key} must be a list of mappings")
    if any(not isinstance(item, Mapping) for item in raw):
        raise TypeError(f"{key} must be a list of mappings")
    return [dict(item) for item in raw]
