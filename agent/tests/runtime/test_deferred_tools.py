"""DeferredToolMiddleware：双阈值门控与压缩窗口工具绑定冻结测试（P0-1）。"""

from __future__ import annotations

import json
from typing import Sequence

import pytest
from langchain.agents.middleware.types import ModelRequest, ModelResponse, ToolCallRequest
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import StructuredTool

from harness_agent.runtime.deferred_tools import (
    DEFERRED_BUILTIN_TOOL_NAMES,
    MAX_INLINE_EXTENSION_TOOLS,
    MAX_INLINE_EXTENSION_TOOLS_LARGE_WINDOW,
    RESIDENT_TOOL_NAMES,
    DeferredToolMiddleware,
    plan_tool_disclosure,
    resolve_defer_budget_tokens,
    resolve_max_inline_extension_tools,
)
from harness_agent.runtime.run_context import RunContext
from harness_agent.threads.context_lifecycle import (
    ContextAuthority,
    ContextBlock,
    ContextStability,
    RunContextSnapshot,
    _snapshot_id,
    sha256_text,
)
from harness_agent.threads.prefix_window import ThreadPrefixWindowStore
from harness_agent.threads.prompting import canonical_json, normalized_tool_schemas


def _tool(name: str, desc: str | None = None) -> StructuredTool:
    def _impl(x: str = "") -> str:
        return f"{name}:{x}"

    return StructuredTool.from_function(func=_impl, name=name, description=desc or name)


RESIDENT = frozenset({"read_file", "tool_search", "mcp_invoke", "history_search"})
DEFERRED = frozenset({"lsp", "web_search"})
MCP = ("server_a_tool", "server_b_tool")


def _make_request(
    tools: Sequence[object],
    runtime: object = None,
    messages: Sequence[object] = (),
) -> ModelRequest:
    model = GenericFakeChatModel(messages=iter([AIMessage(content="ok")]))
    return ModelRequest(model=model, messages=list(messages), tools=list(tools), runtime=runtime)


def _through_middleware(
    middleware: DeferredToolMiddleware,
    request: ModelRequest,
) -> tuple[list[str], bytes, list[Any]]:
    """执行 wrap_model_call 链，返回绑定工具名、规范化字节与实际消息列表。"""
    captured: dict[str, Any] = {}

    def _handler(req: ModelRequest) -> ModelResponse:
        tools_list = list(req.tools)
        captured["tools"] = [getattr(t, "name", str(t)) for t in tools_list]
        captured["bytes"] = canonical_json(normalized_tool_schemas(tools_list)).encode("utf-8")
        captured["messages"] = list(req.messages)
        return ModelResponse(result=[AIMessage(content="ok")])

    middleware.wrap_model_call(request, _handler)
    return captured["tools"], captured["bytes"], captured["messages"]


def _make_test_snapshot(thread_id: str) -> RunContextSnapshot:
    block = ContextBlock(
        key="core-policy",
        authority=ContextAuthority.CORE_POLICY,
        stability=ContextStability.IMMUTABLE,
        content="test prompt",
    )
    prompt = block.content
    sid = _snapshot_id(
        project_fingerprint="test-proj",
        thread_id=thread_id,
        blocks=(block,),
        system_prompt=prompt,
        skill_snapshot_id=None,
        legacy=False,
    )
    return RunContextSnapshot(
        project_fingerprint="test-proj",
        thread_id=thread_id,
        snapshot_id=sid,
        blocks=(block,),
        system_prompt=prompt,
        system_fingerprint=sha256_text(prompt),
        created_at_ms=1,
    )


def test_force_defer_exposes_only_resident_tools():
    """强制延迟时初始只暴露常驻工具，deferred 内置与 MCP 工具隐藏。"""
    middleware = DeferredToolMiddleware(resident=RESIDENT, force_defer_mcp=True)
    tools = [_tool(n) for n in (*RESIDENT, *DEFERRED, *MCP)]

    visible, _bytes, _msgs = _through_middleware(middleware, _make_request(tools))
    assert sorted(visible) == sorted(RESIDENT)


@pytest.mark.asyncio
async def test_async_wrap_uses_same_visibility():
    """异步模型调用与同步入口使用同一可见集合。"""
    middleware = DeferredToolMiddleware(resident=RESIDENT, force_defer_mcp=True)
    tools = [_tool(n) for n in (*RESIDENT, *DEFERRED, *MCP)]
    captured: dict[str, list[str]] = {}

    async def _handler(req: ModelRequest) -> ModelResponse:
        captured["tools"] = [getattr(t, "name", str(t)) for t in req.tools]
        return ModelResponse(result=[AIMessage(content="ok")])

    await middleware.awrap_model_call(_make_request(tools), _handler)
    assert sorted(captured["tools"]) == sorted(RESIDENT)


def test_tool_search_never_mutates_request_tools_within_window():
    """P0-1a：调用 tool_search 后同一压缩窗口内的绑定工具字节 100% 不变。"""
    prefix_store = ThreadPrefixWindowStore()
    middleware = DeferredToolMiddleware(
        resident=RESIDENT,
        force_defer_mcp=True,
        prefix_window_store=prefix_store,
    )
    context = RunContext(
        thread_id="thread-freeze",
        run_id="run-1",
        approval_mode="auto",
        context_snapshot=_make_test_snapshot("thread-freeze"),
        prefix_window_store=prefix_store,
    )
    runtime = type("Runtime", (), {"context": context})()
    tools = [_tool(n) for n in (*RESIDENT, *DEFERRED, *MCP)]

    v1, b1, _ = _through_middleware(middleware, _make_request(tools, runtime=runtime))

    # 模拟一次返回 reveal=["server_a_tool"] 的 tool_search 调用
    tc_req = ToolCallRequest(
        tool_call={"name": "tool_search", "args": {"query": "select:server_a_tool"}, "id": "tc1"},
        tool=_tool("tool_search"),
        runtime=runtime,
        state={},
    )
    search_json = json.dumps({"results": [{"name": "server_a_tool"}], "mode": "select", "reveal": ["server_a_tool"]})
    middleware.wrap_tool_call(tc_req, lambda r: ToolMessage(content=search_json, tool_call_id="tc1"))

    v2, b2, _ = _through_middleware(middleware, _make_request(tools, runtime=runtime))
    assert v1 == v2
    assert b1 == b2
    assert "server_a_tool" not in v2


def test_dual_threshold_gate_count_and_token_budget():
    """P0-1c：128k 窗口 <=16 且 <=5% (6,400) 内联，>128k 上限 <=32 且 <=10,000；超出任一即全量延迟。"""
    assert MAX_INLINE_EXTENSION_TOOLS == 16
    assert MAX_INLINE_EXTENSION_TOOLS_LARGE_WINDOW == 32
    assert resolve_max_inline_extension_tools(64_000) == 16
    assert resolve_defer_budget_tokens(64_000) == 3_200
    assert resolve_max_inline_extension_tools(128_000) == 16
    assert resolve_defer_budget_tokens(128_000) == 6_400
    assert resolve_max_inline_extension_tools(200_000) == 32
    assert resolve_defer_budget_tokens(200_000) == 10_000

    resident_tools = [_tool(n) for n in RESIDENT]

    # 128k 窗口：16 个精简 MCP 工具全部内联，17 个全部延迟
    mcp_16 = [_tool(f"mcp__srv__op_{i}") for i in range(16)]
    inline_16, deferred_16 = plan_tool_disclosure(
        [*resident_tools, *mcp_16],
        resident=RESIDENT,
        context_window_tokens=128_000,
    )
    assert len(deferred_16) == 0
    assert sum(1 for t in inline_16 if t.name.startswith("mcp__")) == 16

    mcp_17 = [_tool(f"mcp__srv__op_{i}") for i in range(17)]
    inline_17, deferred_17 = plan_tool_disclosure(
        [*resident_tools, *mcp_17],
        resident=RESIDENT,
        context_window_tokens=128_000,
    )
    assert len(deferred_17) == 17
    assert [t.name for t in inline_17] == [t.name for t in resident_tools]

    # >128k 窗口（200k）：放宽至 32 个全部内联，33 个全部延迟
    mcp_32 = [_tool(f"mcp__srv__op_{i}") for i in range(32)]
    inline_32, deferred_32 = plan_tool_disclosure(
        [*resident_tools, *mcp_32],
        resident=RESIDENT,
        context_window_tokens=200_000,
    )
    assert len(deferred_32) == 0
    assert sum(1 for t in inline_32 if t.name.startswith("mcp__")) == 32

    mcp_33 = [_tool(f"mcp__srv__op_{i}") for i in range(33)]
    inline_33, deferred_33 = plan_tool_disclosure(
        [*resident_tools, *mcp_33],
        resident=RESIDENT,
        context_window_tokens=200_000,
    )
    assert len(deferred_33) == 33
    assert [t.name for t in inline_33] == [t.name for t in resident_tools]

    # 数量虽只有 10 个（<=16），但 128k 窗口 5% 预算（6,400 tokens）超限时 -> 全部延迟
    heavy_mcp = [_tool(f"mcp__srv__heavy_{i}", desc="detailed schema description " * 110) for i in range(10)]
    inline_heavy, deferred_heavy = plan_tool_disclosure(
        [*resident_tools, *heavy_mcp],
        resident=RESIDENT,
        context_window_tokens=128_000,
    )
    assert len(deferred_heavy) == 10
    assert [t.name for t in inline_heavy] == [t.name for t in resident_tools]


def test_mid_window_tool_removal_freezes_binding_and_appends_reminder():
    """同窗口内即便有内联 MCP 下线，仍保持 request.tools 不变并改发尾部 <tool-availability-update>。"""
    prefix_store = ThreadPrefixWindowStore()
    middleware = DeferredToolMiddleware(
        resident=RESIDENT,
        context_window_tokens=200_000,
        prefix_window_store=prefix_store,
    )
    context = RunContext(
        thread_id="thread-mid-change",
        run_id="run-1",
        approval_mode="auto",
        context_snapshot=_make_test_snapshot("thread-mid-change"),
        prefix_window_store=prefix_store,
    )
    runtime = type("Runtime", (), {"context": context})()

    t_res = [_tool(n) for n in RESIDENT]
    mcp_a = _tool("mcp__a__ping")
    mcp_b = _tool("mcp__b__ping")

    v1, b1, msgs1 = _through_middleware(
        middleware,
        _make_request([*t_res, mcp_a, mcp_b], runtime=runtime, messages=[HumanMessage(content="hi")]),
    )
    assert "mcp__b__ping" in v1

    # Turn 2: mcp_b 下线
    v2, b2, msgs2 = _through_middleware(
        middleware,
        _make_request([*t_res, mcp_a], runtime=runtime, messages=[HumanMessage(content="next")]),
    )
    assert v2 == v1
    assert b2 == b1
    assert "<tool-availability-update>" in str(msgs2[-1].content)
    assert "mcp__b__ping" in str(msgs2[-1].content)

    # 压缩窗口推进（compaction_checkpoint_id 变化）后重新冻结新视图
    context2 = RunContext(
        thread_id="thread-mid-change",
        run_id="run-2",
        approval_mode="auto",
        context_snapshot=_make_test_snapshot("thread-mid-change"),
        prefix_window_store=prefix_store,
        compaction_checkpoint_id="ckpt-1",
    )
    runtime2 = type("Runtime", (), {"context": context2})()
    v3, _, msgs3 = _through_middleware(
        middleware,
        _make_request([*t_res, mcp_a], runtime=runtime2, messages=[HumanMessage(content="after compact")]),
    )
    assert "mcp__b__ping" not in v3
    assert "<tool-availability-update>" not in str(msgs3[-1].content)


def test_resident_and_deferred_builtin_names_disjoint():
    assert RESIDENT_TOOL_NAMES & DEFERRED_BUILTIN_TOOL_NAMES == frozenset()
    assert "mcp_invoke" in RESIDENT_TOOL_NAMES
    assert "history_search" in RESIDENT_TOOL_NAMES
