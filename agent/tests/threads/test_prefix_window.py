"""Prefix-Cache 窗口冻结与 Skill 预算优先级单元测试。"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langchain_core.tools import StructuredTool

from harness_agent.extensions.plugin_skills import (
    SKILL_NAME_ONLY_NOTICE,
    SkillRegistry,
    SkillUsageRecord,
)
from harness_agent.runtime.run_context import (
    ApprovalModeState,
    RunContext,
    RunContextSnapshotMiddleware,
)
from harness_agent.policy.workspace_roots import WorkspaceRootRegistry
from harness_agent.threads.context_lifecycle import ContextLifecycle
from harness_agent.threads.prefix_window import ThreadPrefixWindowStore
from harness_agent.threads.prompting import estimate_tokens_cjk, fingerprint_assembly


def _write_skill(root: Path, name: str, description: str) -> None:
    d = root / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(
        f'---\nname: {name}\ndescription: {description}\nversion: "1.0.0"\n---\nBody of {name}\n',
        encoding="utf-8",
    )


def test_skill_catalog_keeps_all_names_and_prioritizes_usage(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    home = tmp_path / "home"
    ws.mkdir()
    home.mkdir()
    for i in range(40):
        _write_skill(home / ".harness" / "skills", f"skill-{i:02d}", f"Workflow description {i} " + ("word " * 50))
    _write_skill(home / ".harness" / "skills", "zzz-frequent", "Frequent critical skill " + ("word " * 40))

    reg = SkillRegistry(ws, home=home)
    now_ms = 1_700_000_000_000
    usage = {
        "user/zzz-frequent": SkillUsageRecord(use_count=20, last_used_at_ms=now_ms - 1_000),
    }
    fragment = reg.system_prompt_fragment(context_window_tokens=16_000, usage=usage, now_ms=now_ms)

    # 100% 技能名称全部可见，不因字符上限丢弃
    for i in range(40):
        assert f"user/skill-{i:02d}" in fragment
    assert "user/zzz-frequent" in fragment
    assert SKILL_NAME_ONLY_NOTICE in fragment
    # 高频使用技能保留完整描述
    hot_line = next(line for line in fragment.splitlines() if "user/zzz-frequent" in line)
    assert "Frequent critical skill" in hot_line


@pytest.mark.asyncio
async def test_prefix_window_freezes_system_message_and_emits_trailing_reminders(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    home = tmp_path / "home"
    ext = tmp_path / "ext"
    ws.mkdir()
    home.mkdir()
    ext.mkdir()
    _write_skill(home / ".harness" / "skills", "alpha", "Alpha helper")
    reg1 = SkillRegistry(ws, home=home)
    spec1 = SimpleNamespace(
        project_fingerprint="proj-fp",
        prompt="Base system instructions.",
        effective_policy=SimpleNamespace(policy_ids=("main",), isolation="local", approval_mode="default"),
        tools=(),
        skill_registry=reg1,
        execution=SimpleNamespace(sandbox_enabled=False, mode="local", approval_mode="default", remote=None),
        workspace=ws,
        enable_memory=True,
        enable_skills=True,
        enable_ask_user=True,
    )
    lc = ContextLifecycle(ws, home=home)
    snap1 = lc.prepare(thread_id="t1", spec=spec1)
    store = ThreadPrefixWindowStore()
    wr = WorkspaceRootRegistry(ws)
    mode_state = ApprovalModeState("default")
    ctx = RunContext(
        thread_id="t1",
        run_id="r1",
        execution_id="e1",
        context_snapshot=snap1,
        skill_registry=reg1,
        approval_mode="default",
        approval_state=mode_state,
        workspace_root_registry=wr,
        prefix_window_store=store,
    )
    mw = RunContextSnapshotMiddleware()
    seen_sys: list[str] = []
    seen_msgs: list[list[object]] = []

    async def handler(req):
        seen_sys.append(str(req.system_message.content))
        seen_msgs.append(list(req.messages))
        return SimpleNamespace(result=[AIMessage(content="ok")])

    def make_req(text: str, run_ctx: RunContext):
        msgs = [HumanMessage(content=text)]
        return SimpleNamespace(
            messages=msgs,
            system_message=SystemMessage(content="Graph prompt."),
            runtime=SimpleNamespace(context=run_ctx),
            override=lambda **kw: SimpleNamespace(
                messages=kw.get("messages", msgs),
                system_message=kw.get("system_message", SystemMessage(content="Graph prompt.")),
            ),
        )

    await mw.awrap_model_call(make_req("turn1", ctx), handler)
    mode_state.set("auto-edit")
    await mw.awrap_model_call(make_req("turn2", ctx), handler)
    wr.trust(ext, "session", persist=False)
    await mw.awrap_model_call(make_req("turn3", ctx), handler)

    # 新增 Skill 并进入下一 Run（同压缩窗口）
    _write_skill(home / ".harness" / "skills", "beta", "Beta helper")
    reg2 = SkillRegistry(ws, home=home)
    spec2 = SimpleNamespace(**{**spec1.__dict__, "skill_registry": reg2})
    snap2 = lc.prepare(thread_id="t1", spec=spec2)
    ctx2 = RunContext(
        thread_id="t1",
        run_id="r2",
        execution_id="e2",
        context_snapshot=snap2,
        skill_registry=reg2,
        approval_mode="auto-edit",
        approval_state=mode_state,
        workspace_root_registry=wr,
        prefix_window_store=store,
    )
    await mw.awrap_model_call(make_req("turn4", ctx2), handler)

    # 4 轮内 SystemMessage 严格字节一致
    assert len(set(seen_sys)) == 1
    # 变更均通过尾部 <system-reminder> 送达
    assert "auto-edit" in str(seen_msgs[1][-1].content)
    assert "ext" in str(seen_msgs[2][-1].content)
    assert "user/beta" in str(seen_msgs[3][-1].content)

    # 窗口失效后（如 Compaction 后），下一轮重新按新快照冻结
    store.invalidate("t1")
    await mw.awrap_model_call(make_req("turn5-after-compact", ctx2), handler)
    assert seen_sys[4] != seen_sys[0]
    assert "user/beta" in seen_sys[4]


def test_assembly_fingerprint_and_cjk_token_estimate() -> None:
    t1 = StructuredTool.from_function(func=lambda x="": x, name="alpha", description="Alpha")
    t2 = StructuredTool.from_function(func=lambda x="": x, name="beta", description="Beta")
    fp_a = fingerprint_assembly("hello", [t1, t2])
    fp_b = fingerprint_assembly("hello", [t2, t1])
    fp_c = fingerprint_assembly("hello ", [t1, t2])
    assert fp_a.system_prompt != fp_c.system_prompt
    assert fp_a.tools == fp_b.tools
    assert estimate_tokens_cjk("abcd") == 1
    assert estimate_tokens_cjk("中文测试") == 4
