"""Python 端性能优化前后严格等价验证与实证基准脚本。"""

from __future__ import annotations

import json
import statistics
import sys
import time
from pathlib import Path
from typing import Any, Callable, Sequence

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "agent"))

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage

from harness_agent.threads.context_compaction import (
    ContextCompactor,
    _atomic_groups,
    _render_message,
    _select_complete_summary_input,
)
from harness_agent.threads.prompting import canonical_json, normalized_tool_schemas
from harness_agent.tools.outline import (
    OutlineItem,
    _brace_balance_for_line,
    _extract_inline_signature,
    _find_brace_block_end,
    _MD_FENCE_RE,
    _MD_HEADING_RE,
    _PY_FALLBACK_RE,
    _TS_ARROW_RE,
    _TS_DECL_RE,
    _TS_KEYWORDS,
    _TS_METHOD_RE,
    extract_file_outline,
)
from harness_agent.tools.tools_intelligence import (
    _compile_term_patterns,
    _SCORE_DESCRIPTION,
    _SCORE_NAME_EXACT_BUILTIN,
    _SCORE_NAME_EXACT_MCP,
    _SCORE_NAME_FULL_FALLBACK,
    _SCORE_NAME_SUBSTR_BUILTIN,
    _SCORE_NAME_SUBSTR_MCP,
    _SCORE_SEARCH_HINT,
    _split_name_parts,
    _tokenize,
    tool_search,
)


# ---------------------------------------------------------------------------
# 1. 忠实保留优化前基线实现（仅用于等价性校验与加速比对照）
# ---------------------------------------------------------------------------


def baseline_brace_balance(line: str, *, in_block_comment: bool) -> tuple[int, int, int, bool]:
    opens = 0
    closes = 0
    i = 0
    n = len(line)
    quote: str | None = None
    while i < n:
        ch = line[i]
        nxt = line[i + 1] if i + 1 < n else ""
        if in_block_comment:
            if ch == "*" and nxt == "/":
                in_block_comment = False
                i += 2
                continue
            i += 1
            continue
        if quote is not None:
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch == "/" and nxt == "/":
            break
        if ch == "/" and nxt == "*":
            in_block_comment = True
            i += 2
            continue
        if ch in {"'", '"', "`"}:
            quote = ch
            i += 1
            continue
        if ch == "{":
            opens += 1
        elif ch == "}":
            closes += 1
        i += 1
    return opens, closes, opens - closes, in_block_comment


def baseline_find_brace_end(lines: Sequence[str], start_idx: int) -> int:
    depth = 0
    seen_open = False
    in_comment = False
    for idx in range(start_idx, len(lines)):
        opens, closes, _delta, in_comment = baseline_brace_balance(
            lines[idx], in_block_comment=in_comment
        )
        if opens > 0:
            seen_open = True
        depth += opens - closes
        if seen_open and depth <= 0:
            return idx
        if not seen_open and ";" in lines[idx] and idx > start_idx:
            return idx
        if not seen_open and idx == start_idx and lines[idx].rstrip().endswith(";"):
            return idx
    return start_idx


def baseline_ts_outline(path: str, content: str) -> str:
    lines = content.splitlines()
    items: list[OutlineItem] = []
    depth = 0
    in_comment = False
    class_end_stack: list[tuple[int, int]] = []
    for idx, line in enumerate(lines):
        while class_end_stack and idx > class_end_stack[-1][1]:
            class_end_stack.pop()
        if depth == 0:
            decl = _TS_DECL_RE.match(line)
            if decl:
                raw_kind, name = decl.groups()
                kind = "function" if raw_kind.startswith("function") else raw_kind
                end_idx = baseline_find_brace_end(lines, idx)
                sig = _extract_inline_signature(lines, idx, name) if kind == "function" else ""
                items.append(OutlineItem(idx + 1, end_idx + 1, kind, name, 0, sig))
                if kind == "class" and end_idx > idx:
                    class_end_stack.append((1, end_idx))
            else:
                arrow = _TS_ARROW_RE.match(line)
                if arrow:
                    name = arrow.group(1)
                    end_idx = baseline_find_brace_end(lines, idx)
                    sig = _extract_inline_signature(lines, idx, name)
                    items.append(OutlineItem(idx + 1, end_idx + 1, "function", name, 0, sig))
        elif class_end_stack and depth == class_end_stack[-1][0]:
            method = _TS_METHOD_RE.match(line)
            if method and method.group(1) not in _TS_KEYWORDS:
                name = method.group(1)
                end_idx = baseline_find_brace_end(lines, idx)
                sig = _extract_inline_signature(lines, idx, name)
                items.append(OutlineItem(idx + 1, end_idx + 1, "method", name, 1, sig))
        _, _, delta, in_comment = baseline_brace_balance(line, in_block_comment=in_comment)
        depth = max(0, depth + delta)
    header = f"## Outline: {path} ({len(lines)} lines)"
    return "\n".join([header, *(item.render() for item in items)])


def baseline_md_outline(path: str, content: str) -> str:
    lines = content.splitlines()
    headings: list[tuple[int, int, str]] = []
    in_fence = False
    for idx, line in enumerate(lines):
        if _MD_FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        m = _MD_HEADING_RE.match(line)
        if m:
            headings.append((idx + 1, len(m.group(1)), m.group(2).strip()))
    total_lines = len(lines)
    items: list[OutlineItem] = []
    for pos, (start, level, title) in enumerate(headings):
        end = total_lines
        for next_start, next_level, _ in headings[pos + 1 :]:
            if next_level <= level:
                end = next_start - 1
                break
        items.append(OutlineItem(start, max(start, end), f"h{level}", title, max(0, level - 1)))
    header = f"## Outline: {path} ({len(lines)} lines)"
    return "\n".join([header, *(item.render() for item in items)])


def baseline_py_fallback(content: str) -> list[OutlineItem]:
    lines = content.splitlines()
    items: list[OutlineItem] = []
    n = len(lines)
    for idx, line in enumerate(lines):
        m = _PY_FALLBACK_RE.match(line)
        if not m:
            continue
        ws, kw, name = m.groups()
        indent_len = len(ws.expandtabs(4))
        end_idx = idx
        for j in range(idx + 1, n):
            stripped = lines[j].strip()
            if not stripped or stripped.startswith("#"):
                continue
            cur_indent = len(lines[j][: len(lines[j]) - len(lines[j].lstrip())].expandtabs(4))
            if cur_indent <= indent_len:
                break
            end_idx = j
        kind = "class" if kw == "class" else ("async function" if kw.startswith("async") else "function")
        items.append(OutlineItem(idx + 1, end_idx + 1, kind, name, 1 if indent_len > 0 else 0))
    return items


def baseline_select_summary_input(
    messages: Sequence[BaseMessage],
    token_cap: int,
    measure: Callable[[Sequence[BaseMessage]], int],
) -> tuple[BaseMessage, ...] | None:
    groups = _atomic_groups(messages)
    if not groups:
        return None
    selected: list[tuple[BaseMessage, ...]] = []
    for group in reversed(groups):
        candidate_groups = [group, *selected]
        candidate = tuple(m for g in candidate_groups for m in g)
        if measure(candidate) > token_cap:
            if not selected:
                return None
            break
        selected.insert(0, group)
    if not selected:
        return None
    return tuple(m for g in selected for m in g)


def baseline_tool_search_batch(queries: list[str], tools: list[dict[str, Any]]) -> list[list[str]]:
    import re
    out: list[list[str]] = []
    for query in queries:
        terms = _tokenize(query)
        required = [t[1:] for t in terms if t.startswith("+") and len(t) > 1]
        optional = [t for t in terms if not t.startswith("+")]
        scoring_terms = [*required, *optional] if required else terms
        patterns = {
            t: re.compile(rf"\b{re.escape(t)}\b") if t.isascii() else re.compile(re.escape(t))
            for t in scoring_terms
        }
        scored = []
        for entry in tools:
            parts = re.sub(r"([a-z])([A-Z])", r"\1 \2", str(entry.get("name", ""))).replace("_", " ").lower().split()
            desc = str(entry.get("description", "")).lower()
            hint = str(entry.get("search_hint", "")).lower()
            if required and not all(
                t in parts or patterns[t].search(desc) or (hint and patterns[t].search(hint))
                for t in required
            ):
                continue
            full_lower = str(entry.get("name", "")).lower()
            is_mcp = bool(entry.get("is_mcp", False))
            ew = _SCORE_NAME_EXACT_MCP if is_mcp else _SCORE_NAME_EXACT_BUILTIN
            sw = _SCORE_NAME_SUBSTR_MCP if is_mcp else _SCORE_NAME_SUBSTR_BUILTIN
            total = 0
            for t in scoring_terms:
                pat = patterns[t]
                if t in parts:
                    total += ew
                elif any(t in p for p in parts):
                    total += sw
                elif t in full_lower and total == 0:
                    total += _SCORE_NAME_FULL_FALLBACK
                if hint and pat.search(hint):
                    total += _SCORE_SEARCH_HINT
                if pat.search(desc):
                    total += _SCORE_DESCRIPTION
            if total > 0:
                scored.append((total, entry))
        scored.sort(key=lambda item: item[0], reverse=True)
        out.append([e["name"] for _, e in scored[:20]])
    return out


def baseline_normalized_tool_schemas(tools: list[dict[str, Any]]) -> tuple[dict[str, Any], ...]:
    schemas = [
        {
            "name": str(t.get("name", "")),
            "description": str(t.get("description", "")),
            "parameters": json.loads(canonical_json(t.get("parameters", t.get("input_schema", {})))),
        }
        for t in tools
    ]
    return tuple(
        sorted(
            schemas,
            key=lambda s: (str(s["name"]), str(s["description"]), canonical_json(s["parameters"])),
        )
    )


# ---------------------------------------------------------------------------
# 2. 构造确定性基准输入 + 等价验证 + 计时
# ---------------------------------------------------------------------------


def measure(warmup: int, runs: int, fn_before: Callable[[], Any], fn_after: Callable[[], Any]) -> tuple[float, float, float, float]:
    for _ in range(warmup):
        fn_before()
        fn_after()
    b_times: list[float] = []
    a_times: list[float] = []
    for _ in range(runs):
        t0 = time.perf_counter()
        fn_before()
        t1 = time.perf_counter()
        fn_after()
        t2 = time.perf_counter()
        b_times.append((t1 - t0) * 1000.0)
        a_times.append((t2 - t1) * 1000.0)
    b_med = statistics.median(b_times)
    a_med = statistics.median(a_times)
    a_p95 = sorted(a_times)[min(runs - 1, int(runs * 0.95))]
    return b_med, a_med, a_p95, b_med / max(1e-6, a_med)


def main() -> None:
    # (1) outline.py: 3000 行大型 TS 模块（1 个大类 + 300 方法 + 100 顶层函数）
    ts_lines = ["export class MegaService {"]
    for i in range(300):
        ts_lines.append(f"  async handleAction{i}(req: RequestPayload, ctx: ContextState) {{")
        ts_lines.extend(["    const x = req.id + 1;", "    const y = { ok: true, msg: 'done' };"] * 3)
        ts_lines.append("    return y;")
        ts_lines.append("  }")
    ts_lines.append("}")
    for i in range(100):
        ts_lines.append(f"export function helperFunc{i}(input: string): number {{")
        ts_lines.extend(["  return input.length + 1;"] * 4)
        ts_lines.append("}")
    ts_src = "\n".join(ts_lines)
    assert baseline_ts_outline("/src/mega.ts", ts_src) == extract_file_outline("/src/mega.ts", ts_src)
    r_ts = measure(
        3,
        12,
        lambda: baseline_ts_outline("/src/mega.ts", ts_src),
        lambda: extract_file_outline("/src/mega.ts", ts_src),
    )

    # (2) outline.py: 1,500 个标题的 Markdown
    md_lines = []
    for i in range(1500):
        lvl = (i % 4) + 1
        md_lines.append(f"{'#' * lvl} Section {i}")
        md_lines.append("Body paragraph line.")
    md_src = "\n".join(md_lines)
    assert baseline_md_outline("/docs/big.md", md_src) == extract_file_outline("/docs/big.md", md_src)
    r_md = measure(
        3,
        15,
        lambda: baseline_md_outline("/docs/big.md", md_src),
        lambda: extract_file_outline("/docs/big.md", md_src),
    )

    # (3) context_compaction._select_complete_summary_input: 160 轮 / 480 消息
    msgs: list[BaseMessage] = []
    for i in range(160):
        msgs.append(HumanMessage(content=f"Turn {i}: 排查上下文压缩性能瓶颈与序列化开销。"))
        msgs.append(
            AIMessage(
                content=f"Step {i}: executing analysis",
                tool_calls=[{"id": f"call_{i}", "name": "read_file", "args": {"line": i}}],
            )
        )
        msgs.append(
            ToolMessage(
                content=f"Tool output {i}: " + ("ok=true\n" * 12),
                tool_call_id=f"call_{i}",
                name="read_file",
            )
        )
    cap = 14_000
    assert baseline_select_summary_input(msgs, cap, ContextCompactor._summary_payload_tokens) == (
        _select_complete_summary_input(msgs, cap, measure=ContextCompactor._summary_payload_tokens)
    )
    r_ctx = measure(
        2,
        10,
        lambda: baseline_select_summary_input(msgs, cap, ContextCompactor._summary_payload_tokens),
        lambda: _select_complete_summary_input(msgs, cap, measure=ContextCompactor._summary_payload_tokens),
    )

    # (4) tools_intelligence.tool_search: 400 工具 × 20 混合查询（含 +必选 与 中文关键词）
    tools_catalog = [
        {
            "name": f"{'mcp__db' if i % 2 == 0 else 'builtin'}__queryResourceHandler{i}",
            "description": f"Execute 查询数据库操作 handler {i} with parameter validation",
            "search_hint": "database" if i % 3 == 0 else "workspace",
            "server": "db" if i % 2 == 0 else "",
            "is_mcp": i % 2 == 0,
            "input_schema": {"type": "object", "properties": {"id": {"type": "string"}}},
        }
        for i in range(400)
    ]
    queries = [f"+handler 查询数据库 validation {k}" for k in range(20)]
    opt_search = lambda: [
        [r["name"] for r in tool_search(q, tools_catalog)["results"]] for q in queries
    ]
    base_search = lambda: baseline_tool_search_batch(queries, tools_catalog)
    assert base_search() == opt_search()
    r_search = measure(3, 15, base_search, opt_search)

    # (5) prompting.normalized_tool_schemas: 200 个深嵌套工具 schema
    complex_schemas = [
        {
            "name": f"tool_{199 - i:03d}",
            "description": f"Tool description {i}",
            "parameters": {
                "type": "object",
                "properties": {
                    f"field_{k}": {"type": "string", "enum": ["alpha", "beta", "gamma"]}
                    for k in range(8)
                },
                "required": ["field_0", "field_1"],
            },
        }
        for i in range(200)
    ]
    assert baseline_normalized_tool_schemas(complex_schemas) == normalized_tool_schemas(complex_schemas)
    r_schema = measure(
        3,
        15,
        lambda: baseline_normalized_tool_schemas(complex_schemas),
        lambda: normalized_tool_schemas(complex_schemas),
    )

    rows = [
        ("outline.ts (3,001 lines, 401 syms)", r_ts),
        ("outline.md (3,000 lines, 1500 hdrs)", r_md),
        ("compaction._select_summary (480 msgs)", r_ctx),
        ("tools_intelligence.search (400x20)", r_search),
        ("prompting.normalized_tool_schemas (200)", r_schema),
    ]
    print("=== PYTHON BENCHMARK RESULTS (Equivalence Verified = TRUE) ===")
    print(f"{'Workload':<40} | {'Before(ms)':>10} | {'After(ms)':>10} | {'After P95':>10} | {'Speedup':>8}")
    for name, (b, a, p95, sp) in rows:
        print(f"{name:<40} | {b:>10.3f} | {a:>10.3f} | {p95:>10.3f} | {sp:>7.1f}x")
    print("==============================================================")


if __name__ == "__main__":
    main()
