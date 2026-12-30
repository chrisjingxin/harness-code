"""流式模型首包前重试与工具落盘护栏的契约测试。"""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable

import httpx
import pytest
from langchain_core.messages import HumanMessage

from harness_agent.extensions.providers.harness_gateway import _ReasoningAwareChatOpenAI
from harness_agent.runtime.execution_stream import StreamSession
from harness_agent.runtime.provider_retry import (
    BoundedProviderRetry,
    mark_provider_retry_exhausted,
    provider_retry_exhausted,
    provider_status_code,
)


class _GatewayTimeout(RuntimeError):
    """用 504 状态码模拟网关超时，便于不依赖 openai 具体异常类型。"""

    status_code = 504


def _build_model(
    handler: Callable[[httpx.Request], httpx.Response] | None,
    policy: BoundedProviderRetry | None,
) -> _ReasoningAwareChatOpenAI:
    """构造只走本地 MockTransport 的模型实例，禁止任何真实网络访问。"""
    client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler) if handler is not None else httpx.MockTransport(
            lambda _request: httpx.Response(500, json={"error": {"message": "unused"}})
        )
    )
    model = _ReasoningAwareChatOpenAI(
        model="probe",
        api_key="test-key",
        base_url="http://gateway.invalid/v1",
        http_async_client=client,
        max_retries=0,
    )
    model._stream_retry = policy
    return model


def _sse(*chunks: str) -> bytes:
    """拼出只有 data 行的最小 SSE 响应体。"""
    lines = [f'data: {{"id":"1","object":"chat.completion.chunk","choices":[{{"index":0,"delta":{chunk},"finish_reason":null}}]}}' for chunk in chunks]
    lines.append("data: [DONE]")
    return ("\n\n".join(lines) + "\n\n").encode("utf-8")


async def _collect(model: _ReasoningAwareChatOpenAI) -> list[object]:
    return [chunk async for chunk in model._astream([HumanMessage(content="hi")])]


@pytest.mark.asyncio
async def test_first_chunk_retry_recovers_before_any_output() -> None:
    """首包前连续 504：模型层按预算重发，恢复后只产出一份回答。"""
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        if len(calls) < 3:
            return httpx.Response(504, json={"error": {"message": "gateway timeout"}})
        return httpx.Response(
            200,
            content=_sse('{"content":"OK"}'),
            headers={"content-type": "text/event-stream"},
        )

    model = _build_model(handler, BoundedProviderRetry(max_attempts=3, base_delay_seconds=0))

    chunks = await _collect(model)

    assert [chunk.text for chunk in chunks] == ["OK"]
    assert len(calls) == 3


@pytest.mark.asyncio
async def test_retry_budget_is_strict_and_marks_exhaustion() -> None:
    """预算 3 时严格只发 3 次请求，并用标记阻止外层二次退避。"""
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(504, json={"error": {"message": "gateway timeout"}})

    model = _build_model(handler, BoundedProviderRetry(max_attempts=3, base_delay_seconds=0))

    with pytest.raises(Exception) as raised:
        await _collect(model)

    assert len(calls) == 3
    assert provider_status_code(raised.value) == 504
    assert provider_retry_exhausted(raised.value) is True


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [429, 485])
async def test_first_chunk_retry_does_not_auto_retry_429_or_485(status_code: int) -> None:
    """429 与 485 首包前不自动重试，只发一次请求并把对应状态码原样上抛。"""
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(status_code, json={"error": {"message": "gateway rejected"}})

    model = _build_model(handler, BoundedProviderRetry(max_attempts=3, base_delay_seconds=0))

    with pytest.raises(Exception) as raised:
        await _collect(model)

    assert len(calls) == 1
    assert provider_status_code(raised.value) == status_code


@pytest.mark.asyncio
async def test_no_retry_after_partial_output() -> None:
    """本次调用已经产出 chunk 后再失败：绝不重发，避免界面重复输出。"""
    model = _build_model(None, BoundedProviderRetry(max_attempts=3, base_delay_seconds=0))
    calls = 0

    async def broken_stream() -> AsyncIterator[str]:
        nonlocal calls
        calls += 1
        yield "PARTIAL"
        raise _GatewayTimeout("stream reset")

    received: list[str] = []
    with pytest.raises(_GatewayTimeout):
        async for item in model._retry_before_first_chunk(broken_stream):
            received.append(item)

    assert received == ["PARTIAL"]
    assert calls == 1


@pytest.mark.asyncio
async def test_without_policy_stream_keeps_single_attempt() -> None:
    """没有配置流式预算时保持原行为：失败一次就向上抛。"""
    model = _build_model(None, None)
    calls = 0

    async def failing_stream() -> AsyncIterator[str]:
        nonlocal calls
        calls += 1
        raise _GatewayTimeout("gateway timeout")
        yield "unreachable"  # pragma: no cover - 让函数成为异步生成器

    with pytest.raises(_GatewayTimeout):
        async for _item in model._retry_before_first_chunk(failing_stream):
            pass

    assert calls == 1


def test_exhaustion_marker_survives_policy_recheck() -> None:
    """标记只影响外层是否重试，不改变错误本身的分类与状态码。"""
    error = _GatewayTimeout("gateway timeout")

    mark_provider_retry_exhausted(error)

    assert provider_retry_exhausted(error) is True
    assert provider_status_code(error) == 504


def test_stream_session_restore_keeps_tool_ids_monotonic() -> None:
    """回滚只能恢复临时缓冲，不能倒退已分配的 Tool ID 与序号。"""
    session = StreamSession(run_id="run")
    snapshot = session.snapshot()
    session.allocated_tool_ids.add("tool-run-1")
    session.seen_tool_provider_ids.add("call-1")
    session.tool_call_ordinal = 5

    session.restore(snapshot)

    assert "tool-run-1" in session.allocated_tool_ids
    assert "call-1" in session.seen_tool_provider_ids
    assert session.tool_call_ordinal == 5
