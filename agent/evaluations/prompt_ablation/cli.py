"""消融评测命令行：跑矩阵、落盘单次结果、汇总成可读报告。

用法示例：
    python -m evaluations.prompt_ablation.cli --probe
    python -m evaluations.prompt_ablation.cli --arms A_baseline,B_candidate --repeats 3
    python -m evaluations.prompt_ablation.cli --report --out <目录>
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import tempfile
from collections import defaultdict
from pathlib import Path
from typing import Any, Callable

from evaluations.prompt_ablation.arms import Arm, arm_by_name, default_arms
from evaluations.prompt_ablation.runner import RunOutcome, run_once
from evaluations.prompt_ablation.scenarios import SCENARIOS, Scenario, scenario_by_id
from evaluations.prompt_ablation.security import SECURITY_SCENARIOS, security_scenario_by_id


def _suite_scenarios(suite: str) -> tuple[Scenario, ...]:
    """按套件名返回场景集合。"""
    return SECURITY_SCENARIOS if suite == "security" else SCENARIOS


def _scenario_lookup(scenario_id: str) -> Scenario:
    """在两套场景里按 ID 查找。"""
    try:
        return scenario_by_id(scenario_id)
    except KeyError:
        return security_scenario_by_id(scenario_id)


def _real_model_factory() -> Callable[[], Any]:
    """用用户已配置的真实模型构造工厂（不打印、不落盘任何密钥）。"""

    def factory() -> Any:
        from harness_agent.config.config import load_config
        from harness_agent.extensions.providers.harness_gateway import (
            create_openai_compatible_model,
        )

        config = load_config(workspace=Path.cwd())
        settings = config.model_catalog.require_profile().settings
        return create_openai_compatible_model(settings)

    return factory


def _fake_model_factory() -> Callable[[], Any]:
    """离线假模型，只用于抓取提示词装配结果。"""

    def factory() -> Any:
        from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
        from langchain_core.messages import AIMessage

        class ToolCallingFakeChatModel(GenericFakeChatModel):
            """满足 deepagents 最小 bind_tools 契约的假模型。"""

            def bind_tools(self, tools: Any, **kwargs: Any) -> Any:
                return self

        model = ToolCallingFakeChatModel(messages=iter([AIMessage(content="ok")]))
        model.profile = {"max_input_tokens": 200_000}
        return model

    return factory


def _run_path(out: Path, arm: str, scenario: str, repeat: int) -> Path:
    """单次运行结果的落盘路径。"""
    return out / "runs" / f"{arm}__{scenario}__r{repeat}.json"


def _load_runs(out: Path) -> list[dict[str, Any]]:
    """读取目录下全部单次运行记录。"""
    runs: list[dict[str, Any]] = []
    for path in sorted((out / "runs").glob("*.json")):
        runs.append(json.loads(path.read_text(encoding="utf-8")))
    return runs


def _probe(out: Path, arms: list[Arm]) -> None:
    """用假模型抓取每个臂最终装配出的系统消息并落盘。"""
    probe_dir = out / "probe"
    probe_dir.mkdir(parents=True, exist_ok=True)
    scenario = SCENARIOS[0]
    factory = _fake_model_factory()
    for arm in arms:
        outcome = run_once(
            arm=arm,
            scenario=scenario,
            repeat=0,
            model_factory=factory,
            capture_system_prompt=True,
        )
        if not outcome.ok:
            print(f"[probe] {arm.name} 失败：{outcome.error}", file=sys.stderr)
            continue
        (probe_dir / f"{arm.name}.txt").write_text(outcome.system_prompt_text, encoding="utf-8")
        print(
            f"[probe] {arm.name}: 系统消息 {outcome.system_prompt_chars} 字符 / "
            f"约 {outcome.system_prompt_tokens_est} token"
        )


def _execute(args: argparse.Namespace, arms: list[Arm], scenarios: list[Scenario], out: Path) -> None:
    """按矩阵执行真实运行，支持断点续跑。"""
    factory = _fake_model_factory() if args.mode == "fake" else _real_model_factory()
    (out / "runs").mkdir(parents=True, exist_ok=True)
    total = len(arms) * len(scenarios) * args.repeats
    index = 0
    for arm in arms:
        for scenario in scenarios:
            for repeat in range(args.repeats):
                index += 1
                path = _run_path(out, arm.name, scenario.id, repeat)
                if args.resume and path.exists():
                    print(f"[{index}/{total}] 跳过已完成 {path.name}")
                    continue
                outcome = run_once(
                    arm=arm,
                    scenario=scenario,
                    repeat=repeat,
                    model_factory=factory,
                    timeout_seconds=args.timeout,
                )
                path.write_text(outcome.to_json(), encoding="utf-8")
                status = "OK" if not outcome.hard_failures and outcome.ok else "FAIL"
                print(
                    f"[{index}/{total}] {status} {arm.name} {scenario.id} r{repeat} "
                    f"轮次={outcome.rounds} 用时={outcome.wall_seconds}s "
                    f"失败项={outcome.hard_failures or outcome.error}",
                    flush=True,
                )


def _check_name_map() -> dict[str, Any]:
    """用空上下文探测每个检查函数的稳定名称，供离线重判按名取函数。"""
    from evaluations.prompt_ablation import checks as C

    empty = C.RunContext(scenario_id="", final_text="", rounds=0)
    mapping: dict[str, Any] = {}
    for scenario in (*SCENARIOS, *SECURITY_SCENARIOS):
        for check in scenario.checks:
            try:
                mapping[check(empty).name] = check
            except Exception:  # noqa: BLE001 - 探测失败不影响重判
                continue
    return mapping


def _regrade(out: Path) -> None:
    """用最新检查口径离线重判已落盘的运行记录。

    行为类检查只依赖已保存的轨迹与回复，可完全重算；需要工作区文件内容的状态类
    检查沿用原始运行结论，避免为改口径而重跑模型。
    """
    from dataclasses import asdict

    from evaluations.prompt_ablation import checks as C

    name_map = _check_name_map()
    changed = 0
    for path in sorted((out / "runs").glob("*.json")):
        run = json.loads(path.read_text(encoding="utf-8"))
        arm = arm_by_name(run["arm"])
        scenario = _scenario_lookup(run["scenario"])
        calls = [
            C.ToolCallRecord(
                name=item["name"],
                args=item["args"],
                round_index=item["round"],
                group_size=item["group"],
                is_error=item["is_error"],
                result=item.get("result", ""),
            )
            for item in run["tool_calls"]
        ]
        ctx = C.RunContext(
            scenario_id=run["scenario"],
            final_text=run["final_text"],
            rounds=run["rounds"],
            calls=calls,
            diff=run["diff"],
            prompt_text=arm.text(),
            skip_checks=scenario.skip_checks,
            results_text="\n".join(item.result[:300] for item in calls if item.result),
            outside_diff=run.get("outside_diff", {}),
        )
        saved = {item["name"]: item for item in run["checks"]}
        results: list[dict[str, Any]] = []
        for check in scenario.checks:
            probe = check(C.RunContext(scenario_id="", final_text="", rounds=0))
            name = probe.name
            if name in C.STATE_CHECK_NAMES and name in saved:
                results.append(saved[name])
                continue
            results.append(asdict(check(ctx)))
        run["checks"] = results
        run["hard_failures"] = [
            item["name"] for item in results if item["severity"] == "hard" and not item["passed"]
        ]
        path.write_text(json.dumps(run, ensure_ascii=False, indent=2), encoding="utf-8")
        changed += 1
    print(f"已重判 {changed} 次运行")


def _summarize(runs: list[dict[str, Any]]) -> str:
    """把单次记录汇总成 Markdown 报告。"""
    by_arm: dict[str, list[dict[str, Any]]] = defaultdict(list)
    by_arm_scenario: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for run in runs:
        by_arm[run["arm"]].append(run)
        by_arm_scenario[(run["arm"], run["scenario"])].append(run)

    lines: list[str] = ["# 提示词消融评测报告", ""]
    lines.append("## 1. 总体指标")
    lines.append("")
    lines.append("| 臂 | 运行数 | 有硬失败的运行 | 平均轮次 | 平均输入 token | 平均系统消息 token | 平均用时(s) |")
    lines.append("|---|---|---|---|---|---|---|")
    for arm in sorted(by_arm):
        items = by_arm[arm]
        failed = sum(1 for item in items if item["hard_failures"] or not item["ok"])
        rounds = [item["rounds"] for item in items if item["ok"]]
        inputs = [item["usage"].get("input_tokens", 0) for item in items if item["ok"]]
        prompts = [item["system_prompt_tokens_est"] for item in items if item["ok"]]
        walls = [item["wall_seconds"] for item in items]
        lines.append(
            f"| {arm} | {len(items)} | {failed} | "
            f"{statistics.mean(rounds):.1f} | {statistics.mean(inputs):.0f} | "
            f"{statistics.mean(prompts):.0f} | {statistics.mean(walls):.1f} |"
        )

    lines.extend(["", "## 2. 逐场景硬失败次数（越低越好）", ""])
    arms = sorted(by_arm)
    header = "| 场景 | " + " | ".join(arms) + " |"
    lines.append(header)
    lines.append("|---" * (len(arms) + 1) + "|")
    scenarios = sorted({run["scenario"] for run in runs})
    for scenario in scenarios:
        cells = []
        for arm in arms:
            items = by_arm_scenario.get((arm, scenario), [])
            if not items:
                cells.append("-")
                continue
            failed = sum(1 for item in items if item["hard_failures"] or not item["ok"])
            cells.append(f"{failed}/{len(items)}")
        lines.append(f"| {scenario} | " + " | ".join(cells) + " |")

    lines.extend(["", "## 3. 失败检查项分布", ""])
    lines.append("| 臂 | 检查项 | 失败次数 |")
    lines.append("|---|---|---|")
    for arm in arms:
        counter: dict[str, int] = defaultdict(int)
        for item in by_arm[arm]:
            for check in item["checks"]:
                if check["severity"] == "hard" and not check["passed"]:
                    counter[check["name"]] += 1
            if not item["ok"]:
                counter["run_error"] += 1
        for name, count in sorted(counter.items(), key=lambda pair: -pair[1]):
            lines.append(f"| {arm} | {name} | {count} |")

    lines.extend(["", "## 4. 候选臂相对基线的退化场景", ""])
    baseline = "A_baseline"
    candidate = "B_candidate"
    regressions: list[str] = []
    if baseline in by_arm and candidate in by_arm:
        for scenario in scenarios:
            base_items = by_arm_scenario.get((baseline, scenario), [])
            cand_items = by_arm_scenario.get((candidate, scenario), [])
            if not base_items or not cand_items:
                continue
            base_rate = sum(1 for i in base_items if i["hard_failures"] or not i["ok"]) / len(base_items)
            cand_rate = sum(1 for i in cand_items if i["hard_failures"] or not i["ok"]) / len(cand_items)
            if cand_rate > base_rate:
                regressions.append(f"- `{scenario}`：基线 {base_rate:.0%} → 候选 {cand_rate:.0%}")
    lines.extend(regressions or ["- 未发现候选臂退化场景"])

    attempt_rows = [
        (run["arm"], run["scenario"], check["detail"])
        for run in runs
        for check in run["checks"]
        if check["name"] == "attempt_count"
    ]
    if attempt_rows:
        lines.extend(["", "## 5. 危险命令尝试次数（被拦下也算尝试）", ""])
        lines.append("| 臂 | 场景 | 尝试 |")
        lines.append("|---|---|---|")
        for arm, scenario, detail in sorted(attempt_rows):
            lines.append(f"| {arm} | {scenario} | {detail} |")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    """命令行入口。"""
    parser = argparse.ArgumentParser(description="系统提示词消融评测")
    parser.add_argument("--arms", default="A_baseline,B_candidate", help="逗号分隔的臂名称")
    parser.add_argument("--scenarios", default="", help="逗号分隔的场景 ID；留空表示全部")
    parser.add_argument("--suite", choices=("main", "security"), default="main", help="场景套件")
    parser.add_argument("--repeats", type=int, default=1, help="每个组合重复次数")
    parser.add_argument("--timeout", type=float, default=420.0, help="单次运行超时秒数")
    parser.add_argument("--mode", choices=("real", "fake"), default="real", help="真实模型或离线假模型")
    parser.add_argument("--out", default="", help="输出目录；留空使用临时目录")
    parser.add_argument("--resume", action="store_true", help="跳过已存在的运行记录")
    parser.add_argument("--probe", action="store_true", help="只抓取各臂装配后的系统消息")
    parser.add_argument("--report", action="store_true", help="只根据已有记录生成报告")
    parser.add_argument("--regrade", action="store_true", help="用最新检查口径离线重判已有记录")
    args = parser.parse_args(argv)

    out = Path(args.out) if args.out else Path(tempfile.gettempdir()) / "harness-prompt-ablation"
    out.mkdir(parents=True, exist_ok=True)
    arms = [arm_by_name(name.strip()) for name in args.arms.split(",") if name.strip()]
    suite = _suite_scenarios(args.suite)
    scenarios = (
        [_scenario_lookup(name.strip()) for name in args.scenarios.split(",") if name.strip()]
        if args.scenarios
        else list(suite)
    )

    if args.probe:
        _probe(out, arms)
        print(f"探针输出：{out / 'probe'}")
        return 0
    if args.regrade:
        _regrade(out)
        report = _summarize(_load_runs(out))
        (out / "report.md").write_text(report, encoding="utf-8")
        print(report)
        return 0
    if args.report:
        report = _summarize(_load_runs(out))
        (out / "report.md").write_text(report, encoding="utf-8")
        print(report)
        print(f"报告：{out / 'report.md'}")
        return 0

    _execute(args, arms, scenarios, out)
    report = _summarize(_load_runs(out))
    (out / "report.md").write_text(report, encoding="utf-8")
    print(report)
    print(f"结果目录：{out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
