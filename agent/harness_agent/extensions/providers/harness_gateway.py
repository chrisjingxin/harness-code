"""Harness Agent 内核使用的 OpenAI 兼容网关适配器。"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import AsyncIterator, Callable, Mapping
from typing import Any

import httpx
import openai
from pydantic import PrivateAttr
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessageChunk, BaseMessage, BaseMessageChunk
from langchain_core.outputs import ChatGenerationChunk
from langchain_core.callbacks.manager import AsyncCallbackManagerForLLMRun
from langchain_openai.chat_models.base import (
    _handle_openai_api_error,
    _handle_openai_bad_request,
)

try:  # pragma: no cover - packaging guard
    from langchain_openai import ChatOpenAI
except ImportError as exc:  # pragma: no cover - packaging guard
    raise RuntimeError(
        "OpenAI-compatible model support is not installed. "
        "Install the harness-agent runtime with its declared dependencies."
    ) from exc

# 首个可解析 chunk 的等待上限。httpx 的读超时按“多久没收到字节”计时，
# 网关只发 SSE 心跳时永远不会触发，所以这里单独看“有没有可用的首包”。
FIRST_CHUNK_TIMEOUT_SECONDS = 120.0

from harness_agent.config.config import ModelSettings
from harness_agent.extensions.http_transport import is_loopback_endpoint
from harness_agent.runtime.provider_retry import (
    ProviderRetryPolicy,
    is_provider_transient,
    mark_provider_retry_exhausted,
)
from harness_agent.runtime.resource_lifecycle import (
    ResourceScope,
    ResourceState,
    SharedResourceHandle,
    SharedResourceLease,
)


class _ModelHttpClient(httpx.Client):
    """独立模型持有的同步客户端，沿 SDK 方式在丢弃模型后回收连接。"""

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass  # 解释器退出或构造失败时不能让清理异常盖过原错误。


class _AsyncModelHttpClient(httpx.AsyncClient):
    """独立模型持有的异步客户端；共享 Host 租约不使用此关闭器。"""

    def __del__(self) -> None:
        try:
            if not self.is_closed:
                asyncio.get_running_loop().create_task(self.aclose())
        except Exception:
            pass  # 与 SDK 默认客户端一致：事件循环已退出时由进程回收连接。


class ProviderClientPool:
    """Sidecar 级 OpenAI-compatible 无认证 HTTP transport 池。

    transport 不携带 API Key、Header 或模型名；认证仍由每个 AgentEngine 的
    ChatOpenAI 适配器持有，避免不同 Profile 在共享连接上串用凭据。
    """

    def __init__(self) -> None:
        """初始化惰性连接表和串行创建锁。"""
        self._resources: dict[str, SharedResourceHandle[httpx.AsyncClient]] = {}
        self._lock = asyncio.Lock()

    async def acquire(self, settings: ModelSettings) -> SharedResourceLease[httpx.AsyncClient]:
        """按 endpoint 与超时取得带引用计数的 Host 级 transport 租约。"""
        key = self._transport_key(settings)
        async with self._lock:
            resource = self._resources.get(key)
            if resource is None or resource.state is not ResourceState.READY:
                # HTTPX 也会读取 macOS 系统代理；回环模型必须直达本机，
                # 否则即使没有代理环境变量也可能把模型请求交给系统代理。
                direct = is_loopback_endpoint(settings.base_url)
                client = httpx.AsyncClient(
                    timeout=settings.timeout_seconds,
                    trust_env=not direct,
                    # 显式 transport 继续读取 CA 环境，只禁用客户端代理发现。
                    transport=httpx.AsyncHTTPTransport() if direct else None,
                )
                resource = SharedResourceHandle(
                    name=f"provider-http:{key[:12]}",
                    scope=ResourceScope.HOST,
                    value=client,
                    close=client.aclose,
                )
                self._resources[key] = resource
        return await resource.acquire()

    async def aclose(self) -> None:
        """在 sidecar 退出时关闭所有共享 transport，失败不阻断其余关闭。"""
        async with self._lock:
            resources, self._resources = list(self._resources.values()), {}
        for resource in resources:
            await resource.begin_draining(reason="host_shutdown")
            try:
                await resource.close()
            except Exception:
                # Host 关闭顺序保证引擎租约已释放；这里仍以 force 作为最后的
                # shutdown 兜底，避免一个异常 transport 阻断其他 Host 资源释放。
                await resource.close(force=True)

    @staticmethod
    def _transport_key(settings: ModelSettings) -> str:
        """计算不含凭据、模型名或 Header 的共享 transport 身份。"""
        return hashlib.sha256(json.dumps({
            "base_url": settings.base_url,
            "timeout_seconds": settings.timeout_seconds,
        }, sort_keys=True).encode("utf-8")).hexdigest()


def create_openai_compatible_model(
    settings: ModelSettings,
    *,
    async_client: httpx.AsyncClient | None = None,
    stream_retry: ProviderRetryPolicy | None = None,
) -> BaseChatModel:
    """根据已解析的非秘密配置创建 v0.1 唯一支持的模型适配器。

    `stream_retry` 只作用于流式 `_astream` 的“首包前”阶段：单次模型调用
    还没向界面产出任何内容时，由模型层直接重发同一次请求，避免把整轮
    Graph（含已落盘的工具结果）卷进外层重试。默认 `None` 保持其它调用方
    （标题、分类器、goal proposal、上下文压缩）的既有行为不变。
    """
    kwargs: dict[str, object] = {
        "model": settings.name,
        "base_url": settings.base_url,
        "api_key": settings.resolve_api_key(),
        "use_responses_api": False,
        # 自定义网关不会默认打开 usage；显式请求 SSE 的最终用量块。
        "stream_usage": True,
        "timeout": settings.timeout_seconds,
        # SDK 不再持有 retry budget；root、Compose、Inline child 与 Plugin
        # 都由 ManagedAgentExecutor 统一按 Run 配置重试，避免双重退避。
        "max_retries": 0,
        "default_headers": settings.resolve_headers(),
    }
    if async_client is not None:
        kwargs["http_async_client"] = async_client
    if is_loopback_endpoint(settings.base_url):
        kwargs["http_client"] = _ModelHttpClient(
            timeout=settings.timeout_seconds, trust_env=False,
            transport=httpx.HTTPTransport(),
        )
        if async_client is None:
            kwargs["http_async_client"] = _AsyncModelHttpClient(
                timeout=settings.timeout_seconds, trust_env=False,
                transport=httpx.AsyncHTTPTransport(),
            )
    if settings.reasoning is not None:
        # ChatOpenAI 的 reasoning_effort 是 Chat Completions 参数；不能传
        # Responses 专属 reasoning/output_version，以免兼容网关改走 /responses。
        kwargs["reasoning_effort"] = settings.reasoning.effort
    model = _ReasoningAwareChatOpenAI(**kwargs)
    model._stream_retry = stream_retry
    # LangChain/DeepAgents 的预算中间件读取 profile；企业网关不会可靠地返回
    # 模型窗口，因此使用经配置校验后的保守显式值。
    model.profile = {"max_input_tokens": settings.context_window_tokens}
    return model


class ProviderFirstChunkTimeout(TimeoutError):
    """网关在首个 chunk 之前长时间沉默时抛出的稳定错误。"""

    code = "PROVIDER_FIRST_CHUNK_TIMEOUT"

    def __init__(self, _message: str = "provider sent no chunk before timeout") -> None:
        """只保留稳定摘要，不把上游正文、请求或凭据写入错误。"""
        super().__init__("provider sent no chunk before timeout")


class _ReasoningAwareChatOpenAI(ChatOpenAI):
    """在 Chat Completions 流上保留私有 reasoning_content 的 ChatOpenAI 子类。

    openai SDK 的 pydantic chunk 模型会丢弃 ``delta.reasoning_content`` 等
    供应商私有字段。DeepSeek/MiMo 系网关把完整思维链放在该字段中；为了让
    TUI/Web 能展示“模型正在思考什么”，本类在 Chat Completions 流式路径上
    直接用 raw SSE 解析原始 chunk，把 ``reasoning_content`` 注入消息的
    ``additional_kwargs``，其余正文、工具调用、usage 转换全部复用父类逻辑。
    Responses API 与结构化输出路径保持父类原样。

    ``_stream_retry`` 只负责“这一次模型调用还没产出任何 chunk”时的重发：
    504/502/503/429、连接失败、读超时都能在模型层原地重试，不会把已执行
    过工具的整轮 Graph 卷进外层重放。
    """

    _stream_retry: Any = PrivateAttr(default=None)

    async def _astream(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: AsyncCallbackManagerForLLMRun | None = None,
        *,
        stream_usage: bool | None = None,
        **kwargs: Any,
    ) -> AsyncIterator[ChatGenerationChunk]:
        kwargs["stream"] = True
        stream_usage = self._should_stream_usage(stream_usage, **kwargs)
        if stream_usage:
            kwargs["stream_options"] = {"include_usage": stream_usage}
        payload = self._get_request_payload(messages, stop=stop, **kwargs)
        # 结构化输出或 Responses 模式没有可确认的 reasoning_content 语义，
        # 保持父类原样，避免 raw 解析破坏这些路径；首包前重试仍然生效。
        if "response_format" in payload or self._use_responses_api(payload):
            async for chunk in self._retry_before_first_chunk(
                lambda: self._parent_stream(
                    messages, stop, run_manager, stream_usage, kwargs
                )
            ):
                yield chunk
            return
        default_chunk_class: type[BaseMessageChunk] = AIMessageChunk
        async for chunk_dict in self._retry_before_first_chunk(
            lambda: self._raw_sse_chunks(payload)
        ):
            generation_chunk = self._convert_chunk_to_generation_chunk(
                chunk_dict,
                default_chunk_class,
                {},
            )
            if generation_chunk is None:
                continue
            default_chunk_class = generation_chunk.message.__class__
            reasoning = _delta_reasoning_content(chunk_dict)
            if reasoning:
                generation_chunk.message.additional_kwargs["reasoning_content"] = reasoning
            if run_manager:
                await run_manager.on_llm_new_token(
                    generation_chunk.text,
                    chunk=generation_chunk,
                    logprobs=(generation_chunk.generation_info or {}).get("logprobs"),
                )
            yield generation_chunk

    def _parent_stream(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None,
        run_manager: AsyncCallbackManagerForLLMRun | None,
        stream_usage: bool | None,
        kwargs: dict[str, Any],
    ) -> AsyncIterator[ChatGenerationChunk]:
        """Responses/结构化路径保持父类实现，仅由首包前重试包装。"""
        return super()._astream(
            messages, stop=stop, run_manager=run_manager,
            stream_usage=stream_usage, **kwargs,
        )

    async def _raw_sse_chunks(
        self,
        payload: dict[str, Any],
    ) -> AsyncIterator[dict[str, Any]]:
        """执行一次 raw SSE 请求；首包前的失败交给重试包装层。"""
        stream = None
        try:
            stream = await self.async_client.create(**payload)
            chunks = _iter_sse_json(stream.response)
            try:
                first_chunk = await _await_first_chunk(
                    chunks, timeout_seconds=FIRST_CHUNK_TIMEOUT_SECONDS
                )
            except StopAsyncIteration:
                # 网关正常结束但一个 chunk 都没给：交给上层按空回答处理。
                return
            yield first_chunk
            async for chunk_dict in chunks:
                yield chunk_dict
        except ProviderFirstChunkTimeout:
            raise
        except openai.BadRequestError as e:
            _handle_openai_bad_request(e)
        except openai.APIError as e:
            _handle_openai_api_error(e)
        finally:
            if stream is not None:
                await stream.close()

    async def _retry_before_first_chunk(
        self,
        open_stream: Callable[[], AsyncIterator[Any]],
    ) -> AsyncIterator[Any]:
        """首包产出前按同一预算重发；一旦向调用方产出就不再重放。

        只有还没吐出任何内容时才允许重发，所以重试不会造成界面重复输出。
        预算用尽时在异常上打 `provider_retry_exhausted` 标记，外层
        executor 据此禁止二次退避，保证总请求数严格等于配置预算。
        """
        policy = self._stream_retry
        attempt = 1
        yielded_any = False
        while True:
            try:
                async for item in open_stream():
                    yielded_any = True
                    yield item
                return
            except Exception as exc:  # noqa: BLE001 - 只有预算与首包状态决定是否重发
                if yielded_any or policy is None:
                    raise
                if policy.should_retry(attempt, exc):
                    delay = max(0.0, policy.retry_delay_seconds(exc, attempt))
                    await asyncio.sleep(delay)
                    attempt += 1
                    continue
                if is_provider_transient(exc):
                    mark_provider_retry_exhausted(exc)
                raise


async def _await_first_chunk(
    chunks: AsyncIterator[dict[str, Any]],
    *,
    timeout_seconds: float,
) -> dict[str, Any]:
    """等待首个 SSE chunk；超时抛出可重试的稳定错误。

    网关常见的行为是连接不断、只发 SSE 注释心跳，此时 httpx 的读超时不会
    触发，Run 会无限等待。这里只看“有没有可解析的 chunk”，把心跳排除在外。
    """
    try:
        return await asyncio.wait_for(anext(chunks), timeout=timeout_seconds)
    except TimeoutError as exc:
        raise ProviderFirstChunkTimeout() from exc


async def _iter_sse_json(response: httpx.Response) -> AsyncIterator[dict[str, Any]]:
    """把 Chat Completions SSE 字节流逐行解析为原始 chunk dict。"""
    buffer = b""
    async for data in response.aiter_bytes():
        buffer += data
        while b"\n" in buffer:
            line, buffer = buffer.split(b"\n", 1)
            line = line.rstrip(b"\r")
            if not line.startswith(b"data:"):
                continue
            payload = line[5:].strip()
            if payload == b"[DONE]":
                return
            if payload:
                yield json.loads(payload)


def _delta_reasoning_content(chunk: Mapping[str, Any]) -> str:
    """从原始 chunk dict 提取 Chat Completions 的 reasoning_content 增量。"""
    try:
        delta = chunk["choices"][0]["delta"]
    except (KeyError, IndexError, TypeError):
        return ""
    value = delta.get("reasoning_content") if isinstance(delta, Mapping) else None
    return value if isinstance(value, str) and value else ""


def resolve_model(model: BaseChatModel) -> BaseChatModel:
    """保持 Agent 工厂接收模型对象的契约。

    v0.1 有意不支持字符串 Provider 解析；唯一模型来源是
    :mod:`harness_agent.config.config` 中的 OpenAI 兼容配置。
    """
    return model
