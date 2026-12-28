from __future__ import annotations

import asyncio
import traceback
from typing import Any

import pytest
from qwen_code_sdk.errors import ProcessExitError
from qwen_code_sdk.query import Query, _clone_error
from qwen_code_sdk.transport import _SHUTDOWN_GRACE_SECONDS
from qwen_code_sdk.types import QueryOptions, TimeoutOptions
from test_query_core import (
    VALID_UUID,
    FakeTransport,
    _start_query,
    _wait_for,
    _wait_for_request,
)


@pytest.mark.asyncio
async def test_close_error_preserves_captured_traceback_and_context() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    transport.exit_error = ProcessExitError(
        "CLI process exited with code 9", exit_code=9
    )
    transport._queue.put_nowait(
        {
            "type": "assistant",
            "session_id": VALID_UUID,
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": "before crash"}],
            },
        }
    )
    await transport.close()

    received = await asyncio.wait_for(anext(query), timeout=1.0)
    assert received["type"] == "assistant"

    retained: ProcessExitError | None = None
    try:
        await asyncio.wait_for(anext(query), timeout=1.0)
    except ProcessExitError as exc:
        retained = exc

    assert retained is not None
    assert retained.exit_code == 9
    original_tb = traceback.format_tb(retained.__traceback__)
    original_context = retained.__context__

    with pytest.raises(ProcessExitError) as direct_call:
        await query.supported_commands()

    assert direct_call.value is not retained
    assert direct_call.value.exit_code == 9
    assert traceback.format_tb(retained.__traceback__) == original_tb
    assert retained.__context__ is original_context

    unrelated_error: ProcessExitError | None = None
    try:
        try:
            raise ValueError("unrelated outer failure")
        except ValueError:
            await query.mcp_server_status()
    except ProcessExitError as exc:
        unrelated_error = exc

    assert unrelated_error is not None
    assert unrelated_error is not retained
    assert unrelated_error is not direct_call.value
    assert unrelated_error.exit_code == 9
    assert isinstance(unrelated_error.__context__, ValueError)
    assert retained.__context__ is original_context
    assert traceback.format_tb(retained.__traceback__) == original_tb
    await asyncio.wait_for(query.close(), timeout=1.0)


@pytest.mark.asyncio
async def test_in_flight_control_request_and_anext_receive_distinct_cloned_errors() -> (
    None
):
    transport = FakeTransport()
    query = await _start_query(transport)

    pending_task = asyncio.create_task(query.supported_commands())
    await _wait_for_request(transport, "supported_commands")

    transport.exit_error = ProcessExitError(
        "CLI process exited with code 9", exit_code=9
    )
    await transport.close()

    pending_exc: ProcessExitError | None = None
    try:
        await asyncio.wait_for(pending_task, timeout=1.0)
    except ProcessExitError as exc:
        pending_exc = exc

    anext_exc: ProcessExitError | None = None
    try:
        await asyncio.wait_for(anext(query), timeout=1.0)
    except ProcessExitError as exc:
        anext_exc = exc

    assert pending_exc is not None
    assert anext_exc is not None
    assert pending_exc is not anext_exc
    assert pending_exc.exit_code == 9
    assert anext_exc.exit_code == 9
    pending_tb = "".join(traceback.format_tb(pending_exc.__traceback__))
    anext_tb = "".join(traceback.format_tb(anext_exc.__traceback__))
    assert "supported_commands" in pending_tb
    assert "supported_commands" not in anext_tb
    assert "anext(query)" in anext_tb
    assert "anext(query)" not in pending_tb

    class CustomAttrError(Exception):
        def __init__(self, message: str) -> None:
            super().__init__(message)
            self.detail = "preserved"

    custom = CustomAttrError("custom failure")
    cloned = _clone_error(custom)
    assert type(cloned) is CustomAttrError
    assert cloned is not custom
    assert getattr(cloned, "detail", None) == "preserved"

    await asyncio.wait_for(query.close(), timeout=1.0)


@pytest.mark.asyncio
async def test_normal_finish_cancels_pending_permission_callback_before_eof() -> None:
    transport = FakeTransport()
    callback_started = asyncio.Event()
    callback_cleaned_up = asyncio.Event()

    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        callback_started.set()
        try:
            await asyncio.sleep(60)
            return {"behavior": "deny"}
        finally:
            callback_cleaned_up.set()

    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            can_use_tool=can_use_tool,
            timeout=TimeoutOptions(
                can_use_tool=5.0,
                control_request=0.5,
                stream_close=0.5,
            ),
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()
    init_request = await _wait_for_request(transport, "initialize")
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": init_request["request_id"],
                "response": {},
            },
        }
    )
    await _wait_for(lambda: any(m.get("type") == "user" for m in transport.writes))

    transport.push(
        {
            "type": "control_request",
            "request_id": "perm-pending",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "write_file",
                "tool_use_id": "tool-1",
                "input": {"path": "a.txt"},
                "permission_suggestions": [],
                "blocked_path": None,
            },
        }
    )
    await asyncio.wait_for(callback_started.wait(), timeout=1.0)

    await transport.close()

    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(anext(query), timeout=1.0)

    assert callback_cleaned_up.is_set() is True
    assert query.is_closed() is False
    await asyncio.wait_for(query.close(), timeout=1.0)
    assert query.is_closed() is True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "trigger", ["callback_initiates", "external_close", "eof", "error_eof"]
)
async def test_reentrant_close_from_permission_callback_does_not_deadlock(
    trigger: str,
) -> None:
    transport = FakeTransport()
    callback_started = asyncio.Event()
    close_finished = asyncio.Event()
    query_ref: list[Query] = []

    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        callback_started.set()
        q = query_ref[0]
        if trigger == "callback_initiates":
            await q.close()
            close_finished.set()
            return {"behavior": "deny"}
        try:
            await asyncio.sleep(60)
            return {"behavior": "deny"}
        finally:
            await q.close()
            close_finished.set()

    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            can_use_tool=can_use_tool,
            timeout=TimeoutOptions(
                can_use_tool=5.0,
                control_request=0.5,
                stream_close=0.5,
            ),
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    query_ref.append(query)

    await query._ensure_started()
    init_request = await _wait_for_request(transport, "initialize")
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": init_request["request_id"],
                "response": {},
            },
        }
    )
    await _wait_for(lambda: any(m.get("type") == "user" for m in transport.writes))

    transport.push(
        {
            "type": "control_request",
            "request_id": "perm-reentrant",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "write_file",
                "tool_use_id": "tool-1",
                "input": {"path": "a.txt"},
                "permission_suggestions": [],
                "blocked_path": None,
            },
        }
    )
    await asyncio.wait_for(callback_started.wait(), timeout=1.0)

    if trigger == "external_close":
        await asyncio.wait_for(query.close(), timeout=2.0)
    elif trigger == "eof":
        await transport.close()
        with pytest.raises(StopAsyncIteration):
            await asyncio.wait_for(anext(query), timeout=2.0)
    elif trigger == "error_eof":
        transport.exit_error = ProcessExitError(
            "CLI process exited with code 9", exit_code=9
        )
        await transport.close()
        with pytest.raises(ProcessExitError) as exc_info:
            await asyncio.wait_for(anext(query), timeout=2.0)
        assert exc_info.value.exit_code == 9

    await asyncio.wait_for(close_finished.wait(), timeout=2.0)
    await asyncio.wait_for(query.close(), timeout=2.0)
    assert query.is_closed() is True


@pytest.mark.asyncio
async def test_spawned_close_task_from_permission_callback_cancels_callback() -> None:
    transport = FakeTransport()
    callback_started = asyncio.Event()
    callback_cleaned_up = asyncio.Event()
    spawned_close_tasks: list[asyncio.Task[None]] = []
    query_ref: list[Query] = []

    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        callback_started.set()
        spawned_close_tasks.append(asyncio.create_task(query_ref[0].close()))
        try:
            await asyncio.sleep(60)
            return {"behavior": "deny"}
        finally:
            callback_cleaned_up.set()

    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            can_use_tool=can_use_tool,
            timeout=TimeoutOptions(
                can_use_tool=5.0,
                control_request=0.5,
                stream_close=0.5,
            ),
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    query_ref.append(query)

    await query._ensure_started()
    init_request = await _wait_for_request(transport, "initialize")
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": init_request["request_id"],
                "response": {},
            },
        }
    )
    await _wait_for(lambda: any(m.get("type") == "user" for m in transport.writes))

    transport.push(
        {
            "type": "control_request",
            "request_id": "perm-spawned",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "write_file",
                "tool_use_id": "tool-1",
                "input": {"path": "a.txt"},
                "permission_suggestions": [],
                "blocked_path": None,
            },
        }
    )
    await asyncio.wait_for(callback_started.wait(), timeout=1.0)
    await asyncio.wait_for(spawned_close_tasks[0], timeout=2.0)

    assert callback_cleaned_up.is_set() is True
    assert query._incoming_control_requests == {}
    assert query.is_closed() is True


@pytest.mark.asyncio
async def test_close_bounds_wait_on_stalled_router(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_wait_for = asyncio.wait_for
    observed_timeouts: list[float | None] = []

    async def short_wait(awaitable: Any, timeout: float | None) -> Any:
        observed_timeouts.append(timeout)
        scaled = min(timeout, 0.02) if timeout is not None else None
        return await real_wait_for(awaitable, timeout=scaled)

    class StalledRouterTransport(FakeTransport):
        async def close(self) -> None:
            self.closed = True
            self.close_calls += 1
            self.input_closed = True

    transport = StalledRouterTransport()
    query = await _start_query(transport)
    monkeypatch.setattr(asyncio, "wait_for", short_wait)

    await real_wait_for(query.close(), timeout=2.0)

    assert observed_timeouts == [_SHUTDOWN_GRACE_SECONDS]
    assert query.is_closed() is True
    assert query._router_task is not None and query._router_task.cancelled()

    # Subsequent close() and async with exit must return normally after cancellation.
    await real_wait_for(query.close(), timeout=1.0)
    async with query:
        pass


@pytest.mark.asyncio
async def test_close_lets_router_drain_final_message_without_cancelling(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_wait_for = asyncio.wait_for
    observed_timeouts: list[float | None] = []

    async def tracking_wait(awaitable: Any, timeout: float | None) -> Any:
        observed_timeouts.append(timeout)
        return await real_wait_for(awaitable, timeout=timeout)

    class FinalMessageOnCloseTransport(FakeTransport):
        async def close(self) -> None:
            if not self.closed:
                self._queue.put_nowait(
                    {
                        "type": "assistant",
                        "session_id": VALID_UUID,
                        "message": {
                            "role": "assistant",
                            "content": [{"type": "text", "text": "final message"}],
                        },
                    }
                )
            await super().close()

    transport = FinalMessageOnCloseTransport()
    query = await _start_query(transport)
    monkeypatch.setattr(asyncio, "wait_for", tracking_wait)

    await real_wait_for(query.close(), timeout=2.0)

    assert observed_timeouts == [_SHUTDOWN_GRACE_SECONDS]
    assert query._router_task is not None
    assert query._router_task.done() and not query._router_task.cancelled()

    final_msg = await real_wait_for(anext(query), timeout=1.0)
    assert final_msg["type"] == "assistant"
    with pytest.raises(StopAsyncIteration):
        await real_wait_for(anext(query), timeout=1.0)


@pytest.mark.asyncio
async def test_cancelled_close_does_not_swallow_caller_cancellation() -> None:
    transport = FakeTransport()
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(timeout=TimeoutOptions(control_request=5.0)),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()
    await _wait_for_request(transport, "initialize")

    close_task = asyncio.create_task(query.close())
    # Cancel immediately after close()'s first step suspends on _initialize_task,
    # before _initialize_task's own cancellation step runs.
    asyncio.get_running_loop().call_soon(close_task.cancel)

    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(close_task, timeout=1.0)
    assert close_task.cancelled() is True

    await asyncio.wait_for(query.close(), timeout=1.0)


@pytest.mark.asyncio
async def test_concurrent_close_during_failed_initialize_delivers_error_to_anext() -> (
    None
):
    close_entered = asyncio.Event()
    release_close = asyncio.Event()

    class GatedCloseTransport(FakeTransport):
        async def close(self) -> None:
            close_entered.set()
            await release_close.wait()
            await super().close()

    transport = GatedCloseTransport()
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(timeout=TimeoutOptions(control_request=1.0)),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()
    init_request = await _wait_for_request(transport, "initialize")

    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "error",
                "request_id": init_request["request_id"],
                "error": "init rejected",
            },
        }
    )
    await asyncio.wait_for(close_entered.wait(), timeout=1.0)

    close_task = asyncio.create_task(query.close())
    await asyncio.sleep(0.02)
    release_close.set()
    await asyncio.wait_for(close_task, timeout=1.0)

    with pytest.raises(RuntimeError, match="init rejected"):
        await asyncio.wait_for(anext(query), timeout=1.0)
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(anext(query), timeout=1.0)


@pytest.mark.asyncio
async def test_control_call_after_unanswered_initialize_eof_raises_closed_error() -> (
    None
):
    transport = FakeTransport()
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(timeout=TimeoutOptions(control_request=5.0)),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()
    await _wait_for_request(transport, "initialize")

    in_flight = asyncio.create_task(query.supported_commands())
    await asyncio.sleep(0)

    await transport.close()

    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(anext(query), timeout=1.0)
    with pytest.raises(RuntimeError, match="Query is closed"):
        await asyncio.wait_for(in_flight, timeout=1.0)
    with pytest.raises(RuntimeError, match="Query is closed"):
        await asyncio.wait_for(query.interrupt(), timeout=1.0)

    await asyncio.wait_for(query.close(), timeout=1.0)


@pytest.mark.asyncio
async def test_anext_raises_closed_error_after_cancelled_close() -> None:
    close_entered = asyncio.Event()
    release_close = asyncio.Event()

    class BlockingCloseTransport(FakeTransport):
        async def close(self) -> None:
            close_entered.set()
            await release_close.wait()
            await super().close()

    transport = BlockingCloseTransport()
    query = await _start_query(transport)

    close_task = asyncio.create_task(query.close())
    await asyncio.wait_for(close_entered.wait(), timeout=1.0)
    close_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(close_task, timeout=1.0)

    with pytest.raises(RuntimeError, match="Query is closed"):
        await asyncio.wait_for(anext(query), timeout=0.5)

    release_close.set()
    await asyncio.wait_for(query.close(), timeout=1.0)


@pytest.mark.asyncio
async def test_concurrent_close_waits_for_gated_mid_spawn_cleanup(
    tmp_path: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from qwen_code_sdk import query as query_factory

    peer = tmp_path / "idle_peer.py"
    peer.write_text("import time\ntime.sleep(60)\n", encoding="utf-8")

    spawn_entered = asyncio.Event()
    release_spawn = asyncio.Event()
    real_create = asyncio.create_subprocess_exec

    async def gated_create(*args: Any, **kwargs: Any) -> Any:
        proc = await real_create(*args, **kwargs)
        spawn_entered.set()
        await release_spawn.wait()
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", gated_create)

    q = query_factory("hello", {"path_to_qwen_executable": str(peer)})
    starter = asyncio.create_task(q.supported_commands())
    try:
        await asyncio.wait_for(spawn_entered.wait(), timeout=5.0)
        close_1 = asyncio.create_task(q.close())
        close_2 = asyncio.create_task(q.close())
        await asyncio.sleep(0.02)

        assert not close_1.done()
        assert not close_2.done()

        release_spawn.set()
        await asyncio.wait_for(asyncio.gather(close_1, close_2), timeout=5.0)

        with pytest.raises(RuntimeError, match="Query is closed"):
            await asyncio.wait_for(starter, timeout=5.0)

        child = q._transport._process
        assert child is not None and child.returncode is not None
        assert q._router_task is None
        assert q._initialize_task is None
        assert q._input_task is None
    finally:
        release_spawn.set()
        if not starter.done():
            starter.cancel()
        await asyncio.gather(starter, return_exceptions=True)
        await q.close()
