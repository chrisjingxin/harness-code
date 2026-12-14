"""延迟工具披露与压缩窗口冻结中间件（P0-1 对齐 MiniMax Code）。

核心设计原则：
1. **双阈值智能门控（Dual Threshold Gate，面向 128k 企业窗口收敛）**：仅对常驻工具
   （文件原语、execute、tool_search、mcp_invoke、history_search 等）与低频内置工具默认区分；
   对于扩展/MCP 工具，当窗口 `<= 128k` 时只有同时满足数量 `<= 16` 且规范化 schema tokens
   `<= min(10,000, 0.05 * window)`（即 `128k` 下最多 `6,400` tokens）才全量内联，更大窗口
   （`> 128k`）上限放宽至 `32` 个且 `<= 10,000` tokens；超出任一阈值或显式强制延迟时，全部收敛
   为延迟目录，由 `tool_search` 发现并经唯一网关 `mcp_invoke` 执行。
2. **压缩窗口内工具列表严格冻结（Never Mutate request.tools on Search）**：同一压缩窗口内
   （`thread_id + compaction_checkpoint_id + model_fingerprint`），模型绑定的工具列表
   100% 字节不变；`tool_search` 不再把搜到的 MCP 工具动态塞入 `request.tools`，彻底消除
   每次 search 带来的全量 Prefix Cache 失效。
3. **窗口内变更走尾部提醒**：若同一窗口内运行期可用工具发生增删或 schema 变化，冻结前序
   绑定列表并把 `<tool-availability-update>` 以 `<system-reminder>` 追加在请求末尾。
"""

from __future__ import annotations

import threading
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any

from langchain.agents.middleware import AgentMiddleware
from langchain.agents.middleware.types import ModelRequest, ModelResponse, ToolCallRequest
from langchain_core.tools import BaseTool

from harness_agent.threads.deferred_store import ThreadDeferredToolStore
from harness_agent.threads.prefix_window import (
    ThreadPrefixWindowStore,
    append_trailing_reminder,
)
from harness_agent.threads.prompting import (
    canonical_json,
    estimate_tokens_cjk,
    normalized_tool_schemas,
    sha256_text,
)
from harness_agent.tools.file_tool_catalog import RESIDENT_FILE_TOOL_NAMES

MAX_INLINE_EXTENSION_TOOLS = 16
"""128k 及以下上下文窗口允许直接内联的扩展/MCP 工具数量上限。"""

MAX_INLINE_EXTENSION_TOOLS_LARGE_WINDOW = 32
"""大于 128k 的上下文窗口允许直接内联的扩展/MCP 工具数量上限。"""

LARGE_CONTEXT_WINDOW_THRESHOLD = 128_000
"""区分中小窗口（<=128k）与大窗口（>128k）的上下文长度分界线。"""

DEFAULT_DEFER_BUDGET_TOKENS = 10_000
"""扩展工具内联的绝对 token 预算上限（适配企业 128k 上下文保护软压缩跑道）。"""

DEFER_WINDOW_RATIO = 0.05
"""扩展工具内联允许占用的上下文窗口比例上限（128k 下即 6,400 tokens）。"""

# D8 常驻名单：文件/执行原语 + 交互 + 模式切换 + 发现与唯一网关/归档检索入口。
RESIDENT_TOOL_NAMES: frozenset[str] = frozenset({
    *RESIDENT_FILE_TOOL_NAMES,
    "execute",
    "write_todos",
    "task",
    "ask_user",
    "enter_plan_mode",
    "exit_plan_mode",
    "tool_search",
    "mcp_invoke",
    "history_search",
    "codebase_explore",
})

# D8 deferred 名单：低频/场景特定内置工具，经 tool_search 发现后通过 mcp_invoke 调用。
DEFERRED_BUILTIN_TOOL_NAMES: frozenset[str] = frozenset({
    "lsp",
    "web_search",
    "web_fetch",
    "memory_save",
    "memory_search",
})


def _tool_name(tool: object) -> str:
    """兼容 BaseTool 与 dict schema 提取工具名称。"""
    if isinstance(tool, Mapping):
        return str(tool.get("name", ""))
    return str(getattr(tool, "name", ""))


def _tool_signature(tool: object) -> str:
    """对单个工具的规范化 schema 计算确定性摘要，用于检测窗口内变更。"""
    return sha256_text(canonical_json(normalized_tool_schemas([tool])))


def resolve_max_inline_extension_tools(context_window_tokens: int) -> int:
    """按窗口大小决定扩展/MCP 工具直接内联的个数上限（<=128k 为 16 个，>128k 为 32 个）。"""
    safe_window = max(1, int(context_window_tokens))
    if safe_window <= LARGE_CONTEXT_WINDOW_THRESHOLD:
        return MAX_INLINE_EXTENSION_TOOLS
    return MAX_INLINE_EXTENSION_TOOLS_LARGE_WINDOW


def resolve_defer_budget_tokens(context_window_tokens: int) -> int:
    """计算扩展工具直接内联允许消耗的最大 schema token 数（min(10,000, 5% * 窗口)）。"""
    safe_window = max(1, int(context_window_tokens))
    return min(DEFAULT_DEFER_BUDGET_TOKENS, max(1, int(safe_window * DEFER_WINDOW_RATIO)))


def plan_tool_disclosure(
    tools: Sequence[Any],
    *,
    resident: frozenset[str] = RESIDENT_TOOL_NAMES,
    deferred_builtin: frozenset[str] = DEFERRED_BUILTIN_TOOL_NAMES,
    context_window_tokens: int = 128_000,
    force_defer_mcp: bool = False,
) -> tuple[list[Any], list[Any]]:
    """把工具列表拆分为 `(内联直接绑定, 延迟仅通过 catalog/tool_search 暴露)` 两组。

    - 常驻工具始终内联；
    - 低频内置工具（`deferred_builtin`）始终延迟（经 `tool_search` + `mcp_invoke` 使用）；
    - 其余扩展/MCP 工具全有或全无（all-or-nothing）地通过窗口自适应双阈值门控：
      当 `force_defer_mcp=False` 且扩展工具数 `<= resolve_max_inline_extension_tools(window)`
      且规范化 schema tokens `<= min(10,000, 0.05 * window)` 时全部内联，否则全部延迟。
    """
    valid = [tool for tool in tools if _tool_name(tool)]
    resident_names: set[str] = set()
    extension_tools: list[Any] = []
    for tool in valid:
        name = _tool_name(tool)
        if name in resident:
            resident_names.add(name)
        elif name in deferred_builtin:
            continue
        else:
            extension_tools.append(tool)

    inline_ext = False
    if extension_tools and not force_defer_mcp:
        max_inline_count = resolve_max_inline_extension_tools(context_window_tokens)
        budget = resolve_defer_budget_tokens(context_window_tokens)
        ext_schema_json = canonical_json(normalized_tool_schemas(extension_tools))
        ext_tokens = estimate_tokens_cjk(ext_schema_json)
        if len(extension_tools) <= max_inline_count and ext_tokens <= budget:
            inline_ext = True

    inline_names = set(resident_names)
    if inline_ext:
        inline_names.update(_tool_name(tool) for tool in extension_tools)

    inline_tools = [tool for tool in valid if _tool_name(tool) in inline_names]
    deferred_tools = [tool for tool in valid if _tool_name(tool) not in inline_names]
    return inline_tools, deferred_tools


class DeferredToolMiddleware(AgentMiddleware):
    """基于双阈值与压缩窗口冻结的延迟工具中间件。

    同一个压缩窗口内始终返回字节级一致的 `request.tools`，不再因调用 `tool_search`
    往 `request.tools` 动态追加工具 schema，确保 KV Prefix Cache 零失效。
    """

    def __init__(
        self,
        *,
        resident: frozenset[str] = RESIDENT_TOOL_NAMES,
        deferred_builtin: frozenset[str] = DEFERRED_BUILTIN_TOOL_NAMES,
        fallback_store: ThreadDeferredToolStore | None = None,
        context_window_tokens: int = 128_000,
        force_defer_mcp: bool = False,
        prefix_window_store: ThreadPrefixWindowStore | None = None,
    ) -> None:
        super().__init__()
        self._resident = resident
        self._deferred_builtin = deferred_builtin
        self._fallback_store = fallback_store or ThreadDeferredToolStore()
        self._context_window_tokens = max(1, int(context_window_tokens))
        self._force_defer_mcp = bool(force_defer_mcp)
        self._prefix_window_store = prefix_window_store or ThreadPrefixWindowStore()
        self._frozen_lock = threading.Lock()
        self._frozen_tool_objects: dict[tuple[str, str | None, str], dict[str, Any]] = {}

    def _resolve_store_and_thread(self, runtime: object) -> tuple[ThreadDeferredToolStore, str]:
        """解析当前 Thread 的 deferred store 与 thread_id（保持只读诊断兼容）。"""
        context = getattr(runtime, "context", None)
        if context is not None:
            thread_id = str(getattr(context, "thread_id", "") or "")
            store = getattr(context, "deferred_tool_store", None)
            if isinstance(store, ThreadDeferredToolStore):
                return store, thread_id
            return self._fallback_store, thread_id

        exec_info = getattr(runtime, "execution_info", None)
        if exec_info is not None:
            exec_tid = getattr(exec_info, "thread_id", None)
            if exec_tid is not None and str(exec_tid):
                return self._fallback_store, str(exec_tid)

        config = getattr(runtime, "config", {})
        if isinstance(config, dict):
            configurable = config.get("configurable")
            if isinstance(configurable, dict):
                configured_thread = configurable.get("thread_id")
                if configured_thread is not None and str(configured_thread):
                    return self._fallback_store, str(configured_thread)
            metadata = config.get("metadata")
            if isinstance(metadata, dict):
                meta_thread = metadata.get("thread_id")
                if meta_thread is not None and str(meta_thread):
                    return self._fallback_store, str(meta_thread)

        return self._fallback_store, ""

    def _resolve_window_context(
        self, runtime: object
    ) -> tuple[ThreadPrefixWindowStore, str, str | None, str]:
        """解析前缀窗口存储、thread_id、checkpoint_id 与模型指纹。"""
        _, thread_id = self._resolve_store_and_thread(runtime)
        context = getattr(runtime, "context", None)
        store = (
            getattr(context, "prefix_window_store", None)
            if context is not None
            else None
        )
        prefix_store = (
            store
            if isinstance(store, ThreadPrefixWindowStore)
            else self._prefix_window_store
        )
        checkpoint_raw = (
            getattr(context, "compaction_checkpoint_id", None)
            if context is not None
            else None
        )
        checkpoint_id = str(checkpoint_raw) if checkpoint_raw else None
        binding = getattr(context, "execution_binding", None) if context is not None else None
        model_fp = str(
            (getattr(context, "model_fingerprint", None) if context is not None else None)
            or (getattr(binding, "model_fingerprint", None) if binding is not None else None)
            or "default"
        )
        return prefix_store, thread_id, checkpoint_id, model_fp

    def _prepare_request(self, request: ModelRequest) -> ModelRequest:
        """规划内联/延迟集合，按压缩窗口冻结绑定工具，并注入必要的尾部变更提醒。"""
        raw_tools = [
            tool
            for tool in (request.tools or ())
            if isinstance(tool, (BaseTool, Mapping)) and _tool_name(tool)
        ]
        inline_tools, deferred_tools = plan_tool_disclosure(
            raw_tools,
            resident=self._resident,
            deferred_builtin=self._deferred_builtin,
            context_window_tokens=self._context_window_tokens,
            force_defer_mcp=self._force_defer_mcp,
        )
        prefix_store, thread_id, checkpoint_id, model_fp = self._resolve_window_context(
            request.runtime
        )
        current_by_name = {_tool_name(tool): tool for tool in raw_tools}
        current_sigs = {name: _tool_signature(tool) for name, tool in current_by_name.items()}
        deferred_sigs = {
            _tool_name(tool): _tool_signature(tool)
            for tool in deferred_tools
        }
        planned_inline_names = [_tool_name(tool) for tool in inline_tools]

        frozen_names, reminder = prefix_store.resolve_tool_window(
            thread_id=thread_id,
            checkpoint_id=checkpoint_id,
            model_fingerprint=model_fp,
            planned_inline_names=planned_inline_names,
            current_tool_signatures=current_sigs,
            deferred_signatures=deferred_sigs,
        )

        # 保存窗口基线内联工具对象：即使窗口中途有工具下线，也维持 request.tools
        # 字节不变，改由尾部 `<tool-availability-update>` 提醒模型不要调用已下线工具。
        cache_key = (thread_id, checkpoint_id, model_fp)
        with self._frozen_lock:
            baseline_map = self._frozen_tool_objects.get(cache_key)
            if baseline_map is None:
                baseline_map = {
                    name: current_by_name[name]
                    for name in frozen_names
                    if name in current_by_name
                }
                if len(self._frozen_tool_objects) > prefix_store.max_threads * 2:
                    self._frozen_tool_objects.clear()
                self._frozen_tool_objects[cache_key] = baseline_map
            final_tools = [
                baseline_map[name] if name in baseline_map else current_by_name[name]
                for name in frozen_names
                if name in baseline_map or name in current_by_name
            ]

        if reminder:
            updated_messages = append_trailing_reminder(request.messages, reminder)
            return request.override(tools=final_tools, messages=updated_messages)
        return request.override(tools=final_tools)

    def wrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], ModelResponse],
    ) -> ModelResponse:
        """同步模型调用只暴露当前窗口冻结的常驻（及小规模内联）工具。"""
        return handler(self._prepare_request(request))

    async def awrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], Awaitable[ModelResponse]],
    ) -> ModelResponse:
        """异步模型调用复用同一窗口冻结逻辑。"""
        return await handler(self._prepare_request(request))

    def wrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Any],
    ) -> Any:
        """不再在 tool_search 后修改 request.tools，直接透传执行。"""
        return handler(request)

    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[Any]],
    ) -> Any:
        """不再在 tool_search 后修改 request.tools，直接透传执行。"""
        return await handler(request)
