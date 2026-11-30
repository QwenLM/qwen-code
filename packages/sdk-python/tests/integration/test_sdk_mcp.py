"""Exercise embedded MCP over the same subprocess control frames as the CLI."""

from __future__ import annotations

import json
import os
import subprocess
import sys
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


def send_mcp(request, message, server):
    send({
        "type": "control_request",
        "request_id": request,
        "request": {
            "subtype": "mcp_message",
            "server_name": server,
            "message": {"jsonrpc": "2.0", **message},
        },
    })
    reply = read()
    assert reply["type"] == "control_response", reply
    response = reply["response"]
    assert response["request_id"] == request, reply
    return response


def exchange(request, message, server="orders"):
    response = send_mcp(request, message, server)
    assert response["subtype"] == "success", response
    payload = response["response"]["mcp_response"]
    assert payload and isinstance(payload, dict), response
    return payload


def initialize_mcp(name, version):
    mcp_init = exchange(
        f"{name}-initialize", {
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "fixture", "version": "1.0"},
            },
        }, name
    )
    assert mcp_init["id"] == 1, mcp_init
    assert mcp_init["result"]["serverInfo"] == {"name": name, "version": version}
    assert "tools" in mcp_init["result"]["capabilities"], mcp_init
    initialized = {"method": "notifications/initialized"}
    ack = exchange(f"{name}-notification", initialized, name)
    assert ack == {"jsonrpc": "2.0", "id": 0, "result": {}}, ack


init = read()
assert init["request"]["subtype"] == "initialize", init
assert init["request"]["sdkMcpServers"] == {
    "orders": {"type": "sdk", "name": "orders"},
    "billing": {"type": "sdk", "name": "billing"},
}, init
assert init["request"]["mcpServers"] == {"external": {"command": "fixture"}}, init

initialize_mcp("orders", "1.0")
initialize_mcp("billing", "2.0")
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
unknown = send_mcp("unknown", {"id": 2, "method": "tools/list"}, "unknown")
assert unknown["subtype"] == "error", unknown
assert "not registered in this query" in unknown["error"], unknown
bill = exchange("billing-call", {
    "id": 3,
    "method": "tools/call",
    "params": {"name": "total", "arguments": {}},
}, "billing")
assert bill["result"]["content"] == [{"type": "text", "text": "total: 42"}], bill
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
if prompt["message"]["content"] == "bad-structured-result":
    assert result["result"]["isError"] is True, result
    recovery = exchange("recover", {
        "id": 4,
        "method": "tools/call",
        "params": {"name": "lookup", "arguments": {"number": 43}},
    })
    assert recovery["result"]["content"] == [
        {"type": "text", "text": "order 43: shipped"},
    ], recovery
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


@pytest.mark.parametrize(
    "case",
    [
        "success",
        "handler-exception",
        "handler-result",
        "bad-input",
        "bad-structured-result",
    ],
)
async def test_python_sdk_calls_embedded_tool_over_cli_control_pipe(
    fake_mcp_cli: Path, case: str
) -> None:
    calls = []
    bills = []

    @sdk.tool(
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
        if case == "handler-exception":
            raise RuntimeError("private fixture failure")
        if case == "handler-result":
            return {
                "content": [{"type": "text", "text": "order service unavailable"}],
                "isError": True,
                "structuredContent": {"reason": "offline"},
            }
        if case == "bad-structured-result" and args["number"] == 42:
            return {"content": [], "structuredContent": {"row": object()}}
        return {
            "content": [{"type": "text", "text": f"order {args['number']}: shipped"}]
        }

    @sdk.tool("total", "Fixture bill", {"type": "object"})
    async def total(args: dict[str, Any]) -> dict[str, Any]:
        bills.append(args)
        return {"content": [{"type": "text", "text": "total: 42"}]}

    orders = sdk.create_sdk_mcp_server("orders", "1.0", [lookup])
    billing = sdk.create_sdk_mcp_server("billing", "2.0", [total])
    async with sdk.query(
        case,
        {
            "path_to_qwen_executable": str(fake_mcp_cli),
            "debug": True,
            "mcp_servers": {
                "orders": orders,
                "billing": billing,
                "external": {"command": "fixture"},
            },
        },
    ) as result:
        messages = [message async for message in result]
    final = next(message for message in messages if sdk.is_sdk_result_message(message))
    payload = json.loads(final["result"])
    assert bills == [{}]
    if case == "bad-structured-result":
        assert calls == [42, 43]
        assert payload["isError"] is True
        assert payload["content"] == [
            {"type": "text", "text": "SDK MCP tool handler failed"}
        ]
        return
    assert calls == ([] if case == "bad-input" else [42])
    if case == "handler-result":
        assert payload["isError"] is True
        assert payload["content"] == [
            {"type": "text", "text": "order service unavailable"}
        ]
        assert payload["structuredContent"] == {"reason": "offline"}
    elif case != "success":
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


@pytest.mark.parametrize("missing_module", ["mcp", "anyio"])
def test_base_sdk_still_works_without_mcp_extras(
    fake_qwen_path: str, missing_module: str
) -> None:
    probe = """
import asyncio
import sys
from importlib.abc import MetaPathFinder


class BlockExtra(MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == sys.argv[2]:
            raise ModuleNotFoundError(f"missing {fullname}", name=fullname)
        return None


sys.meta_path.insert(0, BlockExtra())
from qwen_code_sdk import create_sdk_mcp_server, is_sdk_result_message, query


async def main():
    options = {"path_to_qwen_executable": sys.argv[1]}
    async with query(
        "plain setup",
        {**options, "mcp_servers": {"external": {"command": "fixture"}}},
    ) as plain_query:
        messages = [item async for item in plain_query]
        assert any(is_sdk_result_message(item) for item in messages)

    try:
        async with query(
            "embedded setup",
            {**options, "mcp_servers": {"orders": create_sdk_mcp_server("orders")}},
        ) as embedded_query:
            async for _ in embedded_query:
                pass
    except RuntimeError as exc:
        assert "installing qwen-code-sdk[mcp]" in str(exc), exc
    else:
        raise AssertionError("expected an optional dependency diagnostic")


asyncio.run(main())
"""
    completed = subprocess.run(
        [sys.executable, "-c", probe, fake_qwen_path, missing_module],
        env={
            **os.environ,
            "PYTHONPATH": str(Path(__file__).resolve().parents[2] / "src"),
        },
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )
    assert completed.returncode == 0, completed.stderr
