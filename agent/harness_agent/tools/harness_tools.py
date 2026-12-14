"""Harness 扩展工具注册：将新增工具函数包装为 LangChain BaseTool 并注入 Agent 图。

deepagents 框架仅自动注入 ls/read_file/write_file/edit_file/glob/grep/execute/
write_todos/task 等核心工具。本模块负责将 web_search、web_fetch、lsp、
tool_search、memory_search、memory_save、enter_plan_mode、
exit_plan_mode 等扩展工具包装为 BaseTool 实例，使 Agent 在运行时能实际调用它们。
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from langchain_core.runnables import RunnableConfig
from langchain_core.runnables.config import var_child_runnable_config
from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

from harness_agent.tools.tools_web import web_fetch as _web_fetch_impl
from harness_agent.tools.tools_web import web_search as _web_search_impl
from harness_agent.extensions.mcp import mcp_server_name_of
from harness_agent.tools.tools_intelligence import lsp as _lsp_impl
from harness_agent.tools.tools_intelligence import repair_tool_arguments
from harness_agent.tools.tools_intelligence import tool_search as _tool_search_impl
from harness_agent.tools.tools_intelligence import _MAX_SEARCH_RESULTS
from harness_agent.tools.tools_memory import memory_save as _memory_save_impl
from harness_agent.tools.tools_memory import memory_search as _memory_search_impl
from harness_agent.tools.tools_mode import enter_plan_mode as enter_plan_mode_impl
from harness_agent.tools.tools_mode import exit_plan_mode as exit_plan_mode_impl

logger = logging.getLogger(__name__)


def _tool_input_schema(tool: Any) -> dict[str, object] | None:
    """提取 LangChain BaseTool 的参数 JSON Schema；无法提取时返回 None。

    优先用 Pydantic ``args_schema`` 的完整 schema；退化到 ``tool.args``
    （langchain 只暴露 properties 子集，需包装成完整 JSON Schema）。
    """
    args_schema = getattr(tool, "args_schema", None)
    if args_schema is not None:
        try:
            return args_schema.model_json_schema()
        except (AttributeError, TypeError, ValueError):
            pass
    args = getattr(tool, "args", None)
    if isinstance(args, dict):
        return {"type": "object", "properties": args}
    return None


class _McpInvokeInput(BaseModel):
    tool_name: str = Field(..., description="要调用的延迟工具名称（可从 catalog 或 tool_search 获取）。")
    arguments: dict[str, Any] | None = Field(default=None, description="结构化工具入参字典。")
    arguments_json: str | None = Field(default=None, description="可选的 JSON 对象字符串形式入参。")


class _HistorySearchInput(BaseModel):
    query: str = Field(..., description="要检索的历史关键词、错误码、约束或符号名。")
    limit: int = Field(default=5, ge=1, le=20, description="返回的最相关历史片段条数（1-20）。")


def _resolve_thread_id_from_config(config: Mapping[str, Any] | None) -> str:
    """从 RunnableConfig / ContextVar 提取当前对话所属的 thread_id。"""
    cfg = config or var_child_runnable_config.get() or {}
    if isinstance(cfg, Mapping):
        configurable = cfg.get("configurable")
        if isinstance(configurable, Mapping):
            tid = configurable.get("thread_id")
            if tid:
                return str(tid)
            pregel_rt = configurable.get("__pregel_runtime")
            rt_ctx = getattr(pregel_rt, "context", None)
            ctx_tid = getattr(rt_ctx, "thread_id", None)
            if ctx_tid:
                return str(ctx_tid)
        metadata = cfg.get("metadata")
        if isinstance(metadata, Mapping):
            meta_tid = metadata.get("thread_id")
            if meta_tid:
                return str(meta_tid)
    return ""


def create_harness_tools(
    workspace_root: str,
    *,
    lsp_manager: Any | None = None,
    mcp_tools: Sequence[Any] | None = None,
    deferred_builtin_names: frozenset[str] | None = None,
    mcp_unavailable_servers: Callable[[], Mapping[str, str]] | None = None,
    thread_persistence: Any | None = None,
) -> list[StructuredTool]:
    """创建所有 Harness 扩展工具的 BaseTool 实例列表。

    Args:
        workspace_root: 工作区根目录的绝对路径，用于路径安全校验。
        lsp_manager: Host 注入的 Plugin LSP 管理器（可选）。
        mcp_tools: 已连接 MCP 服务器的 LangChain BaseTool 列表（可选）。
            作为 ``tool_search`` 的候选集，供模型按关键词发现外部工具；
            应传入经能力视图过滤后的可见集合，避免泄露被策略隐藏的工具。
        deferred_builtin_names: 内置低频工具名集合（D8 名单）；命中时这些
            工具也进入 ``tool_search`` 候选（is_mcp=False 走内置权重），
            便于模型在延迟加载模式下发现它们。None 时保持 Phase 1 语义
            （候选仅 MCP 工具）。
        mcp_unavailable_servers: 返回"当前不可用的 MCP 服务器"（``{名字: failed|skipped}``）的
            回调。服务器没连上时它的工具根本不在 ``mcp_tools`` 里，搜索会空手而归；
            ``tool_search`` 在没结果时用它提示模型是服务器不可用而不是工具不存在。
            每次搜索都重新调用，所以服务器状态变化后提示会随之更新；回调抛错
            只丢掉提示，不影响搜索本身。

    Returns:
        可直接传入 create_deep_agent(tools=...) 的工具列表。
    """
    tools: list[StructuredTool] = []

    # --- web_search ---
    async def _web_search(query: str, num_results: int = 5) -> str:
        """执行网络搜索，返回结构化搜索结果。

        Args:
            query: 搜索关键词。
            num_results: 返回结果数量，默认 5，最大 10。
        """
        result = await _web_search_impl(query, num_results)
        return json.dumps(result, ensure_ascii=False)

    tools.append(StructuredTool.from_function(
        coroutine=_web_search,
        name="web_search",
        description="执行网络搜索，返回标题、URL 和摘要的结构化结果列表。",
    ))

    # --- web_fetch ---
    async def _web_fetch(url: str, format: str = "markdown") -> str:
        """获取指定 URL 的网页内容。

        Args:
            url: 目标 URL（必须为 http 或 https）。
            format: 输出格式，可选 text、markdown、html，默认 markdown。
        """
        result = await _web_fetch_impl(url, format)
        return json.dumps(result, ensure_ascii=False)

    tools.append(StructuredTool.from_function(
        coroutine=_web_fetch,
        name="web_fetch",
        description="获取指定 URL 的网页内容，支持 text/markdown/html 格式输出。",
    ))

    # --- lsp ---
    async def _lsp(action: str, file_path: str, line: int | None = None, column: int | None = None) -> str:
        """通过语言服务协议获取代码智能信息。

        Args:
            action: 操作类型，可选 definition、references、diagnostics、hover。
            file_path: 目标文件路径（相对于工作区）。
            line: 行号（从 1 开始），可选。
            column: 列号（从 1 开始），可选。
        """
        result = await _lsp_impl(
            action,
            file_path,
            line,
            column,
            workspace_root,
            manager=lsp_manager,
        )
        return json.dumps(result, ensure_ascii=False)

    tools.append(StructuredTool.from_function(
        coroutine=_lsp,
        name="lsp",
        description="查询代码智能信息：定义跳转(definition)、引用查找(references)、诊断(diagnostics)、悬停信息(hover)。",
    ))

    # --- tool_search ---
    def _tool_search(
        query: str,
        limit: int = _MAX_SEARCH_RESULTS,
        offset: int = 0,
        server: str | None = None,
    ) -> str:
        """搜索可用的 MCP 外部工具，返回工具名/描述/所属服务器与分页信息。

        仅头部强匹配携带参数 schema；其余工具可用 select:<name> 精确查询取回。

        Args:
            query: 搜索关键词，匹配工具名称或描述；select:name1,name2 精确选择。
            limit: 单页返回上限（默认 20）。
            offset: 翻页偏移（默认 0）。
            server: 只搜索该 MCP 服务器的工具（服务器名见结果里的 server 字段）。
        """
        # 把运行时真实 MCP 工具投影为搜索候选：名称、描述、服务器名
        # search_hint 与参数 schema。服务器归属优先读加载时写入的
        # ``_harness_mcp_server_name``（extensions/mcp.py `_mark_mcp_tool`）；
        # 服务器名本身可含下划线且互相为前缀（my / my_server），
        # 切首个下划线前缀会猜错，仅作为未标记工具的退化路径。
        candidates: list[dict[str, object]] = []
        for tool in mcp_tools or ():
            name = str(getattr(tool, "name", ""))
            if not name:
                continue
            owner = mcp_server_name_of(tool)
            candidate: dict[str, object] = {
                "name": name,
                "description": str(getattr(tool, "description", "") or ""),
                "search_hint": owner or name.split("_", 1)[0],
                "is_mcp": True,
                "input_schema": _tool_input_schema(tool),
            }
            if owner:
                candidate["server"] = owner
            candidates.append(candidate)
        # 延迟加载模式（Phase 2）：内置低频工具同样可被发现（is_mcp=False）。
        for tool in deferred_builtin:
            candidates.append({
                "name": tool.name,
                "description": tool.description or "",
                "is_mcp": False,
                "input_schema": _tool_input_schema(tool),
            })
        unavailable: Mapping[str, str] = {}
        if mcp_unavailable_servers is not None:
            try:
                unavailable = dict(mcp_unavailable_servers())
            except Exception:
                # 状态读取失败只影响"提示"，不能让搜索本身失败。
                logger.debug("读取不可用 MCP 服务器列表失败", exc_info=True)
        return json.dumps(
            _tool_search_impl(
                query,
                available_tools=candidates or None,
                limit=limit,
                offset=offset,
                unavailable_servers=unavailable,
                server=server,
            ),
            ensure_ascii=False,
        )

    tools.append(StructuredTool.from_function(
        func=_tool_search,
        name="tool_search",
        description="搜索可用的 MCP 外部工具。支持 select:name1,name2 精确选择，或用关键词模糊搜索工具名称、描述与所属服务器。关键词搜索仅前 5 条强匹配携带参数 schema，其余工具可用 select:<name> 精确查询取回；结果支持 limit/offset 翻页。",
    ))

    # --- memory_save ---
    def _memory_save(key: str, content: str) -> str:
        """保存一条跨会话记忆。

        Args:
            key: 记忆标识符。
            content: 记忆内容。
        """
        result = _memory_save_impl(key, content)
        return json.dumps(result, ensure_ascii=False)

    tools.append(StructuredTool.from_function(
        func=_memory_save,
        name="memory_save",
        description="保存一条跨会话记忆，后续对话可通过 memory_search 检索。",
    ))

    # --- memory_search ---
    def _memory_search(query: str) -> str:
        """搜索已保存的跨会话记忆。

        Args:
            query: 搜索关键词。
        """
        result = _memory_search_impl(query)
        return json.dumps(result, ensure_ascii=False)

    tools.append(StructuredTool.from_function(
        func=_memory_search,
        name="memory_search",
        description="搜索已保存的跨会话记忆，按关键词匹配。",
    ))

    # --- enter_plan_mode ---
    def _enter_plan_mode() -> str:
        """非图执行入口返回手动切换提示；图内由常驻权限门接管。"""
        return json.dumps(enter_plan_mode_impl(), ensure_ascii=False)

    tools.append(StructuredTool.from_function(
        func=_enter_plan_mode,
        name="enter_plan_mode",
        description=(
            "当用户明确要求先规划时，提议在当前 Run 进入计划模式。"
            "调用后必须等待用户批准；不得替用户决定。"
        ),
    ))

    # --- exit_plan_mode ---
    def _exit_plan_mode() -> str:
        """读取会话计划文件并交给用户审批；非计划模式立即错误。"""
        return json.dumps(exit_plan_mode_impl(), ensure_ascii=False)

    tools.append(StructuredTool.from_function(
        func=_exit_plan_mode,
        name="exit_plan_mode",
        description="把已写入的 `/.harness/plan.md` 交给用户审批。调用前必须先用 write_file 写好计划；无参数。",
    ))
    # 延迟加载模式（Phase 2）：按名单收集内置低频工具作为搜索候选。
    deferred_builtin: list[StructuredTool] = []
    if deferred_builtin_names:
        deferred_builtin = [
            tool for tool in tools if tool.name in deferred_builtin_names
        ]

    # --- mcp_invoke: 唯一延迟工具执行网关（保持模型工具声明窗口冻结不变） ---
    invoke_targets: dict[str, Any] = {}
    for builtin_tool in tools:
        if builtin_tool.name not in {"tool_search", "enter_plan_mode", "exit_plan_mode"}:
            invoke_targets[builtin_tool.name] = builtin_tool
    for ext_tool in mcp_tools or ():
        ext_name = str(getattr(ext_tool, "name", "") or "")
        if ext_name:
            invoke_targets[ext_name] = ext_tool

    def _prepare_invoke_payload(
        tool_name: str,
        arguments: dict[str, Any] | None,
        arguments_json: str | None,
    ) -> tuple[Any | None, dict[str, Any] | None, str | None]:
        target = invoke_targets.get(tool_name)
        if target is None:
            return None, None, json.dumps(
                {"error": f"未找到可调用的工具 `{tool_name}`，请先用 tool_search 确认完整工具名。", "tool_name": tool_name},
                ensure_ascii=False,
            )
        parsed_args: dict[str, Any] = {}
        if arguments is not None:
            if not isinstance(arguments, Mapping):
                return None, None, json.dumps({"error": "arguments 必须是对象。", "tool_name": tool_name}, ensure_ascii=False)
            parsed_args = dict(arguments)
        elif arguments_json is not None:
            try:
                loaded = json.loads(arguments_json)
            except ValueError as exc:
                return None, None, json.dumps({"error": f"arguments_json 不是合法 JSON: {exc}", "tool_name": tool_name}, ensure_ascii=False)
            if not isinstance(loaded, dict):
                return None, None, json.dumps({"error": "arguments_json 必须是 JSON 对象。", "tool_name": tool_name}, ensure_ascii=False)
            parsed_args = loaded
        repaired, _ = repair_tool_arguments(_tool_input_schema(target), parsed_args)
        return target, repaired, None

    def _mcp_invoke_sync(
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        arguments_json: str | None = None,
    ) -> str:
        target, repaired, err = _prepare_invoke_payload(tool_name, arguments, arguments_json)
        if err is not None:
            return err
        try:
            result = target.invoke(repaired)
            return result if isinstance(result, str) else json.dumps(result, ensure_ascii=False, default=str)
        except Exception as exc:
            return json.dumps({"error": f"工具执行失败: {exc}", "tool_name": tool_name}, ensure_ascii=False)

    async def _mcp_invoke_async(
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        arguments_json: str | None = None,
    ) -> str:
        target, repaired, err = _prepare_invoke_payload(tool_name, arguments, arguments_json)
        if err is not None:
            return err
        try:
            if hasattr(target, "ainvoke"):
                result = await target.ainvoke(repaired)
            else:
                result = target.invoke(repaired)
            return result if isinstance(result, str) else json.dumps(result, ensure_ascii=False, default=str)
        except Exception as exc:
            return json.dumps({"error": f"工具执行失败: {exc}", "tool_name": tool_name}, ensure_ascii=False)

    tools.append(
        StructuredTool.from_function(
            func=_mcp_invoke_sync,
            coroutine=_mcp_invoke_async,
            name="mcp_invoke",
            description=(
                "调用延迟加载的外部 MCP 工具或低频内置工具。先用 `tool_search` 查得工具名与参数 Schema，"
                "再传入 `tool_name` 与 `arguments`（或 `arguments_json`）执行。"
            ),
            args_schema=_McpInvokeInput,
        )
    )

    # --- history_search: 按当前 Thread 作用域检索已压缩归档的会话历史 ---
    async def _history_search_async(query: str, limit: int = 5) -> str:
        thread_id = _resolve_thread_id_from_config(None)
        if thread_persistence is None or not hasattr(thread_persistence, "search_context_history"):
            return json.dumps(
                {"available": False, "query": query, "results": [], "error": "当前运行环境未挂载会话归档索引。"},
                ensure_ascii=False,
            )
        if not thread_id:
            return json.dumps(
                {"available": False, "query": query, "results": [], "error": "缺少当前对话 thread_id，拒绝检索。"},
                ensure_ascii=False,
            )
        hits = await thread_persistence.search_context_history(
            thread_id, query, limit=max(1, min(int(limit), 20))
        )
        return json.dumps({"available": True, "query": query, "results": hits}, ensure_ascii=False)

    tools.append(
        StructuredTool.from_function(
            coroutine=_history_search_async,
            name="history_search",
            description=(
                "按关键词检索当前对话被上下文压缩归档的历史消息片段（仅限当前对话，支持误差/符号/约束查找）；"
                "命中后可再用 read_file 分页读取对应 /.harness/history/<artifact_id>.md。"
            ),
            args_schema=_HistorySearchInput,
        )
    )

    return tools
