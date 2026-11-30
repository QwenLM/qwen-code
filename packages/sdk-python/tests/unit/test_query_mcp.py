from __future__ import annotations

import asyncio
from typing import Any

import pytest
from qwen_code_sdk import Query, QueryOptions, create_sdk_mcp_server, tool
from test_query_core import (
    _EOF,
    VALID_UUID,
    FakeTransport,
    _wait_for_control_response,
    _wait_for_request,
)


def respond_to_initialize(
    transport: FakeTransport,
    request: dict[str, Any],
    response: dict[str, Any],
) -> None:
    transport.push(
        {
            "type": "control_response",
            "response": {
                "request_id": request["request_id"],
                "subtype": "success",
                "response": response,
            },
        }
    )


def send_mcp(
    transport: FakeTransport, control_id: str, method: str, **request: Any
) -> None:
    transport.push(
        {
            "type": "control_request",
            "request_id": control_id,
            "request": {
                "subtype": "mcp_message",
                "server_name": "jobs",
                "message": {"jsonrpc": "2.0", "method": method, **request},
            },
        }
    )


async def mcp_response(transport: FakeTransport, control_id: str) -> dict[str, Any]:
    response = await _wait_for_control_response(transport, control_id, timeout=3)
    assert response["response"]["subtype"] == "success", response
    return response["response"]["response"]["mcp_response"]


@pytest.mark.parametrize(
    ("action", "capability"),
    [
        ("close", {"capabilities": {"can_handle_mcp_message": True}}),
        ("eof", {"capabilities": {"can_handle_mcp_message": True}}),
        ("error", {}),
        ("error", {"capabilities": {"can_handle_mcp_message": False}}),
        ("error", {"capabilities": {"can_set_model": True}}),
    ],
)
async def test_query_closes_mcp_bridge_on_every_exit(
    action: str, capability: dict[str, Any]
) -> None:
    transport = FakeTransport()
    result = Query(
        transport,  # type: ignore[arg-type]
        QueryOptions(mcp_servers={"jobs": create_sdk_mcp_server("jobs")}),
        "fixture",
        VALID_UUID,
    )
    await result._ensure_started()
    request = await _wait_for_request(transport, "initialize")
    bridge = result._mcp_bridges["jobs"]
    try:
        respond_to_initialize(transport, request, capability)
        if action == "error":
            with pytest.raises(RuntimeError, match="does not support embedded SDK MCP"):
                await asyncio.wait_for(anext(result), 3)
        elif action == "eof":
            await result._wait_initialized()
            transport.push(_EOF)  # type: ignore[arg-type]
            with pytest.raises(StopAsyncIteration):
                await asyncio.wait_for(anext(result), 3)
        else:
            await result._wait_initialized()
            await asyncio.wait_for(result.close(), 3)
        assert bridge._task.done()
        assert not result._mcp_bridges
    finally:
        await result.close()
        if not bridge._task.done():
            await bridge.close()


@pytest.mark.parametrize("termination", ["cli-cancel", "deadline"])
async def test_mcp_stops_only_the_target_call_and_keeps_the_query_usable(
    termination: str,
) -> None:
    first_started = asyncio.Event()
    first_cancelled = asyncio.Event()
    second_started = asyncio.Event()
    second_cancelled = asyncio.Event()
    second_release = asyncio.Event()

    @tool("work", "Fixture work", {"type": "object"})
    async def work(args: dict[str, Any]) -> dict[str, Any]:
        if args.get("first"):
            first_started.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                first_cancelled.set()
                raise
        else:
            second_started.set()
            try:
                await second_release.wait()
            except asyncio.CancelledError:
                second_cancelled.set()
                raise
        return {"content": [{"type": "text", "text": "untargeted call succeeded"}]}

    sdk_server = create_sdk_mcp_server("jobs", "7.3", [work])
    transport = FakeTransport()
    options = QueryOptions.from_mapping(
        {
            "mcp_servers": {"jobs": sdk_server},
            "timeout": {"mcp_request": 0.1} if termination == "deadline" else {},
        }
    )
    result = Query(transport, options, "fixture", VALID_UUID)  # type: ignore[arg-type]
    try:
        await result._ensure_started()
        request = await _wait_for_request(transport, "initialize")
        respond_to_initialize(
            transport, request, {"capabilities": {"can_handle_mcp_message": True}}
        )
        await result._wait_initialized()
        send_mcp(
            transport,
            "handshake",
            "initialize",
            id=0,
            params={
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "test", "version": "1.0"},
            },
        )
        reply = await mcp_response(transport, "handshake")
        assert reply["id"] == 0
        assert reply["result"]["serverInfo"] == {"name": "jobs", "version": "7.3"}
        send_mcp(transport, "ready", "notifications/initialized")
        assert await mcp_response(transport, "ready") == {
            "jsonrpc": "2.0",
            "id": 0,
            "result": {},
        }
        send_mcp(
            transport,
            "first",
            "tools/call",
            id=1,
            params={"name": "work", "arguments": {"first": True}},
        )
        await asyncio.wait_for(first_started.wait(), 3)
        if termination == "cli-cancel":
            send_mcp(transport, "second", "tools/call", id=2, params={"name": "work"})
            await asyncio.wait_for(second_started.wait(), 3)
            transport.push({"type": "control_cancel_request", "request_id": "first"})
        else:
            assert await mcp_response(transport, "first") == {
                "jsonrpc": "2.0",
                "id": 1,
                "error": {"code": -32000, "message": "SDK MCP request timed out"},
            }

        await asyncio.wait_for(first_cancelled.wait(), 3)
        if termination == "deadline":
            send_mcp(transport, "second", "tools/call", id=2, params={"name": "work"})
        second_release.set()
        response = await mcp_response(transport, "second")
        assert response["id"] == 2
        assert response["result"]["content"][0]["text"] == "untargeted call succeeded"
        assert not second_cancelled.is_set()
        if termination == "cli-cancel":
            assert not any(
                frame.get("response", {}).get("request_id") == "first"
                for frame in transport.writes
            )
    finally:
        await result.close()
