from __future__ import annotations

import asyncio
import contextlib
import signal
import sys
import time
import traceback
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import pytest
from qwen_code_sdk import (
    ProcessExitError,
    SDKUserMessage,
    is_sdk_assistant_message,
    is_sdk_partial_assistant_message,
    is_sdk_result_message,
    is_sdk_system_message,
    is_sdk_user_message,
    query,
)

CONTINUED_SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
VALID_UUID = "123e4567-e89b-12d3-a456-426614174000"
RESUME_UUID = "223e4567-e89b-12d3-a456-426614174000"


async def _collect_messages(result: Any) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    async for message in result:
        messages.append(message)
    return messages


async def _wait_for(predicate: Callable[[], bool], timeout: float = 2.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("timed out waiting for expected SDK state")


def _tool_result_error_flag(message: dict[str, Any]) -> bool:
    content = message["message"]["content"]
    assert isinstance(content, list)
    return bool(content[0]["is_error"])


@pytest.mark.asyncio
async def test_single_turn_query(fake_qwen_path: str) -> None:
    result = query(
        "hello world",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )
    messages = await _collect_messages(result)

    assistant = next(
        message for message in messages if is_sdk_assistant_message(message)
    )
    final = next(message for message in messages if is_sdk_result_message(message))

    assert assistant["message"]["content"][0]["text"] == "Echo: hello world"
    assert final["result"] == "done: hello world"
    await result.close()


@pytest.mark.asyncio
async def test_include_partial_messages(fake_qwen_path: str) -> None:
    result = query(
        "stream partial",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "include_partial_messages": True,
        },
    )
    messages = await _collect_messages(result)

    partial = next(
        message for message in messages if is_sdk_partial_assistant_message(message)
    )
    assert partial["event"]["type"] == "content_block_delta"
    await result.close()


@pytest.mark.asyncio
async def test_default_permission_callback_denies_tool_use(fake_qwen_path: str) -> None:
    result = query(
        "use tool now",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )
    messages = await _collect_messages(result)

    tool_result = next(
        message
        for message in messages
        if is_sdk_user_message(message)
        and isinstance(message["message"]["content"], list)
    )
    assert _tool_result_error_flag(tool_result) is True
    await result.close()


@pytest.mark.asyncio
async def test_permission_callback_can_allow_tool_use(fake_qwen_path: str) -> None:
    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        assert tool_name == "write_file"
        assert tool_input["path"] == "demo.txt"
        assert context["suggestions"][0]["type"] == "allow"
        return {"behavior": "allow", "updatedInput": tool_input}

    result = query(
        "create file with use tool",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "can_use_tool": can_use_tool,
        },
    )
    messages = await _collect_messages(result)

    tool_result = next(
        message
        for message in messages
        if is_sdk_user_message(message)
        and isinstance(message["message"]["content"], list)
    )
    assert _tool_result_error_flag(tool_result) is False
    await result.close()


@pytest.mark.asyncio
async def test_unknown_control_requests_are_rejected(fake_qwen_path: str) -> None:
    result = query(
        "request unknown control",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )
    messages = await _collect_messages(result)

    final = next(message for message in messages if is_sdk_result_message(message))
    assert final["result"] == "unknown-control: request unknown control"
    await result.close()


@pytest.mark.asyncio
async def test_dynamic_controls_and_status(fake_qwen_path: str) -> None:
    release_input = asyncio.Event()

    async def prompts() -> AsyncIterator[SDKUserMessage]:
        yield {
            "type": "user",
            "session_id": VALID_UUID,
            "message": {
                "role": "user",
                "content": "first turn",
            },
            "parent_tool_use_id": None,
        }
        await release_input.wait()

    result = query(
        prompts(),
        {
            "path_to_qwen_executable": fake_qwen_path,
            "session_id": VALID_UUID,
        },
    )

    messages: list[dict[str, Any]] = []

    async def consume() -> list[dict[str, Any]]:
        async for message in result:
            messages.append(message)
        return messages

    collector = asyncio.create_task(consume())
    await _wait_for(lambda: any(is_sdk_result_message(message) for message in messages))

    assert await result.supported_commands() == {
        "commands": [
            "initialize",
            "interrupt",
            "set_model",
            "set_permission_mode",
        ]
    }
    assert await result.mcp_server_status() == {"servers": []}

    await result.set_model("new-model")
    await result.set_permission_mode("plan")
    release_input.set()
    await collector

    system_messages = [
        message for message in messages if is_sdk_system_message(message)
    ]
    assert any(message["model"] == "new-model" for message in system_messages)
    assert any(message["permission_mode"] == "plan" for message in system_messages)
    await result.close()


@pytest.mark.asyncio
async def test_session_id_resume_and_continue(fake_qwen_path: str) -> None:
    explicit = query(
        "hello explicit",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "session_id": VALID_UUID,
        },
    )
    explicit_messages = await _collect_messages(explicit)
    assert explicit.get_session_id() == VALID_UUID
    assert all(message["session_id"] == VALID_UUID for message in explicit_messages)
    await explicit.close()

    resumed = query(
        "hello resume",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "resume": RESUME_UUID,
        },
    )
    resumed_messages = await _collect_messages(resumed)
    assert resumed.get_session_id() == RESUME_UUID
    assert all(message["session_id"] == RESUME_UUID for message in resumed_messages)
    await resumed.close()

    continued = query(
        "hello continue",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "continue_session": True,
        },
    )
    continued_messages = await _collect_messages(continued)
    assert continued.get_session_id() == CONTINUED_SESSION_ID
    assert any(
        message["session_id"] == CONTINUED_SESSION_ID for message in continued_messages
    )
    await continued.close()


@pytest.mark.asyncio
async def test_non_zero_process_exit_is_propagated(fake_qwen_path: str) -> None:
    result = query(
        "please exit nonzero",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )

    with pytest.raises(ProcessExitError, match="code 9"):
        await _collect_messages(result)

    await result.close()


@pytest.mark.asyncio
async def test_async_context_manager(fake_qwen_path: str) -> None:
    async with query(
        "hello context",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    ) as result:
        messages = await _collect_messages(result)

    assert result.is_closed()
    final = next(m for m in messages if is_sdk_result_message(m))
    assert final["result"] == "done: hello context"


@pytest.mark.asyncio
async def test_close_during_pending_startup_reaps_real_subprocess(
    tmp_path: Path,
) -> None:
    peer = tmp_path / "idle_peer.py"
    peer.write_text("import time\ntime.sleep(60)\n", encoding="utf-8")

    # 1. Close during pending startup.
    result = query("unused", {"path_to_qwen_executable": str(peer)})
    starter = asyncio.create_task(result.supported_commands())
    try:
        await asyncio.sleep(0)
        await asyncio.wait_for(result.close(), timeout=10)
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await asyncio.wait_for(starter, timeout=5)
        assert result.is_closed() is True
        child = result._transport._process
        assert child is None or child.returncode is not None
        await asyncio.wait_for(result.close(), timeout=5)
    finally:
        if not starter.done():
            starter.cancel()
        await asyncio.gather(starter, return_exceptions=True)
        await result.close()

    # 2. Close before start never spawns a child.
    unstarted = query("unused", {"path_to_qwen_executable": str(peer)})
    await unstarted.close()
    assert unstarted._transport._process is None
    with pytest.raises(RuntimeError, match="Query is closed"):
        await unstarted.supported_commands()

    # 3. Startup failure does not wedge close.
    missing = query("unused", {"path_to_qwen_executable": str(tmp_path / "missing")})
    with pytest.raises(FileNotFoundError):
        await missing.supported_commands()
    await missing.close()


@pytest.mark.skipif(sys.platform == "win32", reason="Uses POSIX SIGTERM handler")
@pytest.mark.asyncio
async def test_close_drains_large_stdout_burst_on_sigterm_without_timeout(
    tmp_path: Path,
) -> None:
    peer = tmp_path / "sigterm_burst_peer.py"
    peer.write_text(
        "import json, os, signal, sys, time\n"
        f"sid = {VALID_UUID!r}\n"
        "message = {\n"
        '    "type": "assistant", "session_id": sid, "uuid": sid,\n'
        '    "parent_tool_use_id": None,\n'
        '    "message": {\n'
        '        "id": "m1", "type": "message", "role": "assistant",\n'
        '        "model": "fixture", "content": [{"type": "text", "text": ""}],\n'
        '        "stop_reason": None,\n'
        '        "usage": {"input_tokens": 0, "output_tokens": 0},\n'
        "    },\n"
        "}\n"
        'empty = json.dumps(message, separators=(",", ":")).encode() + b"\\n"\n'
        'message["message"]["content"][0]["text"] = "x" * (65536 - len(empty))\n'
        'frame = json.dumps(message, separators=(",", ":")).encode() + b"\\n"\n'
        "def stop(signum, frame_info):\n"
        '    for _ in range(int(os.environ["QWEN_TEST_FLUSH_COUNT"])):\n'
        "        pending = memoryview(frame)\n"
        "        while pending:\n"
        "            pending = pending[os.write(1, pending):]\n"
        "    os._exit(0)\n"
        "signal.signal(signal.SIGTERM, stop)\n"
        "for raw in sys.stdin:\n"
        "    incoming = json.loads(raw)\n"
        '    if incoming.get("type") == "control_request":\n'
        '        print(json.dumps({"type": "control_response", "response": {\n'
        '            "subtype": "success", "request_id": incoming["request_id"],\n'
        '            "response": {}}}), flush=True)\n'
        '    elif incoming.get("type") == "user":\n'
        '        print(json.dumps({"type": "system", "subtype": "init",\n'
        '                          "uuid": sid, "session_id": sid}), flush=True)\n'
        "while True:\n"
        "    time.sleep(60)\n",
        encoding="utf-8",
    )

    for count in (130, 1):
        instance = query(
            "hello",
            {
                "path_to_qwen_executable": str(peer),
                "env": {"QWEN_TEST_FLUSH_COUNT": str(count)},
            },
        )
        ready = await asyncio.wait_for(anext(instance), timeout=5)
        assert ready["type"] == "system"
        process = instance._transport._process
        assert process is not None and process.stdout is not None

        started = time.monotonic()
        await asyncio.wait_for(instance.close(), timeout=4.0)
        elapsed = time.monotonic() - started

        assert elapsed < 3.0
        assert process.returncode == 0
        assert process.stdout.at_eof() is True
        assert instance._router_task is not None and instance._router_task.done()

    control = query(
        "hello",
        {
            "path_to_qwen_executable": str(peer),
            "env": {"QWEN_TEST_FLUSH_COUNT": "130"},
        },
    )
    ready = await asyncio.wait_for(anext(control), timeout=5)
    assert ready["type"] == "system"
    process = control._transport._process
    assert process is not None
    process.send_signal(signal.SIGTERM)
    received = 0
    async for message in control:
        if is_sdk_assistant_message(message):
            received += 1
    assert received == 130
    assert process.returncode == 0
    await control.close()


@pytest.mark.asyncio
async def test_stdout_read_error_delivers_original_error_and_terminal_marker(
    fake_qwen_path: str,
) -> None:
    send_second = asyncio.Event()

    async def prompts() -> AsyncIterator[SDKUserMessage]:
        yield {
            "type": "user",
            "session_id": VALID_UUID,
            "message": {"role": "user", "content": "turn 1"},
            "parent_tool_use_id": None,
        }
        await send_second.wait()
        yield {
            "type": "user",
            "session_id": VALID_UUID,
            "message": {"role": "user", "content": "turn 2"},
            "parent_tool_use_id": None,
        }

    instance = query(
        prompts(),
        {"path_to_qwen_executable": fake_qwen_path, "session_id": VALID_UUID},
    )

    while True:
        msg = await asyncio.wait_for(anext(instance), timeout=5)
        if is_sdk_result_message(msg):
            break

    process = instance._transport._process
    assert process is not None and process.stdout is not None

    async def broken_readline() -> bytes:
        raise ValueError("injected stdout read failure")

    process.stdout.readline = broken_readline  # type: ignore[method-assign]
    send_second.set()

    with pytest.raises(ValueError, match="injected stdout read failure"):
        while True:
            await asyncio.wait_for(anext(instance), timeout=5)

    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(anext(instance), timeout=5)

    await instance.close()


@pytest.mark.asyncio
async def test_non_zero_exit_preserves_independent_errors_for_later_controls(
    fake_qwen_path: str,
) -> None:
    result = query(
        "please exit nonzero",
        {"path_to_qwen_executable": fake_qwen_path},
    )

    caught: ProcessExitError | None = None
    try:
        await _collect_messages(result)
    except ProcessExitError as exc:
        caught = exc

    assert caught is not None
    assert caught.exit_code == 9
    tb_before = traceback.format_tb(caught.__traceback__)
    ctx_before = caught.__context__

    later: ProcessExitError | None = None
    try:
        try:
            raise KeyError("unrelated")
        except KeyError:
            await result.supported_commands()
    except ProcessExitError as exc:
        later = exc

    assert later is not None
    assert later is not caught
    assert later.exit_code == 9
    assert isinstance(later.__context__, KeyError)
    assert caught.__context__ is ctx_before
    assert traceback.format_tb(caught.__traceback__) == tb_before
    await result.close()
