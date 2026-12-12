"""Process transport for qwen CLI stream-json protocol."""

from __future__ import annotations

import asyncio
import codecs
import contextlib
import errno
import json
import ntpath
import os
import subprocess
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from inspect import isasyncgen, isawaitable, iscoroutine
from pathlib import Path
from typing import Any

from .errors import ProcessExitError
from .json_lines import parse_json_line
from .types import QueryOptions

_PROCESS_STREAM_LIMIT = 4 * 1024 * 1024
_STREAM_READ_CHUNK_SIZE = 64 * 1024
_STDERR_MAX_LINE_LENGTH = 64 * 1024
_SHUTDOWN_GRACE_SECONDS = 5.0


async def _cancel_and_join_task(
    task: asyncio.Task[Any] | None,
    *,
    cancel: bool = True,
    timeout: float | None = None,
) -> None:
    if task is None or task is asyncio.current_task():
        return
    if cancel and not task.done():
        task.cancel()
    if not task.done():
        if timeout is None:
            await asyncio.wait([task])
        else:
            try:
                await asyncio.wait_for(asyncio.wait([task]), timeout=timeout)
            except asyncio.TimeoutError:
                if not task.done():
                    task.cancel()
                    await asyncio.wait([task])
    if not task.cancelled():
        exc = task.exception()
        if exc is not None and not isinstance(exc, Exception):
            raise exc


async def _drain_stream(stream: Any) -> None:
    read = getattr(stream, "read", None)
    if read is None:
        return
    try:
        while True:
            chunk = await read(_STREAM_READ_CHUNK_SIZE)
            if not chunk:
                return
    except Exception:
        return


def _resolve_windows_command(command: str, env: dict[str, str]) -> str:
    if ntpath.dirname(command):
        return command

    supported = {".COM", ".EXE", ".BAT", ".CMD"}
    suffix = ntpath.splitext(command)[1].upper()
    extensions = (
        [""]
        if suffix in supported
        else [
            extension
            for extension in env.get("PATHEXT", ".COM;.EXE;.BAT;.CMD").split(";")
            if extension.upper() in supported
        ]
    )
    for directory in env.get("PATH", "").split(";"):
        directory = directory.strip('"')
        if not directory:
            continue
        for extension in extensions:
            candidate = os.path.abspath(os.path.join(directory, command + extension))
            if os.path.isfile(candidate):
                return candidate
    raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), command)


@dataclass(frozen=True)
class SpawnInfo:
    command: str
    args: list[str]


def prepare_spawn_info(path_to_qwen_executable: str | None) -> SpawnInfo:
    if path_to_qwen_executable is None:
        return SpawnInfo(command="qwen", args=[])

    spec = path_to_qwen_executable
    if os.path.sep not in spec and (
        os.path.altsep is None or os.path.altsep not in spec
    ):
        return SpawnInfo(command=spec, args=[])

    path = Path(spec).expanduser().resolve()

    suffix = path.suffix.lower()
    if suffix == ".py":
        return SpawnInfo(command=sys.executable, args=[str(path)])
    if suffix in {".js", ".mjs", ".cjs"}:
        return SpawnInfo(command="node", args=[str(path)])

    return SpawnInfo(command=str(path), args=[])


class ProcessTransport:
    def __init__(self, options: QueryOptions):
        self._options = options
        self._process: asyncio.subprocess.Process | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._stdout_read_task: asyncio.Task[bytes] | None = None
        self._stdout_drain_task: asyncio.Task[None] | None = None
        self._start_lock = asyncio.Lock()
        self._close_lock = asyncio.Lock()
        self._closed = False
        self._close_completed = False
        self._input_closed = False
        self._exit_error: Exception | None = None

    @property
    def exit_error(self) -> Exception | None:
        return self._exit_error

    @property
    def is_closed(self) -> bool:
        return self._closed

    async def start(self) -> None:
        if self._closed:
            raise RuntimeError("Transport is closed")
        if self._process is not None:
            return

        async with self._start_lock:
            if self._closed:
                raise RuntimeError("Transport is closed")
            if self._process is not None:
                return

            spawn_info = prepare_spawn_info(self._options.path_to_qwen_executable)
            env = {**os.environ, **(self._options.env or {})}
            command = spawn_info.command
            if sys.platform == "win32":
                env = {key.upper(): value for key, value in os.environ.items()}
                env.update(
                    {
                        key.upper(): value
                        for key, value in (self._options.env or {}).items()
                    }
                )
                command = _resolve_windows_command(command, env)
            args = [*spawn_info.args, *build_cli_arguments(self._options)]
            stderr_target = (
                asyncio.subprocess.PIPE
                if self._options.debug or self._options.stderr is not None
                else subprocess.DEVNULL
            )

            process = await asyncio.create_subprocess_exec(
                command,
                *args,
                cwd=self._options.cwd,
                env=env,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=stderr_target,
                limit=_PROCESS_STREAM_LIMIT,
            )
            self._process = process

            if self._closed:
                await self._terminate_and_cleanup_process()
                self._close_completed = True
                raise RuntimeError("Transport is closed")

            if self._options.debug or self._options.stderr is not None:
                self._stderr_task = asyncio.create_task(self._forward_stderr())

    def _emit_stderr(self, text: str) -> None:
        try:
            if self._options.stderr is not None:
                result = self._options.stderr(text)
                if isawaitable(result) or isasyncgen(result):
                    if iscoroutine(result):
                        result.close()
                    raise TypeError("stderr must be a sync callable")
            elif self._options.debug:
                print(text, file=sys.stderr)
        except Exception:
            print(text, file=sys.stderr)

    def _emit_capped_stderr_line(self, line: str) -> None:
        if not line:
            self._emit_stderr("")
            return
        while len(line) > _STDERR_MAX_LINE_LENGTH:
            self._emit_stderr(line[:_STDERR_MAX_LINE_LENGTH])
            line = line[_STDERR_MAX_LINE_LENGTH:]
        self._emit_stderr(line)

    async def _forward_stderr(self) -> None:
        if self._process is None or self._process.stderr is None:
            return

        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        pending = ""
        flushed_long_line = False

        def flush_pending() -> None:
            nonlocal pending
            tail = decoder.decode(b"", final=True)
            if tail:
                pending += tail
            if pending:
                self._emit_capped_stderr_line(pending)
                pending = ""

        try:
            while True:
                chunk = await self._process.stderr.read(_STREAM_READ_CHUNK_SIZE)
                if not chunk:
                    flush_pending()
                    return

                text = decoder.decode(chunk, final=False)
                if not text:
                    continue

                parts = (pending + text).split("\n")
                pending = parts.pop()

                if flushed_long_line and parts:
                    if parts[0] == "":
                        parts.pop(0)
                    flushed_long_line = False

                for line in parts:
                    self._emit_capped_stderr_line(line)

                while len(pending) >= _STDERR_MAX_LINE_LENGTH:
                    self._emit_stderr(pending[:_STDERR_MAX_LINE_LENGTH])
                    pending = pending[_STDERR_MAX_LINE_LENGTH:]
                    flushed_long_line = True
        except asyncio.CancelledError:
            flush_pending()
            raise
        except Exception:
            return

    def write(self, data: str) -> None:
        if self._closed:
            raise RuntimeError("Transport is closed")
        if self._process is None or self._process.stdin is None:
            raise RuntimeError("Transport is not started")
        if self._input_closed:
            raise RuntimeError("Transport input is already closed")

        self._process.stdin.write(data.encode("utf-8"))

    async def drain(self) -> None:
        if self._process is None or self._process.stdin is None:
            return
        await self._process.stdin.drain()

    def end_input(self) -> None:
        if self._closed or self._input_closed:
            return
        if self._process is None or self._process.stdin is None:
            return
        self._process.stdin.close()
        self._input_closed = True

    async def read_messages(self) -> AsyncIterator[Any]:
        if self._process is None or self._process.stdout is None:
            raise RuntimeError("Transport is not started")

        while not self._closed:
            read_task = asyncio.create_task(self._process.stdout.readline())
            self._stdout_read_task = read_task
            try:
                line = await read_task
            except asyncio.CancelledError:
                await _cancel_and_join_task(read_task)
                if self._closed:
                    return
                raise
            finally:
                if self._stdout_read_task is read_task:
                    self._stdout_read_task = None

            if not line:
                break
            if self._closed:
                return

            raw = line.decode("utf-8", errors="replace").strip()
            if not raw:
                continue
            try:
                yield parse_json_line(raw)
            except json.JSONDecodeError:
                continue

        if not self._closed:
            await self._finalize_exit()

    async def wait_for_exit(self) -> None:
        if self._process is None:
            return
        await self._finalize_exit()

    async def _join_pipe_task(self, task: asyncio.Task[None]) -> None:
        await _cancel_and_join_task(
            task,
            cancel=False,
            timeout=_SHUTDOWN_GRACE_SECONDS,
        )

    async def _finalize_exit(self) -> None:
        if self._process is None:
            return

        return_code = self._process.returncode
        if return_code is None:
            return_code = await self._process.wait()

        if return_code != 0 and self._exit_error is None:
            self._exit_error = ProcessExitError(
                f"CLI process exited with code {return_code}",
                exit_code=return_code,
            )

        if self._stdout_drain_task is not None:
            stdout_drain_task = self._stdout_drain_task
            self._stdout_drain_task = None
            await self._join_pipe_task(stdout_drain_task)

        if self._stderr_task is not None:
            stderr_task = self._stderr_task
            self._stderr_task = None
            await self._join_pipe_task(stderr_task)

    async def _terminate_and_cleanup_process(self) -> None:
        if self._process is None:
            return

        if self._process.stdin is not None and not self._input_closed:
            self._process.stdin.close()
            self._input_closed = True

        if self._stdout_read_task is not None:
            read_task = self._stdout_read_task
            self._stdout_read_task = None
            await _cancel_and_join_task(read_task)

        stdout = self._process.stdout
        if (
            stdout is not None
            and (self._stdout_drain_task is None or self._stdout_drain_task.done())
            and hasattr(stdout, "read")
            and not (hasattr(stdout, "at_eof") and stdout.at_eof())
        ):
            if self._stdout_drain_task is not None:
                await _cancel_and_join_task(self._stdout_drain_task)
            self._stdout_drain_task = asyncio.create_task(_drain_stream(stdout))

        stderr = self._process.stderr
        if (
            stderr is not None
            and (self._stderr_task is None or self._stderr_task.done())
            and hasattr(stderr, "read")
            and not (hasattr(stderr, "at_eof") and stderr.at_eof())
        ):
            if self._stderr_task is not None:
                await _cancel_and_join_task(self._stderr_task)
            self._stderr_task = asyncio.create_task(_drain_stream(stderr))

        try:
            if self._process.returncode is None:
                tree_killed = False
                if sys.platform == "win32":
                    # Kill the shim and its CLI before the parent PID disappears.
                    taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows"))
                    taskkill = taskkill / "System32" / "taskkill.exe"
                    try:
                        result = await asyncio.to_thread(
                            subprocess.run,
                            [str(taskkill), "/PID", str(self._process.pid), "/T", "/F"],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=_SHUTDOWN_GRACE_SECONDS,
                            creationflags=subprocess.CREATE_NO_WINDOW,
                        )
                        tree_killed = result.returncode == 0
                    except (OSError, subprocess.TimeoutExpired):
                        pass
                if not tree_killed and self._process.returncode is None:
                    with contextlib.suppress(ProcessLookupError):
                        self._process.terminate()
                try:
                    await asyncio.wait_for(
                        self._process.wait(),
                        timeout=_SHUTDOWN_GRACE_SECONDS,
                    )
                except asyncio.TimeoutError:
                    if self._process.returncode is None:
                        with contextlib.suppress(ProcessLookupError):
                            self._process.kill()
                    await asyncio.wait_for(
                        self._process.wait(),
                        timeout=_SHUTDOWN_GRACE_SECONDS,
                    )

            await self._finalize_exit()
        finally:
            for attr in ("_stdout_drain_task", "_stderr_task"):
                task = getattr(self, attr)
                if task is not None:
                    setattr(self, attr, None)
                    await _cancel_and_join_task(task)

    async def close(self) -> None:
        self._closed = True
        async with self._close_lock:
            async with self._start_lock:
                if self._close_completed:
                    return
                await self._terminate_and_cleanup_process()
                self._close_completed = True


def build_cli_arguments(options: QueryOptions) -> list[str]:
    args: list[str] = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--channel=SDK",
    ]

    if options.model:
        args.extend(["--model", options.model])

    if options.system_prompt:
        args.extend(["--system-prompt", options.system_prompt])

    if options.append_system_prompt:
        args.extend(["--append-system-prompt", options.append_system_prompt])

    if options.permission_mode:
        args.extend(["--approval-mode", options.permission_mode])

    if options.max_session_turns is not None:
        args.extend(["--max-session-turns", str(options.max_session_turns)])

    if options.core_tools:
        args.extend(["--core-tools", ",".join(options.core_tools)])

    if options.exclude_tools:
        args.extend(["--exclude-tools", ",".join(options.exclude_tools)])

    if options.allowed_tools:
        args.extend(["--allowed-tools", ",".join(options.allowed_tools)])

    if options.auth_type:
        args.extend(["--auth-type", options.auth_type])

    if options.include_partial_messages:
        args.append("--include-partial-messages")

    if options.resume:
        args.extend(["--resume", options.resume])
    elif options.continue_session:
        args.append("--continue")
    elif options.session_id:
        args.extend(["--session-id", options.session_id])

    if options.fork_session:
        args.append("--fork-session")

    if options.max_tool_calls is not None:
        args.extend(["--max-tool-calls", str(options.max_tool_calls)])

    if options.max_subagent_depth is not None:
        args.extend(["--max-subagent-depth", str(options.max_subagent_depth)])

    if options.include_directories:
        args.extend(["--include-directories", ",".join(options.include_directories)])

    if options.extensions:
        args.extend(["--extensions", ",".join(options.extensions)])

    if options.allowed_mcp_server_names:
        args.extend(
            [
                "--allowed-mcp-server-names",
                ",".join(options.allowed_mcp_server_names),
            ]
        )

    if options.fallback_model:
        args.extend(["--fallback-model", ",".join(options.fallback_model)])

    if options.proxy:
        args.extend(["--proxy", options.proxy])

    if options.sandbox:
        args.append("--sandbox=true")

    if options.safe_mode:
        args.append("--safe-mode")

    if options.insecure:
        args.append("--insecure")

    if options.worktree:
        args.append("--worktree")

    if options.disabled_slash_commands:
        args.extend(
            [
                "--disabled-slash-commands",
                ",".join(options.disabled_slash_commands),
            ]
        )

    if options.extra_args:
        args.extend(options.extra_args)

    return args
