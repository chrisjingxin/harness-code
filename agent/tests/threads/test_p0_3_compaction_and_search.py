"""P0-3 测试：作用域隔离历史检索、约束账本跨压缩保留与 0.60 软线异步后台压缩。"""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace
from typing import Any

import pytest
from langchain.agents.middleware.types import ModelResponse
from langchain_core.messages import AIMessage, HumanMessage

from harness_agent.runtime.execution_binding import (
    RunExecutionBinding,
    SafeModelProfile,
    SelectionOrigin,
    ThreadExecutionSelection,
)
from harness_agent.threads.context_compaction import (
    CompressionRequest,
    CompressionResult,
    ContextCompactor,
)
from harness_agent.threads.context_lifecycle import (
    ContextAuthority,
    ContextBlock,
    ContextStability,
    RunContextSnapshot,
    _snapshot_id,
    sha256_text,
)
from harness_agent.threads.context_projection import ContextProjector
from harness_agent.threads.context_window import ContextWindowMiddleware, _ReadyCompaction
from harness_agent.threads.prefix_window import ThreadPrefixWindowStore
from harness_agent.threads.prompting import estimate_tokens_cjk
from harness_agent.threads.runtime_state import (
    ConstraintLedgerEntry,
    RuntimeStateSnapshot,
    extract_user_constraints,
    merge_ledger_delta,
    render_active_constraints,
)
from harness_agent.threads.thread_persistence import (
    AcceptRun,
    ThreadPersistence,
    TranscriptAppend,
)
from harness_agent.threads.virtual_files import HarnessVirtualBackend
from harness_agent.tools.harness_tools import create_harness_tools


def _model_prof(window: int = 16_000) -> SafeModelProfile:
    return SafeModelProfile(
        profile_id="p0-3-test",
        model="gpt-4o",
        provider_label="openai",
        context_window_tokens=window,
        capabilities=("tools",),
        is_default=True,
        available=True,
        unavailable_reason=None,
        source="config",
    )


async def _seed_thread(persistence: ThreadPersistence, thread_id: str, init_text: str) -> None:
    binding = RunExecutionBinding(
        thread_id=thread_id,
        run_id="run-0",
        requested_selection=ThreadExecutionSelection(root_model_profile_id="p0-3-test"),
        actual_primary=_model_prof(),
        selection_origin=SelectionOrigin.REQUEST,
        runtime_profile_id="prof-1",
        created_at_ms=int(time.time() * 1000),
    )
    await persistence.accept_run(AcceptRun(message=init_text, binding=binding))


def _make_req(messages: list[Any], *, runtime: Any) -> SimpleNamespace:
    t: list[Any] = []
    m = list(messages)

    def _override(**kw: Any) -> SimpleNamespace:
        return SimpleNamespace(
            tools=kw.get("tools", t),
            messages=kw.get("messages", m),
            system_message=kw.get("system_message", None),
            runtime=kw.get("runtime", runtime),
            override=_override,
        )

    return SimpleNamespace(
        tools=t,
        messages=m,
        system_message=None,
        runtime=runtime,
        override=_override,
    )


def test_constraint_ledger_extraction_merge_and_budget() -> None:
    """约束账本能提取中英强约束，幂等合并并在 <=500 token 预算内截断渲染。"""
    msgs = [
        HumanMessage(content="CONSTRAINT_TOKEN: 绝对不要修改支付模块的数据库表结构，且必须使用 v2 鉴权接口。"),
        AIMessage(content="收到"),
        HumanMessage(content="<working_state_ledger>\n- [abc] 旧摘要里不应该重复抓取\n</working_state_ledger>"),
        HumanMessage(content="请顺便注意：MUST NOT drop audit columns in billing ledger."),
    ]
    extracted = extract_user_constraints(msgs)
    assert len(extracted) == 2
    assert any("绝对不要修改支付模块的数据库表结构" in e.text for e in extracted)
    assert any("MUST NOT drop audit columns" in e.text for e in extracted)

    many = [ConstraintLedgerEntry(entry_id=f"c{i:02d}", text=f"禁止改动第 {i} 号核心接口规范。" * 4) for i in range(20)]
    merged = merge_ledger_delta(extracted, many)
    rendered = render_active_constraints(merged, max_tokens=500)
    assert rendered.startswith("<working_state_ledger>")
    assert estimate_tokens_cjk(rendered) <= 500

    restored = RuntimeStateSnapshot.from_record(RuntimeStateSnapshot(constraints=extracted).record())
    assert restored.constraints == extracted


@pytest.mark.asyncio
async def test_constraint_ledger_survives_two_lossy_compactions(tmp_path) -> None:
    """即使摘要模型连续两次完全遗漏约束，账本仍保证约束跨两轮压缩保留。"""
    ws = tmp_path / "ws"
    home = tmp_path / "home"
    ws.mkdir()
    home.mkdir()
    persistence = await ThreadPersistence.open(project=ws, home=home)
    try:
        tid = "t-ledger-2x"
        await _seed_thread(persistence, tid, "CONSTRAINT_TOKEN: 绝对不要修改支付模块的数据库表结构。")

        class LossyModel:
            async def ainvoke(self, prompt_messages: Any, config: Any = None) -> AIMessage:
                return AIMessage(content="通用进展摘要：已完成模块排查，继续后续开发。")

        msgs1 = [
            HumanMessage(content="CONSTRAINT_TOKEN: 绝对不要修改支付模块的数据库表结构。"),
            AIMessage(content="确认收到。" + ("详细记录 " * 900)),
            HumanMessage(content="第二段日志分析。" + ("详细记录 " * 900)),
            AIMessage(content="第二段分析结论。" + ("详细记录 " * 900)),
            HumanMessage(content="总结第一步。"),
        ]
        for idx, msg in enumerate(msgs1[1:], start=1):
            await persistence.append_transcript(
                TranscriptAppend(
                    thread_id=tid,
                    record_id=f"r1-{idx}",
                    run_id=f"run-{idx}",
                    kind="user" if isinstance(msg, HumanMessage) else "assistant",
                    content=str(msg.content),
                )
            )
        mw = ContextWindowMiddleware(
            LossyModel(),
            context_window_tokens=16_000,
            thread_persistence=persistence,
            async_compaction=False,
        )
        proj1: list[Any] = []

        async def _h1(req: Any) -> ModelResponse:
            proj1[:] = list(req.messages)
            return ModelResponse(result=[AIMessage(content="ok1")])

        await mw.awrap_model_call(
            _make_req(msgs1, runtime=SimpleNamespace(config={"configurable": {"thread_id": tid}})),
            _h1,
        )
        assert any("绝对不要修改支付模块的数据库表结构" in str(m.content) for m in proj1)

        msgs2 = [
            *proj1,
            AIMessage(content="ok1"),
            HumanMessage(content="二轮压测结果。" + ("二轮填充 " * 1400)),
            AIMessage(content="二轮处理完成。" + ("二轮填充 " * 1400)),
            HumanMessage(content="开始最终修改。"),
        ]
        for idx, msg in enumerate(msgs2[-3:], start=50):
            await persistence.append_transcript(
                TranscriptAppend(
                    thread_id=tid,
                    record_id=f"r2-{idx}",
                    run_id=f"run-{idx}",
                    kind="user" if isinstance(msg, HumanMessage) else "assistant",
                    content=str(msg.content),
                )
            )
        proj2: list[Any] = []

        async def _h2(req: Any) -> ModelResponse:
            proj2[:] = list(req.messages)
            return ModelResponse(result=[AIMessage(content="ok2")])

        await mw.awrap_model_call(
            _make_req(msgs2, runtime=SimpleNamespace(config={"configurable": {"thread_id": tid}})),
            _h2,
        )
        assert len(proj2) < len(msgs2)
        assert any("绝对不要修改支付模块的数据库表结构" in str(m.content) for m in proj2)
        state = await persistence.load_context_state(tid)
        assert state.runtime_state is not None
        assert len(state.runtime_state.constraints) >= 1
    finally:
        await persistence.close()


@pytest.mark.asyncio
async def test_history_search_scoped_recall_and_virtual_ls_still_blocked(tmp_path) -> None:
    """history_search 工具仅召回当前 Thread 归档事实，不泄露兄弟 Thread，且 ls/glob/grep 保持禁用。"""
    ws = tmp_path / "ws"
    home = tmp_path / "home"
    ws.mkdir()
    home.mkdir()
    persistence = await ThreadPersistence.open(project=ws, home=home)
    try:
        tid_a = "t-hist-a"
        tid_b = "t-hist-b"
        await _seed_thread(persistence, tid_a, "开始线程 A")
        await _seed_thread(persistence, tid_b, "开始线程 B")

        msgs_a = [
            HumanMessage(content="问题1"),
            AIMessage(content="支付网关错误码 PAY_GATEWAY_TIMEOUT_4500 超时 4500ms。" + ("填充详情数据内容 " * 900)),
            HumanMessage(content="问题2"),
            AIMessage(content="Redis 锁前缀 lock:settlement:v3。" + ("填充详情数据内容 " * 900)),
            HumanMessage(content="问题3"),
        ]
        for idx, msg in enumerate(msgs_a[1:], start=1):
            await persistence.append_transcript(
                TranscriptAppend(
                    thread_id=tid_a,
                    record_id=f"ha-{idx}",
                    run_id=f"ra-{idx}",
                    kind="user" if isinstance(msg, HumanMessage) else "assistant",
                    content=str(msg.content),
                )
            )

        class OKModel:
            async def ainvoke(self, prompt_messages: Any, config: Any = None) -> AIMessage:
                return AIMessage(content="简短摘要。")

        mw = ContextWindowMiddleware(OKModel(), context_window_tokens=16_000, thread_persistence=persistence, async_compaction=False)

        async def _h_hist(req: Any) -> ModelResponse:
            return ModelResponse(result=[AIMessage(content="done")])

        await mw.awrap_model_call(
            _make_req(msgs_a, runtime=SimpleNamespace(config={"configurable": {"thread_id": tid_a}})),
            _h_hist,
        )

        # 通过 history_search 工具验证召回与隔离
        tools = create_harness_tools(str(ws), thread_persistence=persistence)
        hs_tool = next(t for t in tools if t.name == "history_search")
        res_a = json.loads(
            await hs_tool.ainvoke(
                {"query": "PAY_GATEWAY_TIMEOUT_4500", "limit": 5},
                config={"configurable": {"thread_id": tid_a}},
            )
        )
        assert res_a["available"] is True
        assert any("PAY_GATEWAY_TIMEOUT_4500" in item["snippet"] for item in res_a["results"])

        res_b = json.loads(
            await hs_tool.ainvoke(
                {"query": "PAY_GATEWAY_TIMEOUT_4500", "limit": 5},
                config={"configurable": {"thread_id": tid_b}},
            )
        )
        assert res_b["results"] == []

        vb = HarnessVirtualBackend(registry=None, thread_id=tid_a, thread_persistence=persistence)
        assert (await vb.als("/.harness/history")).error is not None
        assert (await vb.aglob("*", "/.harness/history")).matches == []
        assert (await vb.agrep("PAY_GATEWAY_TIMEOUT_4500", path="/.harness/history")).matches == []
    finally:
        await persistence.close()


@pytest.mark.asyncio
async def test_soft_line_async_compaction_non_blocking_turn_n_and_adopt_next_turn(tmp_path) -> None:
    """0.60~0.90 软线触发非阻塞后台压缩（Turn N ~0ms 等待），Turn N+1 即刻切入并刷新前缀窗口。"""
    ws = tmp_path / "ws"
    home = tmp_path / "home"
    ws.mkdir()
    home.mkdir()
    persistence = await ThreadPersistence.open(project=ws, home=home)
    try:
        tid = "t-async-soft"
        await _seed_thread(persistence, tid, "初始消息")
        msgs = [
            HumanMessage(content="背景上下文说明 " * 400),
            AIMessage(content="初步分析报告 " * 400),
            HumanMessage(content="详细日志输出 " * 400),
            AIMessage(content="分析详情内容 " * 400),
            HumanMessage(content="下一步计划"),
        ]
        for idx, msg in enumerate(msgs[1:], start=1):
            await persistence.append_transcript(
                TranscriptAppend(
                    thread_id=tid,
                    record_id=f"as-{idx}",
                    run_id=f"ras-{idx}",
                    kind="user" if isinstance(msg, HumanMessage) else "assistant",
                    content=str(msg.content),
                )
            )

        summary_started = asyncio.Event()
        summary_release = asyncio.Event()

        class ControlledSummaryModel:
            async def ainvoke(self, prompt_messages: Any, config: Any = None) -> AIMessage:
                summary_started.set()
                await summary_release.wait()
                return AIMessage(content="后台压缩完成摘要：已归档前序背景。")

        prefix_store = ThreadPrefixWindowStore()
        block = ContextBlock(
            key="core",
            authority=ContextAuthority.CORE_POLICY,
            stability=ContextStability.IMMUTABLE,
            content="prompt",
        )
        snap = RunContextSnapshot(
            project_fingerprint="p",
            thread_id=tid,
            snapshot_id=_snapshot_id(project_fingerprint="p", thread_id=tid, blocks=(block,), system_prompt="prompt", skill_snapshot_id=None, legacy=False),
            blocks=(block,),
            system_prompt="prompt",
            system_fingerprint=sha256_text("prompt"),
            created_at_ms=1,
        )
        # 种子冻结一个前缀窗口，确认后台压缩完成后会 invalidate
        prefix_store.resolve_tool_window(
            thread_id=tid,
            checkpoint_id=None,
            model_fingerprint="m1",
            planned_inline_names=["read_file"],
            current_tool_signatures={"read_file": "sig1"},
            deferred_signatures={},
        )
        assert tid in prefix_store._tool_windows  # noqa: SLF001

        mw = ContextWindowMiddleware(
            ControlledSummaryModel(),
            context_window_tokens=16_000,
            thread_persistence=persistence,
            prefix_window_store=prefix_store,
        )
        turn_n_msgs: list[Any] = []
        rt = SimpleNamespace(
            config={"configurable": {"thread_id": tid}},
            context=SimpleNamespace(thread_id=tid, prefix_window_store=prefix_store, context_snapshot=snap),
        )

        async def _h_n(req: Any) -> ModelResponse:
            turn_n_msgs[:] = list(req.messages)
            return ModelResponse(result=[AIMessage(content="turn-n-ok")])

        # Turn N 不得被未放行的 summary_release 阻塞
        await asyncio.wait_for(mw.awrap_model_call(_make_req(msgs, runtime=rt), _h_n), timeout=0.5)
        assert len(turn_n_msgs) == len(msgs)
        await asyncio.wait_for(summary_started.wait(), timeout=0.5)

        # 放行后台摘要并等待后台 Task 完成
        summary_release.set()
        for _ in range(50):
            if tid in mw._ready_compactions:  # noqa: SLF001
                break
            await asyncio.sleep(0.01)
        assert tid in mw._ready_compactions  # noqa: SLF001
        assert tid not in prefix_store._tool_windows  # noqa: SLF001

        # Turn N+1 立即无损切入压缩后投影 + 保留 Turn N 产出的最新消息尾
        turn_n1_msgs: list[Any] = []

        async def _h_n1(req: Any) -> ModelResponse:
            turn_n1_msgs[:] = list(req.messages)
            return ModelResponse(result=[AIMessage(content="turn-n1-ok")])

        msgs_n1 = [*msgs, AIMessage(content="turn-n-ok"), HumanMessage(content="继续汇报")]
        await mw.awrap_model_call(_make_req(msgs_n1, runtime=rt), _h_n1)
        assert len(turn_n1_msgs) < len(msgs_n1)
        assert turn_n1_msgs[-1].content == "继续汇报"
        assert turn_n1_msgs[-2].content == "turn-n-ok"
        assert any("<harness_context_summary>" in str(m.content) for m in turn_n1_msgs)
        await mw.aclose()
    finally:
        await persistence.close()


@pytest.mark.asyncio
async def test_soft_async_compaction_never_drops_next_turn_after_projector_sync(tmp_path) -> None:
    """跨轮次启动时 ContextProjector 已从 SQLite 载入新 checkpoint，不得用旧下标覆盖新消息。"""
    ws = tmp_path / "ws"
    home = tmp_path / "home"
    ws.mkdir()
    home.mkdir()
    persistence = await ThreadPersistence.open(project=ws, home=home)
    try:
        tid = "t-async-cross-turn"
        await _seed_thread(persistence, tid, "背景上下文说明 " * 400)
        msgs = [
            HumanMessage(content="背景上下文说明 " * 400),
            AIMessage(content="初步分析报告 " * 400),
            HumanMessage(content="详细日志输出 " * 400),
            AIMessage(content="分析详情内容 " * 400),
            HumanMessage(content="第 N 轮原始问题"),
        ]
        for idx, msg in enumerate(msgs[1:], start=1):
            await persistence.append_transcript(
                TranscriptAppend(
                    thread_id=tid,
                    record_id=f"ct-{idx}",
                    run_id=f"rct-{idx}",
                    kind="user" if isinstance(msg, HumanMessage) else "assistant",
                    content=str(msg.content),
                )
            )

        summary_done = asyncio.Event()

        class FastSummaryModel:
            async def ainvoke(self, prompt_messages: Any, config: Any = None) -> AIMessage:
                summary_done.set()
                return AIMessage(content="后台压缩完成摘要：前序背景已归档。")

        mw = ContextWindowMiddleware(
            FastSummaryModel(),
            context_window_tokens=16_000,
            thread_persistence=persistence,
        )
        rt = SimpleNamespace(
            config={"configurable": {"thread_id": tid}},
            context=SimpleNamespace(thread_id=tid),
        )

        async def _h_n(req: Any) -> ModelResponse:
            return ModelResponse(result=[AIMessage(content="第 N 轮助手回复")])

        # Turn N 触发后台软线压缩（baseline_len = 5）
        await mw.awrap_model_call(_make_req(msgs, runtime=rt), _h_n)
        await asyncio.wait_for(summary_done.wait(), timeout=1.0)
        for _ in range(50):
            if tid in mw._ready_compactions:  # noqa: SLF001
                break
            await asyncio.sleep(0.01)
        assert tid in mw._ready_compactions  # noqa: SLF001

        # 模拟 Turn N 落盘回答 + Turn N+1 新问题入库，再经 ContextProjector 载入（如同 agent_host.sync_cache）
        await persistence.append_transcript(
            TranscriptAppend(
                thread_id=tid,
                record_id="ct-turn-n-reply",
                run_id="rct-4",
                kind="assistant",
                content="第 N 轮助手回复",
            )
        )
        await persistence.append_transcript(
            TranscriptAppend(
                thread_id=tid,
                record_id="ct-turn-n1-user",
                run_id="rct-5",
                kind="user",
                content="第 N+1 轮全新问题：修改按钮颜色",
            )
        )
        projected = await ContextProjector(persistence).project(tid)
        assert any("<harness_context_summary>" in str(m.content) for m in projected.messages)
        # 故意不先调 settle，直接验证 middleware 自身的前缀指纹守卫也能 fail-closed 保护新消息
        seen_turn_n1: list[Any] = []

        async def _h_n1(req: Any) -> ModelResponse:
            seen_turn_n1[:] = list(req.messages)
            return ModelResponse(result=[AIMessage(content="turn-n1-ok")])

        await mw.awrap_model_call(_make_req(list(projected.messages), runtime=rt), _h_n1)
        assert seen_turn_n1[-2].content == "第 N 轮助手回复"
        assert seen_turn_n1[-1].content == "第 N+1 轮全新问题：修改按钮颜色"
        assert any("<harness_context_summary>" in str(m.content) for m in seen_turn_n1)
        assert tid not in mw._ready_compactions  # noqa: SLF001

        # 再验证即使新轮次投影长度 >= baseline_len，前缀不一致时也绝不会按旧下标错切
        mw._ready_compactions[tid] = _ReadyCompaction(  # noqa: SLF001
            result=CompressionResult(
                outcome="compressed",
                trigger="auto",
                action="auto_full",
                projected_messages=(HumanMessage(content="stale-summary"),),
                estimated_tokens=10,
                input_cap_tokens=10_000,
            ),
            baseline_len=2,
            baseline_digest="0" * 64,
        )
        seen_turn_n2: list[Any] = []

        async def _h_n2(req: Any) -> ModelResponse:
            seen_turn_n2[:] = list(req.messages)
            return ModelResponse(result=[AIMessage(content="turn-n2-ok")])

        await mw.awrap_model_call(_make_req(list(projected.messages), runtime=rt), _h_n2)
        assert seen_turn_n2[-1].content == "第 N+1 轮全新问题：修改按钮颜色"
        assert all(m.content != "stale-summary" for m in seen_turn_n2)
        await mw.aclose()
    finally:
        await persistence.close()


@pytest.mark.asyncio
async def test_settle_thread_background_compaction_cancels_inflight_and_clears_ready(tmp_path) -> None:
    """轮次边界或引擎关闭时 settle/aclose 必须取消运行中的后台压缩并清空待接管项。"""
    ws = tmp_path / "ws"
    home = tmp_path / "home"
    ws.mkdir()
    home.mkdir()
    persistence = await ThreadPersistence.open(project=ws, home=home)
    try:
        tid = "t-async-settle"
        await _seed_thread(persistence, tid, "背景上下文说明 " * 400)
        msgs = [
            HumanMessage(content="背景上下文说明 " * 400),
            AIMessage(content="初步分析报告 " * 400),
            HumanMessage(content="详细日志输出 " * 400),
            AIMessage(content="分析详情内容 " * 400),
            HumanMessage(content="下一步计划"),
        ]
        for idx, msg in enumerate(msgs[1:], start=1):
            await persistence.append_transcript(
                TranscriptAppend(
                    thread_id=tid,
                    record_id=f"st-{idx}",
                    run_id=f"rst-{idx}",
                    kind="user" if isinstance(msg, HumanMessage) else "assistant",
                    content=str(msg.content),
                )
            )

        summary_started = asyncio.Event()
        summary_never = asyncio.Event()

        class BlockingSummaryModel:
            async def ainvoke(self, prompt_messages: Any, config: Any = None) -> AIMessage:
                summary_started.set()
                await summary_never.wait()
                return AIMessage(content="unreachable")

        mw = ContextWindowMiddleware(
            BlockingSummaryModel(),
            context_window_tokens=16_000,
            thread_persistence=persistence,
        )
        rt = SimpleNamespace(
            config={"configurable": {"thread_id": tid}},
            context=SimpleNamespace(thread_id=tid),
        )

        async def _h(req: Any) -> ModelResponse:
            return ModelResponse(result=[AIMessage(content="ok")])

        await mw.awrap_model_call(_make_req(msgs, runtime=rt), _h)
        await asyncio.wait_for(summary_started.wait(), timeout=1.0)
        assert tid in mw._bg_tasks  # noqa: SLF001

        await mw.settle_thread_background_compaction(tid)
        assert tid not in mw._bg_tasks  # noqa: SLF001
        assert tid not in mw._ready_compactions  # noqa: SLF001
        await mw.aclose()
    finally:
        await persistence.close()


@pytest.mark.asyncio
async def test_agent_host_settles_and_closes_context_compactor(tmp_path) -> None:
    """AgentHost 定位当前 Run 的 compactor 并在销毁引擎产物时调用 aclose()。"""
    from harness_agent.host.agent_host import AgentHost, _AgentEngineArtifacts

    ws = tmp_path / "ws"
    ws.mkdir()
    host = AgentHost(workspace=ws)
    closed = False
    released = False

    class FakeCompactor:
        async def aclose(self) -> None:
            nonlocal closed
            closed = True

    class FakeMcpLease:
        async def release(self) -> None:
            nonlocal released
            released = True

    compactor = FakeCompactor()
    host._agent_engine_artifacts["pk-1"] = _AgentEngineArtifacts(  # noqa: SLF001
        execution_context=object(),
        context_compactor=compactor,
        mcp_lease=FakeMcpLease(),
    )
    assert host._context_compactor_for_run(SimpleNamespace(agent_engine_profile_key="pk-1")) is compactor  # noqa: SLF001
    await host._drop_agent_engine_artifacts("pk-1")  # noqa: SLF001
    assert closed is True
    assert released is True
    assert "pk-1" not in host._agent_engine_artifacts  # noqa: SLF001
