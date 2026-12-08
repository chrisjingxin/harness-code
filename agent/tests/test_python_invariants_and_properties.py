"""Python 模块隐式不变量形式检验、性质测试（PBT）与负对照回归套件。"""

from __future__ import annotations

import asyncio
import copy
import random
from types import SimpleNamespace
from typing import Any

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage

from harness_agent.threads.context_compaction import (
    CompressionRequest,
    ContextCompactor,
    _atomic_groups,
    _estimate_rewritten_tokens,
    _messages_tokens,
    _select_complete_summary_input,
)
from harness_agent.threads.context_projection import CompressionCheckpoint, ModelProjection
from harness_agent.threads.prompting import normalized_tool_schemas, tool_schema_fingerprint
from harness_agent.threads.thread_persistence import ContextState
from harness_agent.tools.outline import (
    _BraceIndex,
    _extract_outline_items,
    _find_brace_block_end,
    extract_inline_outline,
    format_batch_outlines,
)
from harness_agent.tools.tools_intelligence import tool_search


def test_p_inv_1_outline_bounds_comment_safety_and_equivalence() -> None:
    """P-INV-1：随机多语言文件下大纲区间严格合法、预算受控且跳过块注释假符号（含负对照）。"""
    rng = random.Random(0x51A7E01)

    # P-INV-1b 负对照与修复证明：块注释内的类/函数声明绝不能被提取
    commented_ts = (
        "/*\n"
        "export class FakeInComment {\n"
        "  methodInComment() {}\n"
        "}\n"
        "*/\n"
        "export class RealClass {\n"
        "  realMethod() {\n"
        "    return 1;\n"
        "  }\n"
        "}\n"
    )
    _, items = _extract_outline_items("/demo/sample.ts", commented_ts)
    names = [it.name for it in items]
    assert "FakeInComment" not in names
    assert "methodInComment" not in names
    assert names == ["RealClass", "realMethod"]

    # 200 次随机多语言变异：区间必合法 1 <= start <= end <= line_count 且 BraceIndex 与基线等价
    ts_snippets = [
        "export class C{n} {\n",
        "  m{n}(a: string) {\n",
        "    const s = \"{ignored }\";\n",
        "  }\n",
        "}\n",
        "export function f{n}() {\n  return 1;\n}\n",
        "// comment {\n",
        "/* block comment start\n",
        "end block comment */\n",
        "}\n",
    ]
    for trial in range(200):
        ext = rng.choice([".ts", ".java", ".go", ".rs", ".md", ".py"])
        lines: list[str] = []
        if ext == ".md":
            for i in range(rng.randint(1, 50)):
                lines.append(f"{'#' * rng.randint(1, 5)} Title {trial}_{i}")
                if rng.random() < 0.2:
                    lines.extend(["```", "# not a heading", "```"])
                lines.append("text line")
        elif ext == ".py":
            lines.append("def broken_head(:")
            for i in range(rng.randint(2, 40)):
                ind = " " * (4 * rng.randint(0, 2))
                lines.append(rng.choice([f"{ind}def fn_{i}():", f"{ind}x = {i}", f"{ind}# comment", ""]))
        else:
            for i in range(rng.randint(1, 60)):
                lines.append(rng.choice(ts_snippets).replace("{n}", str(i)))
            content = "\n".join(lines)
            # 非注释声明行上 _BraceIndex.find_block_end 与 _find_brace_block_end 严格一致
            bindex = _BraceIndex(lines)
            for idx in range(len(lines)):
                if not bindex.in_comment_before[idx]:
                    assert bindex.find_block_end(lines, idx) == _find_brace_block_end(lines, idx)

        content = "\n".join(lines)
        total_lines, extracted = _extract_outline_items(f"/p/file_{trial}{ext}", content)
        for item in extracted:
            assert 1 <= item.start_line <= item.end_line <= total_lines

        budget = rng.randint(120, 600)
        inline = extract_inline_outline(f"/p/file_{trial}{ext}", content, max_chars=budget)
        if inline is not None:
            assert len(inline) <= budget + 80  # 首行极端超长回退之外严格受控

    # format_batch_outlines 精确分区不变量
    entries = [(f"/f{i}.ts", f"## Outline: /f{i}.ts (10 lines)\nL1-L10 [function] fn{i}") for i in range(12)]
    rendered, omitted = format_batch_outlines(entries, max_chars=260)
    assert len(omitted) < len(entries)
    assert all(p in rendered for p in omitted)


def test_p_inv_2_context_compaction_byte_identity_and_atomic_groups() -> None:
    """P-INV-2：快速字节累计公式与 _summary_payload_tokens 200 次随机 Unicode/转义位级相等。"""
    rng = random.Random(0x51A7E02)
    chunks = [
        "普通文本",
        "ascii token",
        'quote "and" \\backslash\\',
        "line1\nline2\ttab\r",
        "🎉 emoji & UTF-8 中文混排",
        "\x01ctrl",
    ]
    for _ in range(200):
        msgs: list[BaseMessage] = []
        turns = rng.randint(1, 14)
        for t in range(turns):
            msgs.append(HumanMessage(content=" ".join(rng.choice(chunks) for _ in range(3))))
            if rng.random() < 0.7:
                msgs.append(
                    AIMessage(
                        content=rng.choice(chunks),
                        tool_calls=[{"id": f"c_{t}", "name": "read_file", "args": {"k": rng.choice(chunks)}}],
                    )
                )
                msgs.append(
                    ToolMessage(
                        content=" ".join(rng.choice(chunks) for _ in range(2)),
                        tool_call_id=f"c_{t}",
                        name="read_file",
                    )
                )
        cap = rng.randint(120, 900)
        fast = _select_complete_summary_input(
            msgs, cap, measure=ContextCompactor._summary_payload_tokens
        )

        # 对照组：用暴力循环调用 ContextCompactor._summary_payload_tokens
        groups = _atomic_groups(msgs)
        expected: list[tuple[BaseMessage, ...]] = []
        for g in reversed(groups):
            cand = tuple(m for grp in [g, *expected] for m in grp)
            if ContextCompactor._summary_payload_tokens(cand) > cap:
                if not expected:
                    expected = []
                break
            expected.insert(0, g)
        expected_tuple = tuple(m for grp in expected for m in grp) if expected else None

        assert fast == expected_tuple
        if fast is not None:
            assert ContextCompactor._summary_payload_tokens(fast) <= cap
            assert isinstance(fast[0], HumanMessage)
            # 连续后缀不变量：fast 必等于 msgs 的后 len(fast) 条
            assert list(fast) == msgs[-len(fast) :]

        # _estimate_rewritten_tokens 增量与全量完全相等
        repl = list(msgs)
        idx = rng.randrange(len(msgs))
        repl[idx] = HumanMessage(content="short replaced")
        before_tok = _messages_tokens(msgs)
        assert _estimate_rewritten_tokens(before_tok, msgs, repl) == _messages_tokens(repl)


def test_p_inv_3_prompting_schema_permutation_invariance() -> None:
    """P-INV-3：150 次工具列表乱序 + 嵌套字典键重排下指纹与规范化输出恒定。"""
    rng = random.Random(0x51A7E03)
    base_tools = [
        {
            "name": f"tool_{i}",
            "description": f"desc {i}",
            "parameters": {
                "type": "object",
                "properties": {"b": {"type": "string"}, "a": {"type": "integer"}},
                "required": ["a"],
            },
        }
        for i in range(15)
    ]
    ref_norm = normalized_tool_schemas(base_tools)
    ref_fp = tool_schema_fingerprint(base_tools)

    for _ in range(150):
        shuffled = copy.deepcopy(base_tools)
        rng.shuffle(shuffled)
        for t in shuffled:
            props = list(t["parameters"]["properties"].items())
            rng.shuffle(props)
            t["parameters"] = {
                "required": t["parameters"]["required"],
                "properties": dict(props),
                "type": "object",
            }
        assert normalized_tool_schemas(shuffled) == ref_norm
        assert tool_schema_fingerprint(shuffled) == ref_fp


def test_p_inv_4_tools_intelligence_required_and_bounds() -> None:
    """P-INV-4：150 次随机工具搜索满足必选词过滤、数量边界、去重与负对照检测。"""
    rng = random.Random(0x51A7E04)
    words = ["alpha", "beta", "gamma", "数据库", "同步", "readFile", "writeLog"]
    catalog: list[dict[str, Any]] = [
        {
            "name": f"{'mcp' if i % 2 == 0 else 'builtin'}__{rng.choice(words)}_{i}",
            "description": f"{rng.choice(words)} {rng.choice(words)} handler",
            "search_hint": rng.choice(["db", "net", ""]),
            "is_mcp": i % 2 == 0,
            "input_schema": {"type": "object"},
        }
        for i in range(60)
    ]
    by_name = {t["name"]: t for t in catalog}

    for _ in range(150):
        req = rng.choice(["alpha", "beta", "数据库"])
        opt = rng.choice(["gamma", "同步", "handler"])
        limit = rng.randint(1, 15)
        resp = tool_search(f"+{req} {opt}", catalog, limit=limit)
        results = resp["results"]
        assert len(results) <= limit
        names = [r["name"] for r in results]
        assert len(names) == len(set(names))
        for r in results:
            src = by_name[r["name"]]
            haystack = " ".join(
                [src["name"].lower(), src["description"].lower(), src.get("search_hint", "").lower()]
            ).replace("_", " ")
            assert req.lower() in haystack


def test_p_inv_5_compactor_concurrency_has_no_shared_timing_or_token_leakage() -> None:
    """回归 [F-05]: 并发 compress() 绝不在实例上覆盖计时与 before_estimated_tokens。"""

    class _StubLog:
        def __init__(self) -> None:
            self.events: list[tuple[str, str, dict[str, Any]]] = []

        def info(self, event: str, fields: dict[str, Any]) -> None:
            self.events.append(("info", event, dict(fields)))

        def error(self, event: str, fields: dict[str, Any]) -> None:
            self.events.append(("error", event, dict(fields)))

    gate_a_entered = asyncio.Event()
    release_a = asyncio.Event()

    class _StubPersistence:
        def __init__(self) -> None:
            self.diagnostic_log = _StubLog()

        async def load_context_state(self, thread_id: str) -> ContextState:
            if thread_id == "thread-a":
                gate_a_entered.set()
                await release_a.wait()
            return ContextState()

        async def commit_context(self, rewrite: Any) -> SimpleNamespace:
            draft = rewrite.checkpoint
            cp = CompressionCheckpoint(
                checkpoint_id=draft.checkpoint_id,
                thread_id=rewrite.thread_id,
                source_record_sequence=draft.source_record_sequence or 1,
                source_digest="stub",
                mode=draft.mode,
                rewrite_version=draft.rewrite_version,
                projected_messages=draft.projected_messages,
                artifact_ids=draft.artifact_ids,
                trigger=draft.trigger,
                pressure_before=draft.pressure_before,
                pressure_after=draft.pressure_after,
                created_at_ms=1,
            )
            return SimpleNamespace(
                checkpoint=cp,
                artifacts=rewrite.artifacts,
                state=rewrite.state,
                summary=rewrite.summary,
            )

    def _make_request(thread_id: str, est_tokens: int) -> CompressionRequest:
        msgs = (
            HumanMessage(content="turn 1"),
            AIMessage(
                content="call 1",
                tool_calls=[{"id": f"c1-{thread_id}", "name": "read_file", "args": {}}],
            ),
            ToolMessage(
                content="big output\n" * 7000,
                tool_call_id=f"c1-{thread_id}",
                name="read_file",
            ),
            HumanMessage(content="turn 2"),
            AIMessage(
                content="call 2",
                tool_calls=[{"id": f"c2-{thread_id}", "name": "read_file", "args": {}}],
            ),
            ToolMessage(
                content="big output\n" * 7000,
                tool_call_id=f"c2-{thread_id}",
                name="read_file",
            ),
            HumanMessage(content="turn 3"),
            AIMessage(content="ok 3"),
            HumanMessage(content="turn 4"),
            AIMessage(content="ok 4"),
        )
        return CompressionRequest(
            thread_id=thread_id,
            trigger="auto",
            projection=ModelProjection(
                messages=msgs,
                checkpoint=None,
                tail_start_sequence=1,
                source_record_sequence=10,
            ),
            estimated_tokens=est_tokens,
        )

    async def _run() -> None:
        persistence = _StubPersistence()
        compactor = ContextCompactor(
            SimpleNamespace(),
            context_window_tokens=120_000,
            thread_persistence=persistence,  # type: ignore[arg-type]
        )
        task_a = asyncio.create_task(compactor.compress(_make_request("thread-a", 65_000)))
        await gate_a_entered.wait()
        res_b = await compactor.compress(_make_request("thread-b", 70_000))
        release_a.set()
        res_a = await task_a

        assert res_a.compressed and res_b.compressed
        assert not hasattr(compactor, "_compress_started")
        assert not hasattr(compactor, "_compress_before_tokens")

        completed = [
            fields
            for level, ev, fields in persistence.diagnostic_log.events
            if level == "info" and ev == "context.compaction.completed"
        ]
        assert [f["before_estimated_tokens"] for f in completed] == [70_000, 65_000]

    asyncio.run(_run())
