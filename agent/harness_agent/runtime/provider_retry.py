"""模型 provider 的单一有界重试策略与错误分类。"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any, Protocol, TypeVar

import httpx
import openai

from harness_agent.tracing.context import current_span, current_trace
from harness_agent.tracing.recorder import SpanHandle, TraceStatus


_LOGGER = logging.getLogger(__name__)
_RETRY_AFTER = re.compile(r"(\d+)\s*(ms|s|min|h)?", re.IGNORECASE)
_RATE_LIMIT_CODES = frozenset(
    {"RATE_LIMITED", "PROVIDER_RATE_LIMITED", "429", "THROTTLED"}
)
_T = TypeVar("_T")


def provider_status_code(error: BaseException) -> int | None:
    """读取 OpenAI-compatible 异常的稳定 HTTP 状态，不读取正文。"""
    status = getattr(error, "status_code", None)
    if isinstance(status, int):
        return status
    response = getattr(error, "response", None)
    status = getattr(response, "status_code", None)
    return status if isinstance(status, int) else None


def is_provider_rate_limited(error: BaseException) -> bool:
    """判断异常是否携带稳定 provider 限流事实。"""
    status = provider_status_code(error)
    if status is not None:
        # 明确 HTTP 状态码优先于异常文本，避免 400/401/403 的错误文案中
        # 偶然出现 “rate limit” 时被扩大成可重试请求。
        return status == 429
    code = getattr(error, "code", None)
    if isinstance(code, str) and code.upper() in _RATE_LIMIT_CODES:
        return True
    message = str(error)
    return "429" in message or "rate limit" in message.lower()


def is_provider_transient(error: BaseException) -> bool:
    """只识别可恢复的 provider 响应/传输故障。"""
    # 取消必须原样传播，不能被重试逻辑当成"临时故障"吞掉。
    if isinstance(error, asyncio.CancelledError):
        return False
    # 模型偶尔会吐出结构错误的 tool call，或只想完不给正文；重问常能得到
    # 合法调用/正常回答，所以归为“可恢复”而非不可挽回的终态失败。
    # 但空回答与首包超时由 should_retry 显式排除自动重放：长回合末尾整轮
    # 重跑会与已提交的 Transcript 记录冲突。首包超时本身继承 TimeoutError，
    # 这里写明 code 让分类不依赖继承关系。
    if getattr(error, "code", None) in {
        "MALFORMED_TOOL_CALL",
        "EMPTY_MODEL_RESPONSE",
        "PROVIDER_FIRST_CHUNK_TIMEOUT",
    }:
        return True
    status = provider_status_code(error)
    if isinstance(status, int) and (status == 429 or 500 <= status <= 599):
        return True
    if is_provider_rate_limited(error):
        return True
    transport_types = (
        TimeoutError,
        ConnectionError,
        asyncio.TimeoutError,
        httpx.TimeoutException,
        httpx.NetworkError,
        openai.APIConnectionError,
        openai.APITimeoutError,
    )
    return isinstance(error, transport_types)


def is_provider_error(error: BaseException) -> bool:
    """判断异常是否应由 executor 收敛为稳定 provider 终态。"""
    status = provider_status_code(error)
    if isinstance(status, int) and 400 <= status <= 599:
        return True
    if is_provider_transient(error):
        return True
    return isinstance(error, (httpx.HTTPError, openai.APIError))


def retry_after_seconds(error: BaseException) -> float | None:
    """读取异常属性、HTTP response header 或文本形式的 Retry-After。"""
    raw = getattr(error, "retry_after_seconds", None)
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw >= 0:
        return float(raw)
    header = getattr(error, "retry_after", None)
    response = getattr(error, "response", None)
    headers = getattr(response, "headers", None)
    if header is None and isinstance(headers, Mapping):
        header = headers.get("retry-after") or headers.get("Retry-After")
    if isinstance(header, str):
        match = _RETRY_AFTER.search(header)
        if match is not None:
            value = float(match.group(1))
            unit = (match.group(2) or "s").lower()
            if unit == "ms":
                return value / 1000.0
            if unit == "min":
                return value * 60.0
            if unit == "h":
                return value * 3600.0
            return value
    return None


def _start_attempt_trace(attempt: int) -> SpanHandle | None:
    """在当前逻辑模型调用下延迟创建 attempt，首次无重试时可完整省略。"""
    trace, parent = current_trace(), current_span()
    if trace is None or parent is None or parent.name != "llm.call":
        return None
    try:
        return trace.recorder.start_span(
            "llm.attempt",
            kind="LLM",
            parent_span_id=parent.span_id,
            attributes={"attempt": attempt},
            defer_start=True,
        )
    except Exception:
        _LOGGER.warning("模型 attempt trace 创建失败", exc_info=True)
        return None


def _finish_attempt_trace(
    span: SpanHandle | None,
    status: TraceStatus,
    *,
    error: BaseException | None = None,
    backoff_ms: int | None = None,
) -> None:
    """只写稳定 provider 错误元数据，不把上游异常正文带入 trace。"""
    trace = current_trace()
    if span is None or trace is None:
        return
    attributes: dict[str, object] = {}
    if error is not None:
        code = getattr(error, "code", None)
        attributes["provider_error"] = (
            code if isinstance(code, str) and code else type(error).__name__
        )
        attributes["retryable"] = is_provider_transient(error)
        status_code = provider_status_code(error)
        if status_code is not None:
            attributes["http_status"] = status_code
    if backoff_ms is not None:
        attributes["backoff_ms"] = backoff_ms
    try:
        trace.recorder.end_span(span, status, attributes=attributes)
    except Exception:
        _LOGGER.warning("模型 attempt trace 关闭失败", exc_info=True)


def _discard_attempt_trace(span: SpanHandle | None) -> None:
    """首次调用没有发生重试时，不发布多余的 attempt 节点。"""
    trace = current_trace()
    if span is None or trace is None:
        return
    try:
        trace.recorder.discard_deferred_span(span)
    except Exception:
        _LOGGER.warning("模型 attempt trace 丢弃失败", exc_info=True)


_RETRY_EXHAUSTED_ATTR = "provider_retry_exhausted"
"""模型层用尽预算后打在异常上的标记属性名；外层据此禁止二次退避。"""


def mark_provider_retry_exhausted(error: BaseException) -> None:
    """标记该错误已在模型请求层用尽重试预算。"""
    try:
        setattr(error, _RETRY_EXHAUSTED_ATTR, True)
    except (AttributeError, TypeError):
        # 少数异常类型禁止动态属性；退化为外层复核预算，不影响正确性。
        pass


def provider_retry_exhausted(error: BaseException) -> bool:
    """判断模型层是否已经为这次失败消耗完整重试预算。"""
    return bool(getattr(error, _RETRY_EXHAUSTED_ATTR, False))


class ProviderRetryPolicy(Protocol):
    """模型适配器与 executor 共享的有界重试策略接口。"""

    def should_retry(self, attempt: int, error: BaseException) -> bool:
        """attempt 从 1 计数，返回是否允许再发一次请求。"""
        ...

    def retry_delay_seconds(self, error: BaseException, attempt: int) -> float:
        """返回第 attempt 次失败后的等待秒数。"""
        ...


@dataclass(frozen=True, slots=True)
class BoundedProviderRetry:
    """所有模型调用方共享的线性、有上限 provider retry 策略。"""

    max_attempts: int = 3
    base_delay_seconds: float = 1.0
    max_delay_seconds: float = 30.0

    def __post_init__(self) -> None:
        """拒绝无界或不合理的 retry 配置。"""
        if self.max_attempts < 1:
            raise ValueError("PROVIDER_RETRY_BUDGET_INVALID")
        if self.base_delay_seconds < 0 or self.max_delay_seconds < self.base_delay_seconds:
            raise ValueError("PROVIDER_RETRY_DELAY_INVALID")

    def should_retry(self, attempt: int, error: BaseException) -> bool:
        """attempt 从 1 计数；只在预算内重试临时 provider 错误。

        429（限流）与 485（模型网关报错）不做自动重试，直接把对应错误码抛出给使用者；
        executor 还会额外拒绝「本 attempt 已执行过工具」的重试，收敛为
        `PROVIDER_RETRY_SKIPPED`，避免重放已落盘的工具记录。
        """
        code = getattr(error, "code", None)
        if code in {"EMPTY_MODEL_RESPONSE", "PROVIDER_FIRST_CHUNK_TIMEOUT"}:
            # 这两类失败可能出现在长回合末尾：Graph 已经执行过工具并落盘，
            # 重跑整个 stream round 会与已提交的 Transcript 记录冲突
            # （TRANSCRIPT_RECORD_CONFLICT）。因此不自动重试，直接给明确终态，
            # 由用户重新发送；需求是“不要静默/不要无限等”，不是自动重放。
            return False
        status = provider_status_code(error)
        if status in {429, 485} or is_provider_rate_limited(error):
            # 429 与 485 直接把模型错误码反馈给用户，避免后台静默重试拉长等待或加剧限流。
            return False
        return attempt < self.max_attempts and is_provider_transient(error)

    def retry_delay_seconds(self, error: BaseException, attempt: int) -> float:
        """优先尊重 Retry-After，否则按 attempt 线性退避并封顶。"""
        retry_after = retry_after_seconds(error)
        if retry_after is None:
            return min(
                self.base_delay_seconds * max(1, attempt),
                self.max_delay_seconds,
            )
        return min(retry_after, self.max_delay_seconds)


async def run_with_provider_retry(
    operation: Callable[[], Awaitable[_T]],
    policy: Any | None,
    *,
    sleep: Callable[[float], Awaitable[object]] = asyncio.sleep,
) -> _T:
    """为 managed executor 之外的直接异步模型调用复用同一 retry owner。"""
    attempt = 1
    while True:
        attempt_span = _start_attempt_trace(attempt)
        try:
            result = await operation()
        except asyncio.CancelledError as error:
            if attempt == 1:
                _discard_attempt_trace(attempt_span)
            else:
                _finish_attempt_trace(attempt_span, TraceStatus.CANCELLED, error=error)
            raise
        except Exception as error:  # noqa: BLE001 - policy 决定是否重试
            should_retry = policy is not None and policy.should_retry(attempt, error)
            delay = policy.retry_delay_seconds(error, attempt) if should_retry else None
            if attempt == 1 and not should_retry:
                _discard_attempt_trace(attempt_span)
            else:
                _finish_attempt_trace(
                    attempt_span,
                    TraceStatus.FAILED,
                    error=error,
                    backoff_ms=None if delay is None else round(delay * 1000),
                )
            if not should_retry:
                raise
            await sleep(delay)
            attempt += 1
        else:
            if attempt == 1:
                _discard_attempt_trace(attempt_span)
            else:
                _finish_attempt_trace(attempt_span, TraceStatus.SUCCESS)
            return result


def run_with_provider_retry_sync(
    operation: Callable[[], _T],
    policy: Any | None,
    *,
    sleep: Callable[[float], object] = time.sleep,
) -> _T:
    """为同步分类器模型调用复用同一 bounded retry 语义。"""
    attempt = 1
    while True:
        attempt_span = _start_attempt_trace(attempt)
        try:
            result = operation()
        except asyncio.CancelledError as error:
            if attempt == 1:
                _discard_attempt_trace(attempt_span)
            else:
                _finish_attempt_trace(attempt_span, TraceStatus.CANCELLED, error=error)
            raise
        except Exception as error:  # noqa: BLE001 - policy 决定是否重试
            should_retry = policy is not None and policy.should_retry(attempt, error)
            delay = policy.retry_delay_seconds(error, attempt) if should_retry else None
            if attempt == 1 and not should_retry:
                _discard_attempt_trace(attempt_span)
            else:
                _finish_attempt_trace(
                    attempt_span,
                    TraceStatus.FAILED,
                    error=error,
                    backoff_ms=None if delay is None else round(delay * 1000),
                )
            if not should_retry:
                raise
            sleep(delay)
            attempt += 1
        else:
            if attempt == 1:
                _discard_attempt_trace(attempt_span)
            else:
                _finish_attempt_trace(attempt_span, TraceStatus.SUCCESS)
            return result
