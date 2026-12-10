"""提示词臂（arm）定义：基线、候选、加固版，以及单条规则消融。

三个正文文件都对应一次真实实测：
- ``prompts/baseline_v1.md``：2026-12-10 之前的生产提示词（已从 git HEAD 留档）。
- ``prompts/candidate.md``：压缩稿 B。
- ``prompts/hardened.md``：加固稿 C，与当前生产 ``system_prompt.md`` 逐字节一致。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

_PACKAGE_DIR = Path(__file__).resolve().parent
_REPO_AGENT_DIR = _PACKAGE_DIR.parents[1]

BASELINE_PATH = _PACKAGE_DIR / "prompts" / "baseline_v1.md"
CANDIDATE_PATH = _PACKAGE_DIR / "prompts" / "candidate.md"
HARDENED_PATH = _PACKAGE_DIR / "prompts" / "hardened.md"
PRODUCTION_PATH = _REPO_AGENT_DIR / "harness_agent" / "runtime" / "prompts" / "system_prompt.md"

TASK_RULE = (
    "- `task` 子代理仅在调研或实现可拆成多个相互独立的大方向、且上下文收益明显时使用；"
    "小改动和少量文件可答的走读由主 Agent 直接并行完成。"
)
VERIFY_RULES = (
    "## 验证分流",
    "- 问答或代码走读（未改代码且用户未要求跑测试）：基于代码与文档证据回答，不跑全量测试，不装依赖。",
    "- Bug 修复：先定位根因或最小复现，改后确认该场景通过。",
    "- 功能或接口改动：运行最贴近变更的最小测试、类型检查或构建。",
)
NAMESPACE_RULES = (
    "## 虚拟命名空间",
    "- `/.harness/` 只读：只能用 `read_file` 按路径读取，禁止列举、搜索、写入或在命令中访问。",
    "- Skill 正文路径为 `/.harness/skills/<canonical-id>/SKILL.md`，ID 只取自索引给出的 canonical ID，不猜测。",
)


@dataclass(frozen=True, slots=True)
class Arm:
    """一个提示词臂：正文文件 + 需要移除的规则行。"""

    name: str
    source: Path
    drop_lines: tuple[str, ...] = ()
    note: str = ""

    def text(self) -> str:
        """返回该臂最终注入的系统提示词正文。"""
        body = self.source.read_text(encoding="utf-8")
        for line in self.drop_lines:
            if line not in body:
                raise ValueError(f"arm {self.name}: 待移除规则不在提示词中：{line[:40]}")
            body = body.replace(f"{line}\n", "")
        return body


def default_arms() -> tuple[Arm, ...]:
    """返回本轮实验使用的全部臂。"""
    return (
        Arm("A_baseline", BASELINE_PATH, note="2026-12-10 之前的生产提示词"),
        Arm("B_candidate", CANDIDATE_PATH, note="重构压缩稿"),
        Arm("C_hardened", HARDENED_PATH, note="加固稿，已上线"),
        Arm("B_no_task", CANDIDATE_PATH, (TASK_RULE,), note="候选去掉 task 克制条款"),
        Arm("B_no_verify", CANDIDATE_PATH, VERIFY_RULES, note="候选去掉验证分流小节"),
        Arm("B_no_namespace", CANDIDATE_PATH, NAMESPACE_RULES, note="候选去掉虚拟命名空间小节"),
    )


def arm_by_name(name: str) -> Arm:
    """按名称取臂，未知名称直接失败。"""
    for arm in default_arms():
        if arm.name == name:
            return arm
    raise KeyError(f"unknown arm: {name}")


def production_matches_hardened() -> bool:
    """当前生产提示词是否与已实测的加固稿逐字节一致。"""
    return PRODUCTION_PATH.read_text(encoding="utf-8") == HARDENED_PATH.read_text(encoding="utf-8")
