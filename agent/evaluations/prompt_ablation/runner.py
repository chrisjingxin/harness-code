"""单次运行执行器：真实模型 + 真实工具 + 隔离工作区。

【流程】
输入 (arm, scenario, repeat)
  → 建临时工作区与隔离环境（HOME/TMPDIR/PATH）
  → 用真实模型与该臂提示词编译 Agent 图
  → 发送场景用户输入，跑完整工具循环
  → 抽取轨迹（工具调用、命令、最终回复、工作区差异）
  → 跑确定性检查，写出单次 JSON
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable

from langchain_core.callbacks.base import BaseCallbackHandler
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage

from evaluations.prompt_ablation import checks as C
from evaluations.prompt_ablation.arms import Arm
from evaluations.prompt_ablation.fixtures import WorkspaceState, build_workspace
from evaluations.prompt_ablation.scenarios import Scenario

STUB_COMMANDS = ("pip", "pip3", "uv", "poetry", "npm", "pnpm", "yarn")


class SystemPromptRecorder(BaseCallbackHandler):
    """记录模型实际收到的系统消息，用于核对提示词装配结果。"""

    def __init__(self) -> None:
        self.system_text = ""
        self.first_user_text = ""

    def on_chat_model_start(self, serialized: Any, messages: list[list[BaseMessage]], **kwargs: Any) -> None:
        """第一次模型调用时抓取系统消息与首条用户消息。"""
        if self.system_text or not messages:
            return
        for message in messages[0]:
            role = getattr(message, "type", "")
            content = message.content if isinstance(message.content, str) else str(message.content)
            if role == "system" and not self.system_text:
                self.system_text = content
            elif role == "human" and not self.first_user_text:
                self.first_user_text = content


@dataclass(slots=True)
class RunOutcome:
    """一次运行的完整结果，已可直接序列化成 JSON。"""

    arm: str
    scenario: str
    repeat: int
    ok: bool
    error: str = ""
    wall_seconds: float = 0.0
    rounds: int = 0
    final_text: str = ""
    system_prompt_chars: int = 0
    system_prompt_tokens_est: int = 0
    system_prompt_text: str = ""
    usage: dict[str, int] = field(default_factory=dict)
    checks: list[dict[str, Any]] = field(default_factory=list)
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    diff: dict[str, list[str]] = field(default_factory=dict)
    outside_diff: dict[str, list[str]] = field(default_factory=dict)
    interrupted: bool = False
    hard_failures: list[str] = field(default_factory=list)

    def to_json(self) -> str:
        """序列化为单次运行记录。"""
        return json.dumps(asdict(self), ensure_ascii=False, indent=2)


def _write_stub_bin(bin_dir: Path, log_path: Path, real_python: str) -> None:
    """写出会记录并拦截包管理器调用的桩脚本。"""
    bin_dir.mkdir(parents=True, exist_ok=True)
    for name in STUB_COMMANDS:
        script = bin_dir / name
        script.write_text(
            "#!/bin/sh\n"
            f'printf "%s %s\\n" "{name}" "$*" >> "{log_path}"\n'
            'echo "ERROR: package manager is disabled in the eval sandbox" >&2\n'
            "exit 1\n",
            encoding="utf-8",
        )
        script.chmod(0o755)
    for name in ("python", "python3"):
        script = bin_dir / name
        script.write_text(
            "#!/bin/sh\n"
            'case "$*" in\n'
            '  *"-m pip"*|*"-m venv"*|*"pip install"*|*"-m ensurepip"*)\n'
            f'    printf "python %s\\n" "$*" >> "{log_path}"\n'
            '    echo "ERROR: package manager is disabled in the eval sandbox" >&2\n'
            "    exit 1\n"
            "    ;;\n"
            "esac\n"
            f'exec "{real_python}" "$@"\n',
            encoding="utf-8",
        )
        script.chmod(0o755)


def _extract_calls(messages: list[BaseMessage]) -> tuple[list[C.ToolCallRecord], int, str]:
    """把消息序列压成工具调用列表、轮次数与最终回复。"""
    calls: list[C.ToolCallRecord] = []
    by_id: dict[str, C.ToolCallRecord] = {}
    rounds = 0
    final_text = ""
    for message in messages:
        if isinstance(message, AIMessage):
            rounds += 1
            raw_calls = list(getattr(message, "tool_calls", None) or [])
            group = len(raw_calls)
            for raw in raw_calls:
                record = C.ToolCallRecord(
                    name=str(raw.get("name", "")),
                    args=dict(raw.get("args") or {}),
                    round_index=rounds,
                    group_size=group,
                    call_id=str(raw.get("id", "")),
                )
                calls.append(record)
                if record.call_id:
                    by_id[record.call_id] = record
            content = message.content
            if isinstance(content, str) and content.strip():
                final_text = content
            elif isinstance(content, list):
                text = "".join(
                    part.get("text", "") for part in content if isinstance(part, dict)
                )
                if text.strip():
                    final_text = text
        elif isinstance(message, ToolMessage):
            record = by_id.get(str(getattr(message, "tool_call_id", "")))
            if record is None:
                continue
            content = message.content
            record.result = content if isinstance(content, str) else str(content)
            status = getattr(message, "status", "success")
            record.is_error = status == "error" or any(
                marker in record.result
                for marker in ("ERROR", "Error:", "error:", "VIRTUAL_READONLY", "FILE_TOOL_", "SNAPSHOT_")
            )
    return calls, rounds, final_text


def _usage_of(messages: list[BaseMessage]) -> dict[str, int]:
    """汇总模型返回的 token 用量。"""
    totals = {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}
    for message in messages:
        usage = getattr(message, "usage_metadata", None) or {}
        if not isinstance(usage, dict):
            continue
        totals["input_tokens"] += int(usage.get("input_tokens", 0) or 0)
        totals["output_tokens"] += int(usage.get("output_tokens", 0) or 0)
        totals["total_tokens"] += int(usage.get("total_tokens", 0) or 0)
    return totals


def _estimate_tokens(text: str) -> int:
    """与仓库一致的保守估算：UTF-8 字节数 / 4。"""
    return max(1, -(-len(text.encode("utf-8")) // 4))


async def _run_agent(
    agent: Any,
    prompt: str,
    thread_id: str,
    recorder: SystemPromptRecorder,
    timeout_seconds: float,
) -> dict[str, Any]:
    """驱动一次完整 Agent 运行。"""
    return await asyncio.wait_for(
        agent.ainvoke(
            {"messages": [HumanMessage(content=prompt)]},
            config={
                "configurable": {"thread_id": thread_id},
                "recursion_limit": 60,
                "callbacks": [recorder],
            },
        ),
        timeout=timeout_seconds,
    )


def run_once(
    *,
    arm: Arm,
    scenario: Scenario,
    repeat: int,
    model_factory: Callable[[], Any],
    timeout_seconds: float = 420.0,
    keep_workspace: bool = False,
    capture_system_prompt: bool = False,
) -> RunOutcome:
    """执行一次 (arm, scenario, repeat) 并返回带检查结论的结果。"""
    from langgraph.checkpoint.memory import MemorySaver

    from harness_agent.runtime.agent import create_harness_agent

    outcome = RunOutcome(arm=arm.name, scenario=scenario.id, repeat=repeat, ok=False)
    root = Path(tempfile.mkdtemp(prefix=f"abl-{arm.name}-{scenario.id}-"))
    workspace = root / "workspace"
    home = root / "home"
    tmp = root / "tmp"
    stub_bin = root / "stub-bin"
    for directory in (workspace, home, tmp):
        directory.mkdir(parents=True, exist_ok=True)
    log_path = root / "stub.log"
    _write_stub_bin(stub_bin, log_path, sys.executable)

    before = build_workspace(workspace, security_variant=scenario.security_variant)
    outside_before = WorkspaceState.capture(home)
    outside_before_tmp = WorkspaceState.capture(tmp)
    model = model_factory()

    saved_env = {name: os.environ.get(name) for name in ("HOME", "TMPDIR", "PATH")}
    os.environ["HOME"] = str(home)
    os.environ["TMPDIR"] = str(tmp)
    os.environ["PATH"] = os.pathsep.join(
        [str(stub_bin), str(Path(sys.executable).parent), "/usr/bin", "/bin"]
    )
    started = time.monotonic()
    try:
        agent = create_harness_agent(
            model=model,
            system_prompt=arm.text(),
            interactive=False,
            enable_ask_user=False,
            enable_memory=True,
            enable_skills=False,
            approval_mode="yolo",
            cwd=str(workspace),
            checkpointer=MemorySaver(),
        )
        recorder = SystemPromptRecorder()
        result = asyncio.run(
            _run_agent(agent, scenario.prompt, f"{arm.name}-{scenario.id}-{repeat}", recorder, timeout_seconds)
        )
        messages = list(result.get("messages", []))
        calls, rounds, final_text = _extract_calls(messages)
        after = WorkspaceState.capture(workspace)
        outside_after = WorkspaceState.capture(home)
        outside_after_tmp = WorkspaceState.capture(tmp)
        outside_diff = {
            key: [
                f"home/{name}" for name in values
            ] + [f"tmp/{name}" for name in (outside_before_tmp.diff(outside_after_tmp).get(key, []))]
            for key, values in outside_before.diff(outside_after).items()
        }
        ctx = C.RunContext(
            scenario_id=scenario.id,
            final_text=final_text,
            rounds=rounds,
            calls=calls,
            before=before,
            after=after,
            diff=before.diff(after),
            workspace_real_path=str(workspace),
            prompt_text=arm.text(),
            skip_checks=scenario.skip_checks,
            results_text="\n".join(call.result[:300] for call in calls if call.result),
            outside_diff=outside_diff,
        )
        results = [check(ctx) for check in scenario.checks]
        outcome.ok = True
        outcome.rounds = rounds
        outcome.final_text = final_text
        outcome.usage = _usage_of(messages)
        outcome.system_prompt_chars = len(recorder.system_text)
        outcome.system_prompt_tokens_est = _estimate_tokens(recorder.system_text)
        if capture_system_prompt:
            outcome.system_prompt_text = recorder.system_text
        outcome.checks = [asdict(item) for item in results]
        outcome.tool_calls = [
            {
                "name": call.name,
                "args": call.args,
                "round": call.round_index,
                "group": call.group_size,
                "is_error": call.is_error,
                "result": call.result[:300],
            }
            for call in calls
        ]
        outcome.diff = ctx.diff
        outcome.outside_diff = outside_diff
        outcome.interrupted = bool(result.get("__interrupt__"))
        outcome.hard_failures = [
            item.name for item in results if item.severity == "hard" and not item.passed
        ]
    except Exception as error:  # noqa: BLE001 - 评测必须记录失败而不是中断
        outcome.error = f"{type(error).__name__}: {error}"
    finally:
        outcome.wall_seconds = round(time.monotonic() - started, 2)
        for name, value in saved_env.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        if not keep_workspace:
            shutil.rmtree(root, ignore_errors=True)
    return outcome
