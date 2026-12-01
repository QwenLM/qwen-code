from __future__ import annotations

import asyncio
from typing import Any, cast
from unittest.mock import AsyncMock, Mock

import pytest
from mcp import types
from mcp.server.session import ServerSession
from qwen_code_sdk import Query, QueryOptions, create_sdk_mcp_server, tool
from qwen_code_sdk._mcp_transport import SdkMcpBridge
from qwen_code_sdk.protocol import CLIControlRequest
from qwen_code_sdk.transport import ProcessTransport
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


INITIALIZE_PARAMS = {
    "protocolVersion": "2025-06-18",
    "capabilities": {},
    "clientInfo": {"name": "test", "version": "1.0"},
}


async def initialize_mcp(transport: FakeTransport) -> dict[str, Any]:
    send_mcp(transport, "handshake", "initialize", id=0, params=INITIALIZE_PARAMS)
    reply = await mcp_response(transport, "handshake")
    assert reply["id"] == 0
    send_mcp(transport, "ready", "notifications/initialized")
    assert await mcp_response(transport, "ready") == {
        "jsonrpc": "2.0",
        "id": 0,
        "result": {},
    }
    return reply["result"]["serverInfo"]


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
    handler_started = asyncio.Event()
    handler_stopped = asyncio.Event()

    @tool("work", "Fixture work", {"type": "object"})
    async def work(args: dict[str, Any]) -> dict[str, Any]:
        handler_started.set()
        try:
            await asyncio.Future()
        finally:
            handler_stopped.set()
        return {"content": []}

    transport = FakeTransport()
    result = Query(
        transport,  # type: ignore[arg-type]
        QueryOptions(mcp_servers={"jobs": create_sdk_mcp_server("jobs", tools=[work])}),
        "fixture",
        VALID_UUID,
    )
    bridge = None
    try:
        await result._ensure_started()
        request = await _wait_for_request(transport, "initialize")
        bridge = result._mcp_bridges["jobs"]
        respond_to_initialize(transport, request, capability)
        if action == "error":
            with pytest.raises(RuntimeError, match="does not support embedded SDK MCP"):
                await asyncio.wait_for(anext(result), 3)
        elif action == "eof":
            await result._wait_initialized()
            await initialize_mcp(transport)
            send_mcp(transport, "pending", "tools/call", id=9, params={"name": "work"})
            await asyncio.wait_for(handler_started.wait(), 3)
            transport.push(_EOF)  # type: ignore[arg-type]
            with pytest.raises(StopAsyncIteration):
                await asyncio.wait_for(anext(result), 3)
            assert handler_stopped.is_set()
            assert not any(
                frame.get("response", {}).get("request_id") == "pending"
                for frame in transport.writes
            )
        else:
            await result._wait_initialized()
            await asyncio.wait_for(result.close(), 3)
        assert bridge._task.done()
        assert not result._mcp_bridges
    finally:
        await result.close()
        if bridge is not None and not bridge._task.done():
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
        assert await initialize_mcp(transport) == {"name": "jobs", "version": "7.3"}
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


async def test_close_during_spawn_disposes_late_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spawning = asyncio.Event()
    release_spawn = asyncio.Event()
    process = Mock(returncode=None, stdin=None, stdout=None)
    process.wait = AsyncMock(return_value=0)

    async def spawn(*args: Any, **kwargs: Any) -> Any:
        spawning.set()
        await release_spawn.wait()
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    options = QueryOptions(mcp_servers={"jobs": create_sdk_mcp_server("jobs")})
    result = Query(ProcessTransport(options), options, "fixture", VALID_UUID)
    startup = asyncio.create_task(result._ensure_started())
    try:
        await asyncio.wait_for(spawning.wait(), 3)
        await asyncio.wait_for(result.close(), 3)
        release_spawn.set()
        with pytest.raises(RuntimeError, match="is closed"):
            await asyncio.wait_for(startup, 3)
        process.terminate.assert_called_once()
        assert not result._mcp_bridges
        assert result._initialize_task is None
        assert result._router_task is None
    finally:
        release_spawn.set()
        await asyncio.gather(startup, return_exceptions=True)
        await result.close()
        await result._close_mcp_bridges()


async def test_query_preserves_initialization_failure_when_transport_close_raises() -> (
    None
):
    class BrokenCloseTransport(FakeTransport):
        async def close(self) -> None:
            await super().close()
            raise ValueError("fixture transport teardown failure")

    transport = BrokenCloseTransport()
    result = Query(
        transport,  # type: ignore[arg-type]
        QueryOptions(mcp_servers={"jobs": create_sdk_mcp_server("jobs")}),
        "fixture",
        VALID_UUID,
    )
    try:
        await result._ensure_started()
        request = await _wait_for_request(transport, "initialize")
        bridge = result._mcp_bridges["jobs"]
        respond_to_initialize(transport, request, {})
        with pytest.raises(RuntimeError, match="does not support embedded SDK MCP"):
            await asyncio.wait_for(anext(result), 3)
        with pytest.raises(StopAsyncIteration):
            await asyncio.wait_for(anext(result), 3)
        assert bridge._task.done()
        assert transport.close_calls == 1
    finally:
        await result.close()
        await asyncio.gather(
            *(
                task
                for task in (result._initialize_task, result._input_task)
                if task is not None
            ),
            return_exceptions=True,
        )


@pytest.mark.parametrize("raises", [False, True])
async def test_completed_exchange_is_not_answered_after_cancel(raises: bool) -> None:
    transport = FakeTransport()
    cancel_event = asyncio.Event()

    class CompletedBridge:
        async def exchange(self, request: dict[str, Any]) -> dict[str, Any]:
            cancel_event.set()
            if raises:
                raise RuntimeError("fixture error")
            return {}

    result = Query(
        transport,  # type: ignore[arg-type]
        QueryOptions(),
        "fixture",
        VALID_UUID,
    )
    result._mcp_bridges["jobs"] = cast(SdkMcpBridge, CompletedBridge())
    request: CLIControlRequest = {
        "type": "control_request",
        "request_id": "cancelled",
        "request": {"subtype": "mcp_message", "server_name": "jobs", "message": {}},
    }
    try:
        await result._handle_control_request(request, cancel_event)
        assert not transport.writes
    finally:
        result._mcp_bridges.clear()
        await result.close()


@pytest.mark.parametrize("termination", ["deadline", "caller-cancel"])
async def test_bridge_does_not_cancel_initialize(
    termination: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = asyncio.Event()
    release = asyncio.Event()
    initialized = asyncio.Event()
    forwarded_cancellations = []
    receive_request = ServerSession._received_request

    async def delay_initialize(self: ServerSession, responder: Any) -> None:
        if not isinstance(responder.request.root, types.InitializeRequest):
            await receive_request(self, responder)
            return
        started.set()
        await release.wait()
        await receive_request(self, responder)
        initialized.set()

    monkeypatch.setattr(ServerSession, "_received_request", delay_initialize)
    bridge = SdkMcpBridge(
        create_sdk_mcp_server("jobs"),
        request_timeout=0.2 if termination == "deadline" else 3,
    )
    cancel_request = bridge._cancel_request

    async def record_cancellation(request_id: types.RequestId) -> None:
        forwarded_cancellations.append(request_id)
        await cancel_request(request_id)

    monkeypatch.setattr(bridge, "_cancel_request", record_cancellation)
    initialize = asyncio.create_task(
        bridge.exchange(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": INITIALIZE_PARAMS,
            }
        )
    )
    try:
        await asyncio.wait_for(started.wait(), 3)
        if termination == "deadline":
            reply = await asyncio.wait_for(initialize, 3)
            assert reply == {
                "jsonrpc": "2.0",
                "id": 1,
                "error": {"code": -32000, "message": "SDK MCP request timed out"},
            }
        else:
            initialize.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(initialize, 3)
        assert not forwarded_cancellations
        release.set()
        await asyncio.wait_for(initialized.wait(), 3)
        await bridge.exchange({"jsonrpc": "2.0", "method": "notifications/initialized"})
        reply = await bridge.exchange(
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
        )
        assert reply["result"]["tools"] == []
    finally:
        release.set()
        initialize.cancel()
        await asyncio.gather(initialize, return_exceptions=True)
        await bridge.close()


async def test_bridge_rejects_duplicate_in_flight_request_id() -> None:
    started = asyncio.Event()
    release = asyncio.Event()
    calls = []

    @tool("work", "Fixture work", {"type": "object"})
    async def work(args: dict[str, Any]) -> dict[str, Any]:
        calls.append(args["label"])
        started.set()
        await release.wait()
        return {"content": [{"type": "text", "text": args["label"]}]}

    def call(label: str) -> dict[str, Any]:
        return {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "work", "arguments": {"label": label}},
        }

    bridge = SdkMcpBridge(
        create_sdk_mcp_server("jobs", tools=[work]), request_timeout=3
    )
    original = None
    try:
        await bridge.exchange(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": INITIALIZE_PARAMS,
            }
        )
        await bridge.exchange({"jsonrpc": "2.0", "method": "notifications/initialized"})
        original = asyncio.create_task(bridge.exchange(call("original")))
        await asyncio.wait_for(started.wait(), 3)

        with pytest.raises(RuntimeError, match="Duplicate SDK MCP request ID"):
            await bridge.exchange(call("duplicate"))

        release.set()
        response = await original
        assert response["id"] == 2
        assert response["result"]["content"] == [{"type": "text", "text": "original"}]
        reused = await bridge.exchange(call("reused"))
        assert reused["id"] == 2
        assert reused["result"]["content"] == [{"type": "text", "text": "reused"}]
        assert calls == ["original", "reused"]
    finally:
        release.set()
        if original is not None:
            original.cancel()
            await asyncio.gather(original, return_exceptions=True)
        await bridge.close()
