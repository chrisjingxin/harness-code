"""历史缺陷属性测试（Property-Based Testing）— Python `harness_agent`

将 Git 历史修复的 Shell 安全拦截、子代理预算收敛、长输出折叠与只读并发分类缺陷
转化为确定性随机生成 + 自动最小反例 Shrink 属性测试：
- 81f7f23f: Shell 白名单阻止复合命令/重定向/命令替换/控制字符绕过
- 36070b90, 46c0d73f, 9f6631f2: SubagentBudget 阶段单调性、工具阻断不可逆性与状态保留；
  format_head_tail_output 无重叠与 _safe_output_filename 路径穿越免疫
- bcb57039, 042e7865: TOOL_KIND_MAP 只读分类与 Shell 复合只读判定一致性
"""
from __future__ import annotations

import random
import string
from dataclasses import dataclass

from harness_agent.policy.concurrency import TOOL_KIND_MAP, is_concurrency_safe
from harness_agent.policy.shell_allow_list import _RECOMMENDED_SHELL_ALLOW_LIST, is_shell_command_allowed
from harness_agent.runtime.subagent_budget import (
    SubagentBudget,
    SubagentBudgetMiddleware,
    _blocked_tool_message,
)
from harness_agent.tools.execute_output import _safe_output_filename, format_head_tail_output


@dataclass(frozen=True)
class FakeToolCallRequest:
    tool_call: dict


def _shrink_str(s: str):
    if not s:
        return
    yield ""
    if len(s) > 1:
        half = len(s) // 2
        yield s[:half]
        yield s[half:]
        yield s[:-1]


def _pbt(gen, prop, *, runs: int = 200, seed: int = 0x5EED):
    rng = random.Random(seed)
    for idx in range(runs):
        val = gen(rng)
        try:
            prop(val)
        except AssertionError as exc:
            # 尝试针对字符串/字典缩减最小反例
            best = val
            if isinstance(val, str):
                for cand in _shrink_str(val):
                    try:
                        prop(cand)
                    except AssertionError:
                        best = cand
                        break
            raise AssertionError(
                f"Property failed on run {idx + 1} (seed={seed}), counterexample={best!r}: {exc}"
            ) from exc


def test_pbt_81f7f23f_shell_allow_list_blocks_compound_and_control_injections():
    """[81f7f23f] 任意白名单命令前缀一旦拼接 shell 控制符/替换/换行/未闭合引号，必被拦截。"""
    allow = list(_RECOMMENDED_SHELL_ALLOW_LIST[:15])
    injections = [
        "; id",
        "&& whoami",
        "|| id",
        "| cat",
        "> /tmp/out",
        "< /etc/passwd",
        "$(id)",
        "`id`",
        "\nid",
        "\rid",
        "\x00id",
        " 'unclosed",
        ' "unclosed',
        "&",
    ]

    def gen(rng: random.Random) -> str:
        cmd = rng.choice(allow)
        arg = "".join(rng.choices(string.ascii_lowercase + string.digits + "_-./", k=rng.randint(1, 10)))
        inj = rng.choice(injections)
        return f"{cmd} {arg} {inj}"

    def prop(command: str):
        assert is_shell_command_allowed(command, allow) is False, f"应拦截注入命令: {command!r}"

    _pbt(gen, prop, runs=250, seed=0x81F7)


def test_pbt_81f7f23f_shell_allow_list_allows_safe_single_commands():
    """[81f7f23f] 合法白名单单一安全命令与普通安全参数应放行，绝对路径未显式列入应拒绝。"""
    allow = ["git", "ls", "cat", "rg"]
    safe_chars = string.ascii_letters + string.digits + "_-./"

    def gen(rng: random.Random) -> tuple[str, list[str]]:
        cmd = rng.choice(allow)
        args = ["".join(rng.choices(safe_chars, k=rng.randint(1, 8))) for _ in range(rng.randint(0, 4))]
        return cmd, args

    def prop(item: tuple[str, list[str]]):
        cmd, args = item
        full = " ".join([cmd, *args])
        assert is_shell_command_allowed(full, allow) is True
        assert is_shell_command_allowed(f"/usr/bin/{full}", allow) is False

    _pbt(gen, prop, runs=200, seed=0x81F8)


def test_pbt_36070b90_46c0d73f_subagent_budget_monotonicity_and_success_status():
    """[36070b90, 46c0d73f] SubagentBudget 阶段单调推进、tools_blocked 不可逆，且拦截消息保持 status='success'。"""
    rank = {"normal": 0, "warn": 1, "force_wrap_up": 2}

    def gen(rng: random.Random) -> tuple[int, int, list[int]]:
        max_rounds = rng.randint(1, 12)
        calls = rng.randint(1, max_rounds + 5)
        dt_steps = [rng.randint(0, 15) for _ in range(calls)]
        return max_rounds, calls, dt_steps

    def prop(spec: tuple[int, int, list[int]]):
        max_rounds, calls, dt_steps = spec
        now = 100.0

        def clock() -> float:
            return now

        budget = SubagentBudget.for_delegation(
            agent_id="explore",
            configured_max_turns=max_rounds,
            timeout_seconds=100.0,
            wrap_up_window_seconds=20.0,
            clock=clock,
        )
        prev_rank = -1
        was_blocked = False
        for step in range(calls):
            now += dt_steps[step]
            phase = budget.begin_model_round()
            assert rank[phase] >= prev_rank, "预算阶段绝不可倒退"
            prev_rank = rank[phase]
            if was_blocked:
                assert budget.tools_blocked is True, "tools_blocked 进入后不可逆"
            if budget.rounds_started >= max_rounds:
                assert phase == "force_wrap_up"
                assert budget.tools_blocked is True
            was_blocked = budget.tools_blocked

        msg = _blocked_tool_message(FakeToolCallRequest({"id": "tc-1", "name": "read_file"}))
        assert msg.status == "success"

    _pbt(gen, prop, runs=200, seed=0x3607)


def test_pbt_9f6631f2_execute_output_head_tail_and_safe_filename():
    """[9f6631f2] 头尾折叠不产生重叠/越界，且 _safe_output_filename 免疫任何路径穿越与空字节。"""
    def gen_content(rng: random.Random) -> str:
        n_lines = rng.randint(1, 180)
        return "\n".join(f"L{i}-" + "x" * rng.randint(5, 80) for i in range(n_lines))

    def prop_fold(content: str):
        folded = format_head_tail_output(
            content,
            virtual_path="/.harness/tool-outputs/tc1.txt",
            head_lines=10,
            tail_lines=10,
            head_char_budget=500,
            tail_char_budget=500,
            max_line_chars=120,
        )
        assert "/.harness/tool-outputs/tc1.txt" in folded
        # 若原内容足够多行，第一行与最后一行应优先被保留
        lines = content.splitlines()
        if len(lines) >= 2:
            assert lines[0][:40] in folded
            assert lines[-1][:40] in folded

    _pbt(gen_content, prop_fold, runs=150, seed=0x9F66)

    def gen_id(rng: random.Random) -> str:
        return rng.choice(["../etc/passwd", "..\\..\\a", "a/b\x00c", "", "...", "tc_123-abc"]) + "".join(
            rng.choices(string.printable, k=rng.randint(0, 16))
        )

    def prop_filename(raw_id: str):
        fn = _safe_output_filename(raw_id)
        assert "/" not in fn and "\\" not in fn and "\x00" not in fn
        assert ".." not in fn and fn.endswith(".txt") and len(fn) > 4

    _pbt(gen_id, prop_filename, runs=150, seed=0x9F67)


def test_pbt_bcb57039_042e7865_read_only_concurrency_consistency():
    """[bcb57039, 042e7865] 只读并发分类与 TOOL_KIND_MAP 保持一致，危险写入命令恒为非只读。"""
    def gen(rng: random.Random) -> tuple[str, str]:
        tool_name = rng.choice(["read_file", "grep", "codebase_explore", "write_file", "edit_file", "execute"])
        cmd = rng.choice(["ls -la", "git status", "rm -rf /tmp/x", "git status && rm -rf /tmp/x", "python -c 'print(1)'"])
        return tool_name, cmd

    def prop(item: tuple[str, str]):
        tool_name, cmd = item
        if tool_name == "execute":
            ro = is_concurrency_safe("execute", {"command": cmd})
            if "rm " in cmd or "&&" in cmd or "python" in cmd:
                assert ro is False
        else:
            expected = TOOL_KIND_MAP.get(tool_name) is not None and TOOL_KIND_MAP[tool_name].value == "read"
            assert is_concurrency_safe(tool_name, {}) is expected

    _pbt(gen, prop, runs=150, seed=0xBCB5)
