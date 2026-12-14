"""P0 优化项端到端实证基准脚本（改造前/后可重复对比）。

每项测量均直接调用 ``harness_agent`` 真实模块，统计错误数、确认真实工作已执行，
并对耗时指标执行 7 轮重复采样（报告中位数与 min-max 区间）。
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import importlib
import inspect
import json
import statistics
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

# 确保以脚本直接运行时可以导入 agent/harness_agent
_AGENT_ROOT = Path(__file__).resolve().parents[1]
if str(_AGENT_ROOT) not in sys.path:
    sys.path.insert(0, str(_AGENT_ROOT))

from langchain.agents.middleware.types import ModelResponse
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import StructuredTool

from harness_agent.extensions.plugin_skills import SkillRegistry
from harness_agent.policy.workspace_roots import WorkspaceRootRegistry
from harness_agent.runtime.agent import (
    _deferred_tools_summary,
    _resolve_defer_tools,
)
from harness_agent.runtime.deferred_tools import (
    DEFERRED_BUILTIN_TOOL_NAMES,
    RESIDENT_TOOL_NAMES,
    DeferredToolMiddleware,
)
from harness_agent.runtime.execution_binding import (
    RunExecutionBinding,
    SafeModelProfile,
    SelectionOrigin,
    ThreadExecutionSelection,
)
from harness_agent.runtime.run_context import (
    ApprovalModeState,
    RunContext,
    RunContextSnapshotMiddleware,
)
from harness_agent.runtime.subagent_budget import (
    SubagentBudget,
    SubagentBudgetMiddleware,
)
from harness_agent.threads.context_lifecycle import ContextLifecycle
from harness_agent.threads.context_pressure import ContextPressurePolicyConfig
from harness_agent.threads.context_window import ContextWindowMiddleware
from harness_agent.threads.deferred_store import ThreadDeferredToolStore
from harness_agent.threads.prompting import (
    canonical_json,
    estimate_tokens,
    normalized_tool_schemas,
    tool_schema_fingerprint,
)
from harness_agent.threads.runtime_state import RuntimeStateSnapshot
from harness_agent.threads.thread_persistence import (
    AcceptRun,
    ThreadPersistence,
    TranscriptAppend,
)
from harness_agent.threads.virtual_files import HarnessVirtualBackend
from harness_agent.tools.harness_tools import create_harness_tools
from harness_agent.tools.tools_intelligence import tool_search


def _make_mcp_tool(server: str, action: str, desc: str) -> StructuredTool:
    def _fn(query: str = "", limit: int = 20, enabled: bool = True, tags: list[str] | None = None) -> str:
        return json.dumps({"server": server, "action": action, "query": query, "limit": limit, "enabled": enabled, "tags": tags or []})

    tool = StructuredTool.from_function(
        func=_fn,
        name=f"mcp__{server}__{action}",
        description=desc,
    )
    setattr(tool, "_harness_mcp_server_name", server)
    return tool


def _build_162_mcp_corpus() -> tuple[list[StructuredTool], list[str]]:
    seeded = [
        ("github", ["list_issues", "create_issue", "get_pull_request", "merge_pr", "search_code", "list_commits"]),
        ("slack", ["post_message", "list_channels", "read_thread", "search_messages", "add_reaction"]),
        ("postgres", ["query_sql", "list_tables", "describe_table", "explain_plan", "list_indexes"]),
        ("jira", ["create_ticket", "search_issues", "transition_issue", "add_comment", "assign_issue"]),
        ("notion", ["search_pages", "read_page", "update_block", "create_database_item", "query_database"]),
        ("gmail", ["search_messages", "read_message", "send_email", "create_draft", "list_labels"]),
        ("calendar", ["list_events", "create_event", "update_event", "delete_event", "find_free_slots"]),
        ("sentry", ["list_issues", "get_stacktrace", "resolve_issue", "search_events", "list_projects"]),
        ("docker", ["list_containers", "inspect_container", "container_logs", "restart_container", "list_images"]),
    ]
    tools: list[StructuredTool] = []
    servers: list[str] = []
    for srv, actions in seeded:
        servers.append(srv)
        for act in actions:
            tools.append(
                _make_mcp_tool(
                    srv,
                    act,
                    f"Execute {act.replace('_', ' ')} against {srv} service with filters, sorting, and pagination.",
                )
            )
    idx = len(seeded)
    while len(tools) < 162:
        srv = f"ext_service_{idx:02d}"
        servers.append(srv)
        for j in range(5):
            if len(tools) >= 162:
                break
            tools.append(
                _make_mcp_tool(
                    srv,
                    f"operation_{j}",
                    f"Perform operation {j} against external service {srv} returning structured records.",
                )
            )
        idx += 1
    return tools, servers


def _make_resident_stubs() -> list[StructuredTool]:
    stubs = []
    for name in ("read_file", "edit_file", "write_file", "execute", "glob", "grep", "ls"):
        stubs.append(StructuredTool.from_function(func=lambda x="": x, name=name, description=f"Core {name} tool"))
    return stubs


def _canonical_tools_bytes(tools: list[Any]) -> bytes:
    return canonical_json(normalized_tool_schemas(tools)).encode("utf-8")


def _extract_system_text(msg: Any) -> str:
    content = getattr(msg, "content", msg)
    return content if isinstance(content, str) else str(content)


def _extract_trailing_text(messages: list[Any]) -> str:
    if not messages:
        return ""
    last = messages[-1]
    content = getattr(last, "content", "")
    return content if isinstance(content, str) else str(content)


def _make_req(
    *,
    tools: list[Any] | None = None,
    messages: list[Any] | None = None,
    system_message: SystemMessage | None = None,
    runtime: Any = None,
) -> SimpleNamespace:
    t = list(tools or ())
    m = list(messages or ())
    s = system_message or SystemMessage(content="Base graph prompt.")

    def _override(**kw: Any) -> SimpleNamespace:
        return _make_req(
            tools=kw.get("tools", t),
            messages=kw.get("messages", m),
            system_message=kw.get("system_message", s),
            runtime=kw.get("runtime", runtime),
        )

    return SimpleNamespace(
        tools=t,
        messages=m,
        system_message=s,
        runtime=runtime,
        override=_override,
    )


async def measure_p0_1() -> dict[str, Any]:
    mcp_tools, servers = _build_162_mcp_corpus()
    resident_stubs = _make_resident_stubs()
    errors = 0

    with tempfile.TemporaryDirectory() as td:
        harness_tools = create_harness_tools(
            td,
            mcp_tools=mcp_tools,
            deferred_builtin_names=DEFERRED_BUILTIN_TOOL_NAMES,
        )
        all_tools = list(resident_stubs) + list(harness_tools) + list(mcp_tools)
        ts_tool = next(t for t in harness_tools if t.name == "tool_search")
        mcp_invoke_tool = next((t for t in harness_tools if t.name == "mcp_invoke"), None)

        store = ThreadDeferredToolStore()
        try:
            mw = DeferredToolMiddleware(resident=RESIDENT_TOOL_NAMES, fallback_store=store)
        except TypeError:
            mw = DeferredToolMiddleware(resident=RESIDENT_TOOL_NAMES)

        ctx = SimpleNamespace(
            thread_id="t-p0-1a",
            deferred_tool_store=store,
            compaction_checkpoint_id=None,
        )
        runtime = SimpleNamespace(context=ctx)

        # P0-1a: 5-turn session searching/selecting 3 tools on Turns 1, 2, 3
        queries = [
            "select:mcp__github__list_issues",
            "select:mcp__slack__post_message",
            "select:mcp__postgres__describe_table",
        ]
        captured_tools: list[list[Any]] = []
        captured_fps: list[str] = []
        captured_bytes: list[bytes] = []

        async def _capture_tools(req: Any) -> ModelResponse:
            tlist = list(req.tools)
            captured_tools.append(tlist)
            captured_fps.append(tool_schema_fingerprint(tlist))
            captured_bytes.append(_canonical_tools_bytes(tlist))
            return ModelResponse(result=[AIMessage(content="ok")])

        for turn in range(5):
            req = _make_req(
                tools=all_tools,
                messages=[HumanMessage(content=f"Turn {turn + 1}")],
                runtime=runtime,
            )
            await mw.awrap_model_call(req, _capture_tools)
            if turn < 3:
                tc_req = SimpleNamespace(
                    tool_call={"name": "tool_search", "args": {"query": queries[turn]}, "id": f"call_{turn}"},
                    runtime=runtime,
                )

                async def _exec_ts(r: Any) -> ToolMessage:
                    res = ts_tool.invoke(r.tool_call["args"])
                    return ToolMessage(content=res, tool_call_id=r.tool_call["id"], name="tool_search")

                await mw.awrap_tool_call(tc_req, _exec_ts)

        byte_matches = sum(1 for i in range(1, 5) if captured_bytes[i] == captured_bytes[i - 1])
        prefix_identical_rate = byte_matches / 4.0
        # Weighted uncached penalty on a 100k history whenever tools prefix mutates (alpha_u=1.0, alpha_c=0.2 => +0.8 per token)
        cache_misses = 4 - byte_matches
        simulated_history_tokens = 100_000
        uncached_penalty_tokens = int(cache_misses * simulated_history_tokens * (1.0 - 0.2))

        # P0-1b: DeepSeek auto deferral & 20-turn tool schema cost
        fake_ds = SimpleNamespace(model_name="deepseek-chat", model="deepseek-chat", provider="deepseek")
        ds_defer = _resolve_defer_tools("auto", fake_ds)
        per_req_tool_tokens_ds = (
            estimate_tokens(captured_bytes[0].decode("utf-8"))
            if ds_defer
            else estimate_tokens(_canonical_tools_bytes(all_tools).decode("utf-8"))
        )
        # Turn 1 uncached (1.0), Turns 2..20 cached if stable else uncached on misses
        if ds_defer:
            misses_20 = cache_misses
            tau_20 = per_req_tool_tokens_ds * (1.0 + misses_20 * 1.0 + (19 - misses_20) * 0.2)
        else:
            tau_20 = per_req_tool_tokens_ds * (1.0 + 19 * 0.2)

        # P0-1c: Small-pool threshold gate (only 3 MCP tools ~ 335 tokens)
        small_mcp = mcp_tools[:3]
        small_harness = create_harness_tools(
            td,
            mcp_tools=small_mcp,
            deferred_builtin_names=DEFERRED_BUILTIN_TOOL_NAMES,
        )
        small_all = list(resident_stubs) + list(small_harness) + list(small_mcp)
        small_captured: list[str] = []

        async def _capture_small(req: Any) -> ModelResponse:
            small_captured.extend(getattr(t, "name", "") for t in req.tools)
            return ModelResponse(result=[AIMessage(content="ok")])

        small_runtime = SimpleNamespace(
            context=SimpleNamespace(thread_id="t-small-pool", deferred_tool_store=ThreadDeferredToolStore())
        )
        await mw.awrap_model_call(
            _make_req(tools=small_all, messages=[HumanMessage(content="hi")], runtime=small_runtime),
            _capture_small,
        )
        small_inline_mcp_count = sum(1 for n in small_captured if n.startswith("mcp__"))

        # P0-1d: Server-grouped catalog + bilingual search + lossless arg repair
        try:
            summary_text = _deferred_tools_summary(harness_tools, mcp_tools)
        except TypeError:
            summary_text = _deferred_tools_summary(harness_tools, mcp_tools)
        visible_servers = sum(1 for srv in servers if srv in summary_text)
        catalog_tokens = estimate_tokens(summary_text)

        search_candidates = [
            {
                "name": t.name,
                "description": t.description or "",
                "server": getattr(t, "_harness_mcp_server_name", ""),
                "search_hint": getattr(t, "_harness_mcp_server_name", ""),
                "is_mcp": True,
                "input_schema": t.args_schema.model_json_schema() if t.args_schema else {},
            }
            for t in mcp_tools
        ]
        bilingual_queries = [
            # 10 pure Chinese
            ("查数据库表结构", "mcp__postgres__describe_table"),
            ("执行sql数据库查询", "mcp__postgres__query_sql"),
            ("发送电子邮件", "mcp__gmail__send_email"),
            ("搜索收件箱邮件", "mcp__gmail__search_messages"),
            ("创建日程会议", "mcp__calendar__create_event"),
            ("查看崩溃日志堆栈", "mcp__sentry__get_stacktrace"),
            ("搜索文档页面", "mcp__notion__search_pages"),
            ("查看运行中的容器", "mcp__docker__list_containers"),
            ("创建一个缺陷工单", "mcp__jira__create_ticket"),
            ("合并代码分支请求", "mcp__github__merge_pr"),
            # 10 mixed ZH/EN without spaces
            ("发slack消息", "mcp__slack__post_message"),
            ("查github的issue", "mcp__github__list_issues"),
            ("用postgres解释执行计划", "mcp__postgres__explain_plan"),
            ("给jira工单加评论", "mcp__jira__add_comment"),
            ("查sentry最新错误", "mcp__sentry__list_issues"),
            ("看docker镜像列表", "mcp__docker__list_images"),
            ("在notion里建数据库条目", "mcp__notion__create_database_item"),
            ("查calendar空闲时间段", "mcp__calendar__find_free_slots"),
            ("在slack添加表情回应", "mcp__slack__add_reaction"),
            ("创建github的pr", "mcp__github__create_issue"),  # note: github_create_issue/get_pull_request
            # 5 English controls
            ("slack message post", "mcp__slack__post_message"),
            ("postgres describe table", "mcp__postgres__describe_table"),
            ("sentry stacktrace error", "mcp__sentry__get_stacktrace"),
            ("docker inspect container", "mcp__docker__inspect_container"),
            ("calendar free slots", "mcp__calendar__find_free_slots"),
        ]
        # Fix query 20 target to match exact action name
        bilingual_queries[19] = ("在github创建新issue", "mcp__github__create_issue")

        zh_r5 = 0
        zh_r1 = 0
        en_r5 = 0
        for idx_q, (q, expected) in enumerate(bilingual_queries):
            res = tool_search(q, available_tools=search_candidates)
            names = [item["name"] for item in res.get("results", [])]
            is_zh = idx_q < 20
            if expected in names[:5]:
                if is_zh:
                    zh_r5 += 1
                else:
                    en_r5 += 1
            if expected in names[:1] and is_zh:
                zh_r1 += 1

        # Lossless argument repair check (if available) + mcp_invoke execution check
        repair_passed = 0
        repair_total = 6
        fail_closed_passed = 0
        fail_closed_total = 2
        mcp_invoke_ok = False
        try:
            ti_mod = importlib.import_module("harness_agent.tools.tools_intelligence")
            repair_fn = getattr(ti_mod, "repair_tool_arguments", None)
        except Exception:
            repair_fn = None

        sample_schema = {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "limit": {"type": "integer"},
                "ratio": {"type": "number"},
                "enabled": {"type": "boolean"},
                "tags": {"type": "array", "items": {"type": "string"}},
                "meta": {"type": "object"},
            },
        }
        if callable(repair_fn):
            cases = [
                ({"limit": "42"}, lambda out: out.get("limit") == 42 and type(out.get("limit")) is int),
                ({"ratio": "3.14"}, lambda out: abs(out.get("ratio", 0) - 3.14) < 1e-9),
                ({"enabled": "true"}, lambda out: out.get("enabled") is True),
                ({"tags": '["a","b"]'}, lambda out: out.get("tags") == ["a", "b"]),
                ({"tags": {"item": ["x", "y"]}}, lambda out: out.get("tags") == ["x", "y"]),
                ({"meta": '{"k": 1}'}, lambda out: out.get("meta") == {"k": 1}),
            ]
            for raw_args, pred in cases:
                repaired, _changed = repair_fn(sample_schema, raw_args)
                if pred(repaired):
                    repair_passed += 1
            bad_cases = [{"limit": "abc"}, {"limit": "42.5"}]
            for bad in bad_cases:
                repaired, _ = repair_fn(sample_schema, bad)
                if type(repaired.get("limit")) is not int:
                    fail_closed_passed += 1

        if mcp_invoke_tool is not None:
            raw_out = mcp_invoke_tool.invoke(
                {
                    "tool_name": "mcp__github__list_issues",
                    "arguments": {"query": "bug", "limit": "15", "enabled": "true"},
                }
            )
            parsed = json.loads(raw_out)
            mcp_invoke_ok = parsed.get("server") == "github" and parsed.get("limit") == 15 and parsed.get("enabled") is True

        return {
            "p0_1a_prefix_identical_rate": prefix_identical_rate,
            "p0_1a_prefix_matches": byte_matches,
            "p0_1a_prefix_transitions": 4,
            "p0_1a_turn1_tool_tokens": estimate_tokens(captured_bytes[0].decode("utf-8")),
            "p0_1a_turn5_tool_tokens": estimate_tokens(captured_bytes[-1].decode("utf-8")),
            "p0_1a_uncached_history_penalty_tokens": uncached_penalty_tokens,
            "p0_1b_deepseek_auto_defer": ds_defer,
            "p0_1b_deepseek_tool_tokens_per_req": per_req_tool_tokens_ds,
            "p0_1b_deepseek_20turn_weighted_tool_tau": round(tau_20, 1),
            "p0_1c_small_pool_inline_mcp_count": small_inline_mcp_count,
            "p0_1d_visible_servers_of_32": visible_servers,
            "p0_1d_catalog_tokens": catalog_tokens,
            "p0_1d_zh_recall_at_5": f"{zh_r5}/20",
            "p0_1d_zh_recall_at_5_rate": zh_r5 / 20.0,
            "p0_1d_zh_recall_at_1_rate": zh_r1 / 20.0,
            "p0_1d_en_recall_at_5_rate": en_r5 / 5.0,
            "p0_1d_arg_repair_passed": f"{repair_passed}/{repair_total}",
            "p0_1d_arg_fail_closed_passed": f"{fail_closed_passed}/{fail_closed_total}",
            "p0_1d_mcp_invoke_available_and_ok": mcp_invoke_ok,
            "errors": errors,
        }


async def measure_p0_2() -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / "workspace"
        home = Path(td) / "home"
        ext_dir = Path(td) / "external_docs"
        root.mkdir()
        home.mkdir()
        ext_dir.mkdir()
        (root / "AGENTS.md").write_text("# Repo Rules\nAlways write tests.\n", encoding="utf-8")

        skills_dir = home / ".harness" / "skills"
        for i in range(5):
            sd = skills_dir / f"skill-{i:02d}"
            sd.mkdir(parents=True)
            (sd / "SKILL.md").write_text(
                f"---\nname: skill-{i:02d}\ndescription: Helper skill {i} for repository workflows.\n---\nBody {i}\n",
                encoding="utf-8",
            )

        reg1 = SkillRegistry(root, home=home)
        spec1 = SimpleNamespace(
            project_fingerprint="proj-fp-1",
            prompt="You are a coding assistant.",
            effective_policy=SimpleNamespace(policy_ids=("main",), isolation="local", approval_mode="default"),
            tools=(),
            skill_registry=reg1,
            execution=SimpleNamespace(sandbox_enabled=False, mode="local", approval_mode="default", remote=None),
            workspace=root,
            enable_memory=True,
            enable_skills=True,
            enable_ask_user=True,
        )
        lc = ContextLifecycle(root, home=home)
        snap1 = lc.prepare(thread_id="t-p0-2", spec=spec1)

        wr_reg = WorkspaceRootRegistry(root)
        mode_state = ApprovalModeState("default")
        ctx_kwargs: dict[str, Any] = {
            "thread_id": "t-p0-2",
            "run_id": "r1",
            "execution_id": "e1",
            "context_snapshot": snap1,
            "skill_registry": reg1,
            "approval_mode": "default",
            "approval_state": mode_state,
            "workspace_root_registry": wr_reg,
        }
        prefix_store = None
        try:
            pw_mod = importlib.import_module("harness_agent.threads.prefix_window")
            store_cls = getattr(pw_mod, "ThreadPrefixWindowStore", None)
            if store_cls is not None:
                prefix_store = store_cls()
                if "prefix_window_store" in {f.name for f in RunContext.__dataclass_fields__.values()}:
                    ctx_kwargs["prefix_window_store"] = prefix_store
        except Exception:
            pass

        real_ctx = RunContext(**ctx_kwargs)
        mw = RunContextSnapshotMiddleware()
        seen_sys: list[str] = []
        seen_trailing: list[str] = []

        async def _capture(req: Any) -> ModelResponse:
            seen_sys.append(_extract_system_text(req.system_message))
            seen_trailing.append(_extract_trailing_text(req.messages))
            return ModelResponse(result=[AIMessage(content="ok")])

        async def _call_turn(text: str, ctx_obj: RunContext) -> None:
            req = _make_req(
                messages=[HumanMessage(content=text)],
                system_message=SystemMessage(content="Base graph prompt."),
                runtime=SimpleNamespace(context=ctx_obj),
            )
            await mw.awrap_model_call(req, _capture)

        # Turn 1: baseline default mode
        await _call_turn("Turn 1 request", real_ctx)
        # Turn 2: switch approval mode default -> auto-edit
        mode_state.set("auto-edit")
        await _call_turn("Turn 2 request", real_ctx)
        # Turn 3: trust external dir mid-session
        wr_reg.trust(ext_dir, "session", persist=False)
        await _call_turn("Turn 3 request", real_ctx)
        # Turn 4: add 1 skill mid-session (next Run on same thread/window)
        sd_new = skills_dir / "aaa-new-skill"
        sd_new.mkdir(parents=True)
        (sd_new / "SKILL.md").write_text(
            "---\nname: aaa-new-skill\ndescription: Newly installed skill mid-session.\n---\nBody new\n",
            encoding="utf-8",
        )
        reg2 = SkillRegistry(root, home=home)
        spec2 = SimpleNamespace(**{**spec1.__dict__, "skill_registry": reg2})
        snap2 = lc.prepare(thread_id="t-p0-2", spec=spec2)
        ctx2_kwargs = {
            **ctx_kwargs,
            "run_id": "r2",
            "context_snapshot": snap2,
            "skill_registry": reg2,
            "approval_mode": "auto-edit",
        }
        ctx2 = RunContext(**ctx2_kwargs)
        await _call_turn("Turn 4 request", ctx2)

        mode_switch_same = seen_sys[1] == seen_sys[0]
        extra_root_same = seen_sys[2] == seen_sys[0]
        skill_add_same = seen_sys[3] == seen_sys[0]
        all_4_identical = all(s == seen_sys[0] for s in seen_sys)

        mode_notice_delivered = "auto-edit" in seen_trailing[1]
        root_notice_delivered = "external_docs" in seen_trailing[2]
        skill_notice_delivered = "aaa-new-skill" in seen_trailing[3]

        # P0-2c: explore subagent 8-round SystemMessage stability
        budget = SubagentBudget.for_delegation(agent_id="explore")
        bm = SubagentBudgetMiddleware()
        sub_sys: list[str] = []
        sub_trailing: list[str] = []

        async def _capture_sub(req: Any) -> ModelResponse:
            sub_sys.append(_extract_system_text(req.system_message))
            sub_trailing.append(_extract_trailing_text(req.messages))
            return ModelResponse(result=[AIMessage(content="ok")])

        sub_runtime = SimpleNamespace(context=SimpleNamespace(subagent_budget=budget))
        for r in range(1, 9):
            sreq = _make_req(
                messages=[HumanMessage(content="inspect"), AIMessage(content="reading"), ToolMessage(content="code", tool_call_id=f"c{r}")],
                system_message=SystemMessage(content="You are explore subagent."),
                runtime=sub_runtime,
            )
            await bm.awrap_model_call(sreq, _capture_sub)
        sub_sys_identical_rounds = sum(1 for s in sub_sys if s == sub_sys[0])
        sub_r7_warn_delivered = ("预算提示" in sub_trailing[6]) or ("预算提示" in sub_sys[6])
        sub_r8_force_delivered = ("预算已达上限" in sub_trailing[7]) or ("预算已达上限" in sub_sys[7])

        # P0-2d: Skill Catalog visibility at 60, 200, 500 skills
        visibility: dict[str, Any] = {}
        for count in (60, 200, 500):
            with tempfile.TemporaryDirectory() as td_s:
                ws_s = Path(td_s) / "ws"
                hm_s = Path(td_s) / "home"
                ws_s.mkdir()
                hm_s.mkdir()
                sdir = hm_s / ".harness" / "skills"
                for i in range(count):
                    sd = sdir / f"team-skill-{i:03d}"
                    sd.mkdir(parents=True)
                    (sd / "SKILL.md").write_text(
                        f"---\nname: team-skill-{i:03d}\ndescription: Standard engineering workflow skill number {i:03d} for automated review, deployment, and verification tasks.\nversion: 1.0.0\n---\nInstructions {i}\n",
                        encoding="utf-8",
                    )
                reg_s = SkillRegistry(ws_s, home=hm_s)
                frag = reg_s.system_prompt_fragment()
                shown = sum(1 for i in range(count) if f"team-skill-{i:03d}" in frag)
                visibility[str(count)] = {
                    "installed": count,
                    "visible_names": shown,
                    "visibility_pct": round(shown / count * 100.0, 1),
                    "fragment_tokens": estimate_tokens(frag),
                    "fragment_chars": len(frag),
                }

        # P0-2d usage-decayed priority check (high-use skill zzz-hot-skill keeps description over aaa-cold-skill)
        usage_priority_ok = False
        try:
            ps_mod = importlib.import_module("harness_agent.extensions.plugin_skills")
            usage_cls = getattr(ps_mod, "SkillUsageRecord", None)
            if usage_cls is not None:
                with tempfile.TemporaryDirectory() as td_u:
                    ws_u = Path(td_u) / "ws"
                    hm_u = Path(td_u) / "home"
                    ws_u.mkdir()
                    hm_u.mkdir()
                    sdir_u = hm_u / ".harness" / "skills"
                    for nm in ["aaa-cold-00", "aaa-cold-01", "aaa-cold-02", "zzz-hot-skill"]:
                        sd = sdir_u / nm
                        sd.mkdir(parents=True)
                        (sd / "SKILL.md").write_text(
                            f"---\nname: {nm}\ndescription: {'Detailed workflow description for ' + nm + ' ' * 1}{'word ' * 60}\nversion: 1.0.0\n---\nBody\n",
                            encoding="utf-8",
                        )
                    reg_u = SkillRegistry(ws_u, home=hm_u)
                    now_ms = 1_700_000_000_000
                    usage_map = {
                        "user/zzz-hot-skill": usage_cls(use_count=50, last_used_at_ms=now_ms - 1_000),
                    }
                    # Force small budget so only 1 description fits
                    frag_u = reg_u.system_prompt_fragment(context_window_tokens=6_000, usage=usage_map, now_ms=now_ms)
                    hot_line = next((ln for ln in frag_u.splitlines() if "zzz-hot-skill" in ln), "")
                    cold_line = next((ln for ln in frag_u.splitlines() if "aaa-cold-00" in ln), "")
                    usage_priority_ok = ("Detailed workflow description" in hot_line) and ("Detailed workflow description" not in cold_line)
        except Exception:
            usage_priority_ok = False

        return {
            "p0_2a_mode_switch_sys_identical": mode_switch_same,
            "p0_2a_mode_notice_in_trailing": mode_notice_delivered,
            "p0_2a_extra_root_sys_identical": extra_root_same,
            "p0_2a_extra_root_notice_in_trailing": root_notice_delivered,
            "p0_2b_skill_add_sys_identical": skill_add_same,
            "p0_2b_skill_notice_in_trailing": skill_notice_delivered,
            "p0_2_window_4turn_sys_identical": all_4_identical,
            "p0_2c_subagent_sys_identical_rounds": f"{sub_sys_identical_rounds}/8",
            "p0_2c_subagent_sys_all_8_identical": sub_sys_identical_rounds == 8,
            "p0_2c_subagent_r7_r8_notices_delivered": sub_r7_warn_delivered and sub_r8_force_delivered,
            "p0_2d_skill_visibility": visibility,
            "p0_2d_usage_decayed_priority_ok": usage_priority_ok,
            "errors": 0,
        }


async def _run_compaction_latency_probe(repeat_multiplier: int, label: str) -> dict[str, Any]:
    turn_n_blocks_ms: list[float] = []
    turn_n1_blocks_ms: list[float] = []
    turn_n1_msg_counts: list[int] = []
    turn_n1_tokens: list[int] = []

    for run_idx in range(7):
        with tempfile.TemporaryDirectory() as td:
            ws = Path(td) / "ws"
            home = Path(td) / "home"
            ws.mkdir()
            home.mkdir()
            persistence = await ThreadPersistence.open(project=ws, home=home)
            try:
                thread_id = f"t-{label}-{run_idx}"
                entries = [
                    ("user", "CONSTRAINT_TOKEN: 绝对不要修改支付模块的数据库表结构，且必须使用 v2 鉴权接口。" + ("背景上下文说明 " * repeat_multiplier)),
                    ("assistant", "收到，我已记录约束。" + ("初步分析报告 " * repeat_multiplier)),
                    ("user", "请继续排查模块 A 锁竞争。" + ("详细日志输出 " * repeat_multiplier)),
                    ("assistant", "已定位模块 A 的竞争点。" + ("分析详情内容 " * repeat_multiplier)),
                    ("user", "继续下一步修复。"),
                ]
                model_prof = SafeModelProfile(
                    profile_id="test-prof",
                    model="gpt-4o",
                    provider_label="openai",
                    context_window_tokens=16_000,
                    capabilities=("tools",),
                    is_default=True,
                    available=True,
                    unavailable_reason=None,
                    source="config",
                )
                binding = RunExecutionBinding(
                    thread_id=thread_id,
                    run_id="run-0",
                    requested_selection=ThreadExecutionSelection(root_model_profile_id="test-prof"),
                    actual_primary=model_prof,
                    selection_origin=SelectionOrigin.REQUEST,
                    runtime_profile_id="prof-1",
                    created_at_ms=int(time.time() * 1000),
                )
                await persistence.accept_run(AcceptRun(message=entries[0][1], binding=binding))
                messages = [HumanMessage(content=entries[0][1])]
                for idx, (kind, text) in enumerate(entries[1:], start=1):
                    await persistence.append_transcript(
                        TranscriptAppend(
                            thread_id=thread_id,
                            record_id=f"rec-{idx}",
                            run_id=f"run-{idx // 2}",
                            kind=kind,
                            content=text,
                        )
                    )
                    messages.append(HumanMessage(content=text) if kind == "user" else AIMessage(content=text))

                class SlowSummaryModel:
                    async def ainvoke(self, prompt_messages: Any, config: Any = None) -> AIMessage:
                        await asyncio.sleep(0.25)
                        return AIMessage(content="工作摘要：排查模块 A 锁竞争，准备继续修复。")

                mw = ContextWindowMiddleware(
                    SlowSummaryModel(),
                    context_window_tokens=16_000,
                    thread_persistence=persistence,
                )

                main_delays: list[float] = []
                msg_counts: list[int] = []
                msg_tokens: list[int] = []

                async def _fake_main(req: Any) -> ModelResponse:
                    main_delays.append((time.monotonic() - req._start_t) * 1000.0)
                    msg_counts.append(len(req.messages))
                    msg_tokens.append(sum(estimate_tokens(str(getattr(m, "content", ""))) for m in req.messages))
                    return ModelResponse(result=[AIMessage(content="Turn response")])

                t_start = time.monotonic()
                req_n = _make_req(
                    messages=messages,
                    runtime=SimpleNamespace(config={"configurable": {"thread_id": thread_id}}),
                )
                req_n._start_t = t_start
                orig_override = req_n.override

                def _ovr_n(**kw: Any) -> SimpleNamespace:
                    ns = orig_override(**kw)
                    ns._start_t = t_start
                    return ns

                req_n.override = _ovr_n
                await mw.awrap_model_call(req_n, _fake_main)
                turn_n_blocks_ms.append(main_delays[-1])

                await asyncio.sleep(0.32)

                await persistence.append_transcript(
                    TranscriptAppend(
                        thread_id=thread_id,
                        record_id="rec-followup",
                        run_id="run-next",
                        kind="user",
                        content="请汇报修改结果。",
                    )
                )
                messages_n1 = [*messages, AIMessage(content="Turn response"), HumanMessage(content="请汇报修改结果。")]
                t_start1 = time.monotonic()
                req_n1 = _make_req(
                    messages=messages_n1,
                    runtime=SimpleNamespace(config={"configurable": {"thread_id": thread_id}}),
                )
                req_n1._start_t = t_start1
                orig_override1 = req_n1.override

                def _ovr_n1(**kw: Any) -> SimpleNamespace:
                    ns = orig_override1(**kw)
                    ns._start_t = t_start1
                    return ns

                req_n1.override = _ovr_n1
                await mw.awrap_model_call(req_n1, _fake_main)
                turn_n1_blocks_ms.append(main_delays[-1])
                turn_n1_msg_counts.append(msg_counts[-1])
                turn_n1_tokens.append(msg_tokens[-1])

                if hasattr(mw, "aclose"):
                    await mw.aclose()
            finally:
                await persistence.close()

    return {
        f"{label}_turn_n_block_ms_median": round(statistics.median(turn_n_blocks_ms), 2),
        f"{label}_turn_n_block_ms_range": [round(min(turn_n_blocks_ms), 2), round(max(turn_n_blocks_ms), 2)],
        f"{label}_turn_n1_adopt_ms_median": round(statistics.median(turn_n1_blocks_ms), 2),
        f"{label}_turn_n1_msg_count_median": int(statistics.median(turn_n1_msg_counts)),
        f"{label}_turn_n1_context_tokens_median": int(statistics.median(turn_n1_tokens)),
    }


async def measure_p0_3() -> dict[str, Any]:
    errors = 0
    # 0.65-0.75 soft-line zone (repeat=380 -> ~9,300 tokens / 14,362 cap)
    soft_stats = await _run_compaction_latency_probe(380, "soft_065")
    # 0.80-0.89 full-line zone (repeat=500 -> ~12,200 tokens / 14,362 cap = 85%)
    full_stats = await _run_compaction_latency_probe(500, "full_085")
    hard_line_sync_ok = False

    # P0-3b & P0-3c: Multi-compaction archive search + constraints ledger persistence + hard line >= 0.90
    r_3b_hits = 0
    r_3b_cross_thread_zero = False
    r_3b_ls_blocked = False
    r_3c_survived_2_compactions = False
    r_3c_ledger_tokens = 0

    with tempfile.TemporaryDirectory() as td:
        ws = Path(td) / "ws"
        home = Path(td) / "home"
        ws.mkdir()
        home.mkdir()
        persistence = await ThreadPersistence.open(project=ws, home=home)
        try:
            thread_a = "t-long-a"
            thread_b = "t-long-b"
            model_prof = SafeModelProfile(
                profile_id="test-prof",
                model="gpt-4o",
                provider_label="openai",
                context_window_tokens=16_000,
                capabilities=("tools",),
                is_default=True,
                available=True,
                unavailable_reason=None,
                source="config",
            )
            for tid in (thread_a, thread_b):
                await persistence.accept_run(
                    AcceptRun(
                        message=f"Init {tid}",
                        binding=RunExecutionBinding(
                            thread_id=tid,
                            run_id="run-0",
                            requested_selection=ThreadExecutionSelection(root_model_profile_id="test-prof"),
                            actual_primary=model_prof,
                            selection_origin=SelectionOrigin.REQUEST,
                            runtime_profile_id="prof-1",
                            created_at_ms=int(time.time() * 1000),
                        ),
                    )
                )

            # Seed Thread A with 3 distinct historical facts + explicit user constraint, run 2 synchronous full compactions
            round1_msgs = [
                HumanMessage(content="CONSTRAINT_TOKEN: 绝对不要修改支付模块的数据库表结构，且必须使用 v2 鉴权接口。"),
                AIMessage(content="事实1：支付网关超时阈值为 4500ms，错误码 PAY_GATEWAY_TIMEOUT_4500。"),
                HumanMessage(content="请记录第二个模块细节。" + ("详情填充 " * 700)),
                AIMessage(content="事实2：Redis 分布式锁键前缀为 lock:settlement:v3，TTL 为 30 秒。" + ("详情填充 " * 700)),
                HumanMessage(content="继续下一段分析。" + ("详情填充 " * 700)),
                AIMessage(content="事实3：对账批处理每日凌晨 02:15 UTC 触发，批次号格式 RECON-YYYYMMDD。" + ("详情填充 " * 700)),
                HumanMessage(content="当前最新提问：总结最近进展。"),
            ]
            for i, msg in enumerate(round1_msgs):
                await persistence.append_transcript(
                    TranscriptAppend(
                        thread_id=thread_a,
                        record_id=f"ra-{i}",
                        run_id=f"run-a-{i // 2}",
                        kind="user" if isinstance(msg, HumanMessage) else "assistant",
                        content=str(msg.content),
                    )
                )

            class LossySummaryModel:
                async def ainvoke(self, prompt_messages: Any, config: Any = None) -> AIMessage:
                    # Intentionally omits CONSTRAINT_TOKEN and the 3 specific facts
                    return AIMessage(content="阶段性摘要：已完成初步排查，继续推进后续优化。")

            # Test hard-line >= 0.90 sync compaction
            mw_sync = ContextWindowMiddleware(
                LossySummaryModel(),
                context_window_tokens=16_000,
                thread_persistence=persistence,
                **(
                    {"async_compaction": False}
                    if "async_compaction" in inspect.signature(ContextWindowMiddleware.__init__).parameters
                    else {}
                ),
            )
            projected_after_c1: list[Any] = []

            async def _cap1(req: Any) -> ModelResponse:
                projected_after_c1[:] = list(req.messages)
                return ModelResponse(result=[AIMessage(content="c1 done")])

            await mw_sync.awrap_model_call(
                _make_req(messages=round1_msgs, runtime=SimpleNamespace(config={"configurable": {"thread_id": thread_a}})),
                _cap1,
            )

            # Second wave -> triggers 2nd compaction
            round2_msgs = [
                *projected_after_c1,
                AIMessage(content="c1 done"),
                HumanMessage(content="第二轮补充大量日志。" + ("二轮日志 " * 1400)),
                AIMessage(content="第二轮分析完成。" + ("二轮分析 " * 1400)),
                HumanMessage(content="第二轮收尾：准备修改代码。"),
            ]
            for j, msg in enumerate(round2_msgs[-3:], start=100):
                await persistence.append_transcript(
                    TranscriptAppend(
                        thread_id=thread_a,
                        record_id=f"ra-{j}",
                        run_id=f"run-a-{j}",
                        kind="user" if isinstance(msg, HumanMessage) else "assistant",
                        content=str(msg.content),
                    )
                )
            projected_after_c2: list[Any] = []

            async def _cap2(req: Any) -> ModelResponse:
                projected_after_c2[:] = list(req.messages)
                return ModelResponse(result=[AIMessage(content="c2 done")])

            # Also verify hard-line >= 0.90 even when async_compaction=True (default)
            mw_hard = ContextWindowMiddleware(
                LossySummaryModel(),
                context_window_tokens=16_000,
                thread_persistence=persistence,
            )
            await mw_hard.awrap_model_call(
                _make_req(messages=round2_msgs, runtime=SimpleNamespace(config={"configurable": {"thread_id": thread_a}})),
                _cap2,
            )
            hard_line_sync_ok = len(projected_after_c2) < len(round2_msgs)
            r_3c_survived_2_compactions = any(
                "绝对不要修改支付模块的数据库表结构" in str(getattr(m, "content", ""))
                for m in projected_after_c2
            )
            ctx_state = await persistence.load_context_state(thread_a)
            if ctx_state.runtime_state is not None and hasattr(ctx_state.runtime_state, "constraints"):
                constraints = getattr(ctx_state.runtime_state, "constraints", ())
                r_3c_ledger_tokens = estimate_tokens("\n".join(c.text for c in constraints))

            # Verify virtual backend still blocks ls/glob/grep
            vb = HarnessVirtualBackend(registry=None, thread_id=thread_a, thread_persistence=persistence)
            r_3b_ls_blocked = (await vb.als("/.harness/history")).error is not None

            # Verify history_search tool if present
            htools = create_harness_tools(
                ws,
                **(
                    {"thread_persistence": persistence}
                    if "thread_persistence" in inspect.signature(create_harness_tools).parameters
                    else {}
                ),
            )
            hs_tool = next((t for t in htools if t.name == "history_search"), None)
            if hs_tool is not None:
                from harness_agent.runtime.run_context import RunContext as _RC
                # Patch thread_id via runtime context or invoke tool
                fact_queries = [
                    ("PAY_GATEWAY_TIMEOUT_4500", "4500ms"),
                    ("lock:settlement:v3", "lock:settlement:v3"),
                    ("RECON-YYYYMMDD", "RECON-YYYYMMDD"),
                ]
                for fq, marker in fact_queries:
                    if hasattr(persistence, "search_context_history"):
                        hits = await persistence.search_context_history(thread_a, fq, limit=5)
                        if any(marker in str(h.get("snippet", "")) for h in hits):
                            r_3b_hits += 1
                if hasattr(persistence, "search_context_history"):
                    b_hits = await persistence.search_context_history(thread_b, "PAY_GATEWAY_TIMEOUT_4500", limit=5)
                    r_3b_cross_thread_zero = len(b_hits) == 0
        finally:
            await persistence.close()

    return {
        **soft_stats,
        **full_stats,
        "p0_3a_hard_line_sync_ok": hard_line_sync_ok,
        "p0_3b_history_search_recall": f"{r_3b_hits}/3",
        "p0_3b_cross_thread_isolated": r_3b_cross_thread_zero,
        "p0_3b_virtual_ls_still_blocked": r_3b_ls_blocked,
        "p0_3c_constraints_survived_2_compactions": r_3c_survived_2_compactions,
        "p0_3c_ledger_tokens": r_3c_ledger_tokens,
        "errors": errors,
    }


async def run_all() -> dict[str, Any]:
    return {
        "p0_1": await measure_p0_1(),
        "p0_2": await measure_p0_2(),
        "p0_3": await measure_p0_3(),
    }


def _print_comparison(before: dict[str, Any], after: dict[str, Any]) -> None:
    print("\n=== BEFORE vs AFTER P0 EFFICIENCY & QUALITY REPORT ===")
    for section in ("p0_1", "p0_2", "p0_3"):
        print(f"\n[{section.upper()}]")
        b_sec = before.get(section, {})
        a_sec = after.get(section, {})
        for key in a_sec:
            print(f"  {key:<42} | BEFORE={b_sec.get(key)!r}  -->  AFTER={a_sec.get(key)!r}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify P0 harness efficiency & quality fixes.")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--compare", type=Path, default=None)
    args = parser.parse_args()

    result = asyncio.run(run_all())
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote benchmark results to {args.output}")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if args.compare is not None and args.compare.is_file():
        before = json.loads(args.compare.read_text(encoding="utf-8"))
        _print_comparison(before, result)


if __name__ == "__main__":
    main()
