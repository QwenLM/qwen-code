"""Exercise embedded MCP over the same subprocess control frames as the CLI."""

from __future__ import annotations

import asyncio
import json
import textwrap
from pathlib import Path
from typing import Any

import pytest
import qwen_code_sdk as sdk

FAKE_CLI = """
#!/usr/bin/env python3
import json
import sys


def read():
    return json.loads(sys.stdin.readline())


def send(message):
    print(json.dumps(message), flush=True)


def exchange(request, message):
    send({
        "type": "control_request",
        "request_id": request,
        "request": {
            "subtype": "mcp_message",
            "server_name": "orders",
            "message": {"jsonrpc": "2.0", **message},
        },
    })
    reply = read()
    assert reply["type"] == "control_response", reply
    assert reply["response"]["request_id"] == request, reply
    assert reply["response"]["subtype"] == "success", reply
    return reply["response"]["response"]["mcp_response"]


init = read()
assert init["request"]["subtype"] == "initialize", init
assert init["request"]["sdkMcpServers"] == {
    "orders": {"type": "sdk", "name": "orders"}
}, init
assert init["request"]["mcpServers"] == {"external": {"command": "fixture"}}, init

mcp_init = exchange(
    "initialize-mcp", {
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "fixture", "version": "1.0"},
        },
    }
)
assert mcp_init["id"] == 1, mcp_init
assert mcp_init["result"]["serverInfo"]["name"] == "orders", mcp_init
assert "tools" in mcp_init["result"]["capabilities"], mcp_init
exchange("notification", {"method": "notifications/initialized"})
tools = exchange("list", {"id": 2, "method": "tools/list"})
assert tools["id"] == 2, tools
assert tools["result"]["tools"] == [{
    "name": "lookup",
    "description": "Look up a fixture order",
    "inputSchema": {
        "type": "object",
        "properties": {"number": {"type": "integer"}},
        "required": ["number"],
    },
}], tools

send({
    "type": "control_response",
    "response": {
        "subtype": "success",
        "request_id": init["request_id"],
        "response": {"capabilities": {"can_handle_mcp_message": True}},
    },
})
prompt = read()
assert prompt["type"] == "user", prompt
number = "bad" if prompt["message"]["content"] == "bad-input" else 42
result = exchange("call", {
    "id": 3,
    "method": "tools/call",
    "params": {
        "name": "lookup",
        "arguments": {"number": number},
    },
})
assert result["id"] == 3, result
send({
    "type": "result", "subtype": "success", "is_error": False,
    "session_id": "fixture",
    "result": json.dumps(result["result"]),
})
"""


@pytest.fixture
def fake_mcp_cli(tmp_path: Path) -> Path:
    script = tmp_path / "qwen-fixture.py"
    script.write_text(textwrap.dedent(FAKE_CLI).lstrip(), encoding="utf-8")
    script.chmod(0o700)
    return script


@pytest.mark.parametrize("case", ["success", "handler-error", "bad-input"])
async def test_python_sdk_calls_embedded_tool_over_cli_control_pipe(
    fake_mcp_cli: Path, case: str
) -> None:

    from qwen_code_sdk import create_sdk_mcp_server, tool

    calls = []

    @tool(
        "lookup",
        "Look up a fixture order",
        {
            "type": "object",
            "properties": {"number": {"type": "integer"}},
            "required": ["number"],
        },
    )
    async def lookup(args: dict[str, Any]) -> dict[str, Any]:
        calls.append(args["number"])
        if case == "handler-error":
            raise RuntimeError("private fixture failure")
        return {"content": [{"type": "text", "text": "order 42: shipped"}]}

    server = create_sdk_mcp_server("orders", "1.0", [lookup])
    async with sdk.query(
        case,
        {
            "path_to_qwen_executable": str(fake_mcp_cli),
            "mcp_servers": {"orders": server, "external": {"command": "fixture"}},
        },
    ) as result:
        messages = [message async for message in result]
    final = next(message for message in messages if sdk.is_sdk_result_message(message))
    payload = json.loads(final["result"])
    assert calls == ([] if case == "bad-input" else [42])
    if case != "success":
        assert payload["isError"] is True
        assert "private fixture failure" not in payload["content"][0]["text"]
    else:
        assert payload.get("isError", False) is False
        assert payload["content"] == [{"type": "text", "text": "order 42: shipped"}]


async def test_old_cli_fails_clearly_when_embedded_mcp_requested(
    fake_qwen_path: str,
) -> None:
    server = sdk.create_sdk_mcp_server("orders")
    async with sdk.query(
        "unused",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "mcp_servers": {"orders": server},
        },
    ) as result:
        with pytest.raises(RuntimeError, match="does not support embedded SDK MCP"):
            _ = [message async for message in result]


async def test_bridge_cancels_only_the_active_tool_handler() -> None:
    from qwen_code_sdk._mcp_transport import SdkMcpBridge

    started = asyncio.Event()
    cancelled = asyncio.Event()

    @sdk.tool("wait", "Fixture callback", {"type": "object"})
    async def wait_for_cancel(args: dict[str, Any]) -> dict[str, Any]:
        if args.get("block"):
            started.set()
            try:
                await asyncio.Future()
            finally:
                cancelled.set()
        return {"content": [{"type": "text", "text": "next call succeeded"}]}

    bridge = SdkMcpBridge(sdk.create_sdk_mcp_server("fixture", tools=[wait_for_cancel]))
    try:
        await asyncio.wait_for(
            bridge.exchange(
                {
                    "jsonrpc": "2.0",
                    "id": 0,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {},
                        "clientInfo": {"name": "test", "version": "1.0"},
                    },
                }
            ),
            3,
        )
        await bridge.exchange({"jsonrpc": "2.0", "method": "notifications/initialized"})

        def invoke(request_id: int, block: bool) -> dict[str, Any]:
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "method": "tools/call",
                "params": {"name": "wait", "arguments": {"block": block}},
            }

        call = asyncio.create_task(bridge.exchange(invoke(1, True)))
        await asyncio.wait_for(started.wait(), 3)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call
        await asyncio.wait_for(cancelled.wait(), 3)

        response = await asyncio.wait_for(bridge.exchange(invoke(2, False)), 3)
        assert response["id"] == 2
        assert response["result"]["content"][0]["text"] == "next call succeeded"
    finally:
        await bridge.close()
