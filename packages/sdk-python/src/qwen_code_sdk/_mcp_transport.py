"""Bridge Qwen's stdio control plane to the Python MCP server in memory."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from typing import Any

from anyio import (
    BrokenResourceError,
    ClosedResourceError,
    create_memory_object_stream,
    create_task_group,
)
from mcp import types
from mcp.server.lowlevel import Server
from mcp.shared.message import SessionMessage

from .mcp import McpSdkServer

logger = logging.getLogger(__name__)


class SdkMcpBridge:
    def __init__(self, config: McpSdkServer, *, request_timeout: float) -> None:
        self._request_timeout = request_timeout
        server: Server[Any, Any] = Server(config.name, config.version)
        registered = {tool.name: tool for tool in config.tools}

        async def list_tools() -> list[types.Tool]:
            return [
                types.Tool(
                    name=tool.name,
                    description=tool.description,
                    inputSchema=tool.input_schema,
                )
                for tool in registered.values()
            ]

        async def call_tool(
            name: str, arguments: dict[str, Any]
        ) -> types.CallToolResult:
            if name not in registered:
                return types.CallToolResult(
                    content=[
                        types.TextContent(type="text", text="Unknown SDK MCP tool")
                    ],
                    isError=True,
                )

            # Isolate handler-originated cancellation. If the bridge task itself
            # is cancelled, gather propagates cancellation to the handler and
            # raises here even with return_exceptions=True.
            [result] = await asyncio.gather(
                registered[name].handler(arguments), return_exceptions=True
            )
            # Log only static categories: exceptions, arguments and tool output
            # can contain secrets or other application internals.
            if isinstance(result, asyncio.CancelledError):
                logger.warning("SDK MCP tool handler cancelled itself")
            elif isinstance(result, BaseException):
                logger.warning("SDK MCP tool handler raised an exception")
            else:
                try:
                    parsed = types.CallToolResult.model_validate(result)
                except Exception:
                    logger.warning("SDK MCP tool returned an invalid result")
                else:
                    try:
                        # The server encodes the result after the handler returns.
                        json.dumps(
                            parsed.model_dump(mode="json", exclude_none=True),
                            allow_nan=False,
                        )
                    except Exception:
                        logger.warning("SDK MCP tool returned non-JSON result data")
                    else:
                        return parsed
            return types.CallToolResult(
                content=[
                    types.TextContent(type="text", text="SDK MCP tool handler failed")
                ],
                isError=True,
            )

        # The MCP SDK's list_tools decorator does not expose its type to mypy.
        server.list_tools()(list_tools)  # type: ignore[no-untyped-call]
        server.call_tool()(call_tool)

        self._requests, request_reader = create_memory_object_stream[
            SessionMessage | Exception
        ]()
        response_writer, response_reader = create_memory_object_stream[SessionMessage]()
        self._pending: dict[types.RequestId, asyncio.Future[dict[str, Any]]] = {}

        async def serve() -> None:
            async with request_reader, response_writer:
                await server.run(
                    request_reader,
                    response_writer,
                    server.create_initialization_options(),
                )

        async def route_responses() -> None:
            try:
                async with response_reader, create_task_group() as tasks:
                    tasks.start_soon(serve)
                    async for response in response_reader:
                        message = response.message.root
                        if not isinstance(
                            message, (types.JSONRPCResponse, types.JSONRPCError)
                        ):
                            continue
                        future = self._pending.get(message.id)
                        if future is not None and not future.done():
                            future.set_result(
                                message.model_dump(mode="json", exclude_none=True)
                            )
            finally:
                await self._requests.aclose()
                for future in self._pending.values():
                    if not future.done():
                        future.set_exception(RuntimeError("SDK MCP server closed"))

        self._task = asyncio.create_task(route_responses())

    async def exchange(self, payload: dict[str, Any]) -> dict[str, Any]:
        message = types.JSONRPCMessage.model_validate(payload)
        request = message.root
        if not isinstance(request, types.JSONRPCRequest):
            await self._requests.send(SessionMessage(message))
            # CLI control frames require an acknowledgement even for notifications.
            return {"jsonrpc": "2.0", "result": {}, "id": 0}

        if request.id in self._pending:
            raise RuntimeError("Duplicate SDK MCP request ID")
        future: asyncio.Future[dict[str, Any]] = (
            asyncio.get_running_loop().create_future()
        )
        self._pending[request.id] = future
        sent = False

        async def send_and_wait() -> dict[str, Any]:
            nonlocal sent
            await self._requests.send(SessionMessage(message))
            sent = True
            return await future

        try:
            return await asyncio.wait_for(send_and_wait(), self._request_timeout)
        except asyncio.TimeoutError:
            if sent and request.method != "initialize":
                await self._cancel_request(request.id)
            return {
                "jsonrpc": "2.0",
                "id": request.id,
                "error": {"code": -32000, "message": "SDK MCP request timed out"},
            }
        except asyncio.CancelledError:
            if sent and request.method != "initialize":
                await self._cancel_request(request.id)
            raise
        finally:
            self._pending.pop(request.id, None)
            if not future.done():
                future.cancel()
            elif not future.cancelled():
                # The bridge can close while the send is still in progress.
                future.exception()

    async def _cancel_request(self, request_id: types.RequestId) -> None:
        cancellation = types.JSONRPCMessage.model_validate(
            {
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": {"requestId": request_id},
            }
        )
        # Do not let delivery block the request's timeout or Query.close().
        with contextlib.suppress(
            BrokenResourceError, ClosedResourceError, asyncio.TimeoutError
        ):
            await asyncio.wait_for(
                self._requests.send(SessionMessage(cancellation)), timeout=1.0
            )

    async def close(self) -> None:
        self._task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await self._task
        # If the task was cancelled before its first turn, its finally did not run.
        await self._requests.aclose()
