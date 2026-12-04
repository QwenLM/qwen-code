from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
from qwen_code_sdk import (
    TimeoutOptions,
    ValidationError,
    create_sdk_mcp_server,
    query,
    tool,
)


async def handler(args: dict[str, Any]) -> dict[str, Any]:
    return {"content": []}


@pytest.mark.parametrize("name", ["", " \t"])
def test_registration_rejects_blank_tool_names(name: str) -> None:
    with pytest.raises(ValidationError, match="MCP tool name cannot be empty"):
        tool(name, "fixture", {"type": "object"})


@pytest.mark.parametrize(
    ("name", "version"),
    [("", "1.0.0"), (" \t", "1.0.0"), ("workers", ""), ("workers", " \t")],
)
def test_registration_rejects_blank_server_identity(name: str, version: str) -> None:
    with pytest.raises(ValidationError, match="name and version cannot be empty"):
        create_sdk_mcp_server(name, version)


def test_server_rejects_undecorated_tool_handler() -> None:
    with pytest.raises(ValidationError, match="tools must be registered with @tool"):
        create_sdk_mcp_server("workers", tools=[handler])  # type: ignore[list-item]


def test_registration_requires_an_async_handler() -> None:
    def sync_handler(args: dict[str, Any]) -> dict[str, Any]:
        return {"content": []}

    with pytest.raises(ValidationError, match="handler must be async"):
        tool("work", "fixture", {"type": "object"})(sync_handler)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("schema", "error"),
    [
        ({"type": "array"}, "must describe an object"),
        ({"type": "object", "default": object()}, "must be JSON serializable"),
    ],
)
def test_registration_rejects_invalid_tool_schemas(
    schema: dict[str, Any], error: str
) -> None:
    with pytest.raises(ValidationError, match=error):
        tool("work", "fixture", schema)(handler)


def test_registration_rejects_duplicate_tool_names() -> None:
    first = tool("work", "first", {"type": "object"})(handler)
    second = tool("work", "second", {"type": "object"})(handler)
    with pytest.raises(ValidationError, match="tool names must be unique"):
        create_sdk_mcp_server("workers", tools=[first, second])


def test_server_key_matches_name() -> None:
    with pytest.raises(ValidationError, match="key must match the SDK server name"):
        query("fixture", {"mcp_servers": {"alias": create_sdk_mcp_server("workers")}})


def test_registration_accepts_async_callable_objects() -> None:
    class Handler:
        async def __call__(self, args: dict[str, Any]) -> dict[str, Any]:
            return {"content": []}

    registered = tool("work", "fixture", {"type": "object"})(Handler())
    assert registered.name == "work"


@pytest.mark.parametrize("timeout", [0.0, float("inf"), float("nan")])
def test_mcp_deadline_must_be_finite_and_positive(timeout: float) -> None:
    with pytest.raises(ValueError, match=r"timeout\.mcp_request"):
        TimeoutOptions(mcp_request=timeout)


def test_mcp_deadline_matches_existing_cli_default() -> None:
    controller = (
        Path(__file__).resolve().parents[4]
        / "packages/cli/src/nonInteractive/control/controllers/sdkMcpController.ts"
    )
    if not controller.is_file():
        pytest.skip("CLI source is not included in this SDK checkout")
    deadline = re.search(
        r"^const MCP_REQUEST_TIMEOUT = ([0-9_]+);",
        controller.read_text(encoding="utf-8"),
        re.MULTILINE,
    )
    assert deadline is not None, "CLI MCP deadline is missing"
    assert TimeoutOptions().mcp_request * 1000 == int(deadline[1])


def test_mcp_deadline_can_be_overridden() -> None:
    assert TimeoutOptions.from_mapping({"mcp_request": 0.25}).mcp_request == 0.25
