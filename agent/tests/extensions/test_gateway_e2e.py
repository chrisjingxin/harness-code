"""Loopback end-to-end coverage for the OpenAI-compatible streaming adapter."""

from __future__ import annotations

import asyncio
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from langchain_core.messages import HumanMessage

from harness_agent.runtime.agent import create_harness_agent
from harness_agent.config.config import ModelSettings
from harness_agent.extensions.providers import harness_gateway
from harness_agent.extensions.providers.harness_gateway import (
    ProviderFirstChunkTimeout,
    create_openai_compatible_model,
)


class _OpenAIStreamingHandler(BaseHTTPRequestHandler):
    requests: list[dict[str, Any]] = []

    def do_POST(self) -> None:  # noqa: N802
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
        self.requests.append(payload)
        chunks = [
            {
                "id": "mock",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "mock",
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": "mocked response"}, "finish_reason": None}],
            },
            {
                "id": "mock",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "mock",
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            },
        ]
        encoded = ("".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def log_message(self, *_: object) -> None:
        pass


class _ReasoningStreamingHandler(BaseHTTPRequestHandler):
    """模拟 DeepSeek/MiMo 风格：流式 delta 携带 reasoning_content。"""

    requests: list[dict[str, Any]] = []

    def do_POST(self) -> None:  # noqa: N802
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
        self.requests.append(payload)
        chunks = [
            {"id": "mock", "object": "chat.completion.chunk", "created": 0, "model": "mock",
             "choices": [{"index": 0, "delta": {"role": "assistant", "content": "", "reasoning_content": "正在"}, "finish_reason": None}]},
            {"id": "mock", "object": "chat.completion.chunk", "created": 0, "model": "mock",
             "choices": [{"index": 0, "delta": {"content": None, "reasoning_content": "思考"}, "finish_reason": None}]},
            {"id": "mock", "object": "chat.completion.chunk", "created": 0, "model": "mock",
             "choices": [{"index": 0, "delta": {"content": "结论", "reasoning_content": None}, "finish_reason": None}]},
            {"id": "mock", "object": "chat.completion.chunk", "created": 0, "model": "mock",
             "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
             "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}},
        ]
        encoded = ("".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def log_message(self, *_: object) -> None:
        pass


@pytest.mark.e2e
async def test_openai_compatible_stream_keeps_reasoning_content(monkeypatch: pytest.MonkeyPatch):
    """raw SSE 解析必须把 reasoning_content 注入 additional_kwargs。"""
    if os.environ.get("HARNESS_RUN_LOOPBACK_E2E") != "1":
        pytest.skip("Set HARNESS_RUN_LOOPBACK_E2E=1 to run loopback gateway coverage")
    _ReasoningStreamingHandler.requests = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), _ReasoningStreamingHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("HARNESS_TEST_KEY", "test-key")
    try:
        model = create_openai_compatible_model(
            ModelSettings(
                name="mock",
                base_url=f"http://127.0.0.1:{server.server_port}/v1",
                api_key_env="HARNESS_TEST_KEY",
            )
        )
        reasoning_parts: list[str] = []
        text_parts: list[str] = []
        async for chunk in model.astream([HumanMessage(content="hi")]):
            reasoning = chunk.additional_kwargs.get("reasoning_content")
            if isinstance(reasoning, str) and reasoning:
                reasoning_parts.append(reasoning)
            if chunk.text:
                text_parts.append(chunk.text)
    finally:
        server.shutdown()
        server.server_close()

    assert reasoning_parts == ["正在", "思考"], reasoning_parts
    assert "".join(text_parts) == "结论"
    assert _ReasoningStreamingHandler.requests[0]["stream"] is True


@pytest.mark.e2e
async def test_openai_compatible_agent_streams_against_mock_gateway(monkeypatch: pytest.MonkeyPatch):
    if os.environ.get("HARNESS_RUN_LOOPBACK_E2E") != "1":
        pytest.skip("Set HARNESS_RUN_LOOPBACK_E2E=1 to run loopback gateway coverage")
    _OpenAIStreamingHandler.requests = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), _OpenAIStreamingHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("HARNESS_TEST_KEY", "test-key")
    try:
        model = create_openai_compatible_model(
            ModelSettings(
                name="mock",
                base_url=f"http://127.0.0.1:{server.server_port}/v1",
                api_key_env="HARNESS_TEST_KEY",
            )
        )
        agent = create_harness_agent(
            model,
            approval_mode="yolo",
            enable_ask_user=False,
            enable_memory=False,
            enable_skills=False,
        )
        events = [
            event
            async for event in agent.astream(
                {"messages": [HumanMessage(content="reply with the mock text")]},
                config={"configurable": {"thread_id": "gateway-e2e"}},
                stream_mode=["messages", "updates"],
            )
        ]
    finally:
        server.shutdown()
        server.server_close()

    assert _OpenAIStreamingHandler.requests[0]["stream"] is True
    assert any("mocked response" in str(event) for event in events)


class _HeartbeatOnlyHandler(BaseHTTPRequestHandler):
    """只发 SSE 注释心跳、永远不给首个 chunk 的网关。"""

    requests: list[dict[str, Any]] = []

    def do_POST(self) -> None:  # noqa: N802
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
        self.requests.append(payload)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            for _ in range(200):
                self.wfile.write(b": keep-alive\n\n")
                self.wfile.flush()
                threading.Event().wait(0.02)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *_: object) -> None:
        pass


@pytest.mark.asyncio
async def test_first_chunk_timeout_rejects_silent_gateway() -> None:
    """网关只发心跳、迟迟不给首个 chunk 时必须报首包超时而不是无限等。"""

    async def silent() -> Any:
        await asyncio.Event().wait()
        yield {}  # pragma: no cover - 永远不可达，只为声明异步生成器

    with pytest.raises(ProviderFirstChunkTimeout) as error:
        await harness_gateway._await_first_chunk(silent(), timeout_seconds=0.05)

    assert error.value.code == "PROVIDER_FIRST_CHUNK_TIMEOUT"


@pytest.mark.asyncio
async def test_first_chunk_returns_immediately_when_gateway_answers() -> None:
    """首包按时到达时不引入额外等待或改写 chunk。"""

    async def immediate() -> Any:
        yield {"choices": []}

    assert await harness_gateway._await_first_chunk(immediate(), timeout_seconds=1.0) == {
        "choices": []
    }


@pytest.mark.e2e
async def test_streaming_model_raises_first_chunk_timeout_on_heartbeat_gateway(
    monkeypatch: pytest.MonkeyPatch,
):
    """真实 SSE 连接上只收到心跳时，模型流必须以稳定错误结束。"""
    if os.environ.get("HARNESS_RUN_LOOPBACK_E2E") != "1":
        pytest.skip("Set HARNESS_RUN_LOOPBACK_E2E=1 to run loopback gateway coverage")
    _HeartbeatOnlyHandler.requests = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), _HeartbeatOnlyHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("HARNESS_TEST_KEY", "test-key")
    monkeypatch.setattr(harness_gateway, "FIRST_CHUNK_TIMEOUT_SECONDS", 0.3)
    try:
        model = create_openai_compatible_model(
            ModelSettings(
                name="mock",
                base_url=f"http://127.0.0.1:{server.server_port}/v1",
                api_key_env="HARNESS_TEST_KEY",
            )
        )
        with pytest.raises(ProviderFirstChunkTimeout):
            async for _chunk in model.astream([HumanMessage(content="hi")]):
                pass
    finally:
        server.shutdown()
        server.server_close()

    assert _HeartbeatOnlyHandler.requests[0]["stream"] is True
