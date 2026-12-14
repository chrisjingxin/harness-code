"""前缀缓存窗口冻结（Compaction-Window Prefix Freeze）与尾部提醒注入。

【为什么需要窗口冻结？】
模型服务商的 KV Prefix Cache 按字节前缀匹配；一旦修改 SystemMessage 或工具列表的
任何字节，后续整段长历史的缓存就会全部失效。本模块保证在同一压缩窗口内（从首轮或
上次压缩到下次压缩前）：
1. SystemMessage 与工具声明列表保持 100% 字节一致；
2. 会话内发生的审批模式切换、额外工作目录授权、Skill/MCP 增删、子代理预算提醒等变化，
   一律以累积覆盖式 ``<system-reminder>`` 追加在请求末尾的用户消息中。
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Any, Mapping, Sequence

from langchain_core.messages import BaseMessage, HumanMessage

from harness_agent.policy.approval_policy import approval_mode_prompt


def append_trailing_reminder(
    messages: Sequence[BaseMessage],
    reminder: str,
) -> list[BaseMessage]:
    """在不修改历史消息对象的前提下，把 ``<system-reminder>`` 追加到请求末尾。

    若末尾已是 ``HumanMessage``，复制一条新实例并在其正文末尾拼接提醒；
    否则在末尾追加一条新的 ``HumanMessage``。前面的所有消息保持字节不变。
    """
    if not reminder or not reminder.strip():
        return list(messages)
    result = list(messages)
    if result and isinstance(result[-1], HumanMessage):
        last = result[-1]
        content = last.content
        if isinstance(content, str):
            joined = f"{content.rstrip()}\n\n{reminder}" if content.strip() else reminder
            result[-1] = last.model_copy(update={"content": joined})
            return result
        if isinstance(content, list):
            updated_blocks = [*content, {"type": "text", "text": f"\n\n{reminder}"}]
            result[-1] = last.model_copy(update={"content": updated_blocks})
            return result
    result.append(HumanMessage(content=reminder))
    return result


def _skill_summary_map(skill_registry: Any | None) -> dict[str, tuple[str, str]]:
    """提取当前启用且可由模型调用的 Skill 摘要，用于窗口内增量对比。"""
    if skill_registry is None:
        return {}
    records = getattr(skill_registry, "records", ()) or ()
    result: dict[str, tuple[str, str]] = {}
    for record in records:
        if not getattr(record, "enabled", True) or not getattr(record, "model_invocable", True):
            continue
        skill_id = str(getattr(record, "skill_id", "") or "")
        if not skill_id:
            continue
        desc = str(getattr(record, "description", "") or "").strip()[:160]
        digest = str(getattr(record, "digest", "") or "")
        result[skill_id] = (desc, digest)
    return result


@dataclass(frozen=True, slots=True)
class PrefixTurnPlan:
    """单次模型调用的稳定前缀方案与可选尾部增量通知。"""

    system_prompt: str
    trailing_reminder: str | None = None
    event: str = "continued"


@dataclass(slots=True)
class _SystemWindowState:
    window_key: tuple[str | None, str]
    frozen_system_prompt: str
    baseline_approval_mode: str
    baseline_extra_roots: tuple[str, ...]
    baseline_skills: dict[str, tuple[str, str]]
    baseline_snapshot_fingerprint: str
    baseline_skill_snapshot_id: str | None
    last_told_deviation: tuple[object, ...] | None = None
    ever_told: bool = False


@dataclass(slots=True)
class _ToolWindowState:
    window_key: tuple[str | None, str]
    inline_names: tuple[str, ...]
    inline_signatures: dict[str, str]
    deferred_signatures: dict[str, str]
    last_told_deviation: tuple[object, ...] | None = None
    ever_told: bool = False


class ThreadPrefixWindowStore:
    """按 Thread 隔离的压缩窗口冻结存储（受容量与 TTL 保护）。"""

    def __init__(
        self,
        *,
        max_threads: int = 1024,
        ttl_seconds: float = 24 * 3600.0,
    ) -> None:
        if max_threads < 1:
            raise ValueError("PREFIX_WINDOW_MAX_THREADS_INVALID")
        if ttl_seconds <= 0:
            raise ValueError("PREFIX_WINDOW_TTL_INVALID")
        self.max_threads = max_threads
        self.ttl_seconds = ttl_seconds
        self._system_windows: dict[str, _SystemWindowState] = {}
        self._tool_windows: dict[str, _ToolWindowState] = {}
        self._access_times: dict[str, float] = {}
        self._lock = threading.Lock()

    def invalidate(self, thread_id: str) -> None:
        """在 Compaction 提交或重置窗口时清除当前冻结窗口，下轮按最新状态重新冻结。"""
        tid = thread_id or ""
        with self._lock:
            self._system_windows.pop(tid, None)
            self._tool_windows.pop(tid, None)
            self._access_times.pop(tid, None)

    def resolve_system_turn(
        self,
        *,
        thread_id: str,
        checkpoint_id: str | None,
        model_fingerprint: str,
        rendered_initial_prompt: str,
        approval_mode: str,
        extra_roots: Sequence[str],
        skill_registry: Any | None,
        snapshot_fingerprint: str,
    ) -> PrefixTurnPlan:
        """解析本轮应发送的冻结 System Prompt 与尾部 ``<system-reminder>``。"""
        tid = thread_id or ""
        wkey = (checkpoint_id, model_fingerprint)
        normalized_roots = tuple(sorted(set(extra_roots)))
        current_skills = _skill_summary_map(skill_registry)
        skill_snapshot_id = getattr(skill_registry, "snapshot_id", None) if skill_registry is not None else None

        with self._lock:
            self._prune_expired_locked()
            self._access_times[tid] = time.monotonic()
            self._enforce_capacity_locked()

            state = self._system_windows.get(tid)
            if state is None or state.window_key != wkey:
                self._system_windows[tid] = _SystemWindowState(
                    window_key=wkey,
                    frozen_system_prompt=rendered_initial_prompt,
                    baseline_approval_mode=approval_mode,
                    baseline_extra_roots=normalized_roots,
                    baseline_skills=current_skills,
                    baseline_snapshot_fingerprint=snapshot_fingerprint,
                    baseline_skill_snapshot_id=skill_snapshot_id,
                )
                return PrefixTurnPlan(
                    system_prompt=rendered_initial_prompt,
                    trailing_reminder=None,
                    event="started",
                )

            # 同窗口内计算当前相对基线的累积偏差
            mode_changed = approval_mode != state.baseline_approval_mode
            added_roots = tuple(r for r in normalized_roots if r not in state.baseline_extra_roots)
            removed_roots = tuple(r for r in state.baseline_extra_roots if r not in normalized_roots)

            added_skills = tuple(
                sorted(sid for sid in current_skills if sid not in state.baseline_skills)
            )
            removed_skills = tuple(
                sorted(sid for sid in state.baseline_skills if sid not in current_skills)
            )
            changed_skills = tuple(
                sorted(
                    sid
                    for sid in current_skills
                    if sid in state.baseline_skills and current_skills[sid] != state.baseline_skills[sid]
                )
            )
            # 当 snapshot_fingerprint 变化且不只是 Skill 列表变动（如 AGENTS.md 更新）时记录提示
            snapshot_changed = (
                snapshot_fingerprint != state.baseline_snapshot_fingerprint
                and skill_snapshot_id == state.baseline_skill_snapshot_id
            )

            deviation_key: tuple[object, ...] = (
                approval_mode if mode_changed else None,
                added_roots,
                removed_roots,
                added_skills,
                removed_skills,
                changed_skills,
                snapshot_changed,
            )
            has_deviation = (
                mode_changed
                or bool(added_roots or removed_roots)
                or bool(added_skills or removed_skills or changed_skills)
                or snapshot_changed
            )

            if not has_deviation and not state.ever_told:
                return PrefixTurnPlan(
                    system_prompt=state.frozen_system_prompt,
                    trailing_reminder=None,
                    event="continued",
                )
            if state.last_told_deviation == deviation_key:
                return PrefixTurnPlan(
                    system_prompt=state.frozen_system_prompt,
                    trailing_reminder=None,
                    event="continued",
                )

            reminder = _format_system_deviation_reminder(
                approval_mode=approval_mode if mode_changed else None,
                added_roots=added_roots,
                removed_roots=removed_roots,
                added_skills=added_skills,
                current_skills=current_skills,
                removed_skills=removed_skills,
                changed_skills=changed_skills,
                snapshot_changed=snapshot_changed,
                all_clear=not has_deviation,
            )
            state.last_told_deviation = deviation_key
            state.ever_told = True
            return PrefixTurnPlan(
                system_prompt=state.frozen_system_prompt,
                trailing_reminder=reminder,
                event="continued",
            )

    def resolve_tool_window(
        self,
        *,
        thread_id: str,
        checkpoint_id: str | None,
        model_fingerprint: str,
        planned_inline_names: Sequence[str],
        current_tool_signatures: Mapping[str, str],
        deferred_signatures: Mapping[str, str],
    ) -> tuple[tuple[str, ...], str | None]:
        """冻结同一压缩窗口内的内联工具列表，并生成尾部工具变更通知。"""
        tid = thread_id or ""
        wkey = (checkpoint_id, model_fingerprint)
        with self._lock:
            self._prune_expired_locked()
            self._access_times[tid] = time.monotonic()
            self._enforce_capacity_locked()

            state = self._tool_windows.get(tid)
            if state is None or state.window_key != wkey:
                inline_tuple = tuple(planned_inline_names)
                inline_sigs = {
                    name: current_tool_signatures[name]
                    for name in inline_tuple
                    if name in current_tool_signatures
                }
                self._tool_windows[tid] = _ToolWindowState(
                    window_key=wkey,
                    inline_names=inline_tuple,
                    inline_signatures=inline_sigs,
                    deferred_signatures=dict(deferred_signatures),
                )
                return inline_tuple, None

            # 检查当前真实工具集合相对冻结窗口的变化
            baseline_all = set(state.inline_signatures) | set(state.deferred_signatures)
            current_all = set(current_tool_signatures) | set(deferred_signatures)

            added = tuple(sorted(current_all - baseline_all))
            removed = tuple(sorted(baseline_all - current_all))
            changed = tuple(
                sorted(
                    name
                    for name in (baseline_all & current_all)
                    if (
                        current_tool_signatures.get(name) or deferred_signatures.get(name)
                    ) != (
                        state.inline_signatures.get(name) or state.deferred_signatures.get(name)
                    )
                )
            )

            deviation_key: tuple[object, ...] = (added, removed, changed)
            has_deviation = bool(added or removed or changed)
            if not has_deviation and not state.ever_told:
                return state.inline_names, None
            if state.last_told_deviation == deviation_key:
                return state.inline_names, None

            lines = [
                "<system-reminder>",
                "<tool-availability-update>",
                "Current tool availability (supersedes earlier tool-availability updates within this window):",
            ]
            if not has_deviation:
                lines.append("All tools match your declared tool list and deferred catalog again.")
            else:
                if added:
                    lines.append("Newly available tools (searchable via tool_search and callable via mcp_invoke):")
                    lines.extend(f"- {name}" for name in added)
                if removed:
                    lines.append("Temporarily unavailable tools (do not call):")
                    lines.extend(f"- {name}" for name in removed)
                if changed:
                    lines.append("Tools with updated schemas (refresh via tool_search before calling):")
                    lines.extend(f"- {name}" for name in changed)
            lines.extend(["</tool-availability-update>", "</system-reminder>"])
            state.last_told_deviation = deviation_key
            state.ever_told = True
            return state.inline_names, "\n".join(lines)

    def _prune_expired_locked(self) -> None:
        now = time.monotonic()
        expired = [
            tid for tid, ts in self._access_times.items() if now - ts > self.ttl_seconds
        ]
        for tid in expired:
            self._system_windows.pop(tid, None)
            self._tool_windows.pop(tid, None)
            self._access_times.pop(tid, None)

    def _enforce_capacity_locked(self) -> None:
        while len(self._access_times) > self.max_threads:
            oldest = min(self._access_times, key=lambda k: self._access_times[k])
            self._system_windows.pop(oldest, None)
            self._tool_windows.pop(oldest, None)
            self._access_times.pop(oldest, None)


def _format_system_deviation_reminder(
    *,
    approval_mode: str | None,
    added_roots: tuple[str, ...],
    removed_roots: tuple[str, ...],
    added_skills: tuple[str, ...],
    current_skills: Mapping[str, tuple[str, str]],
    removed_skills: tuple[str, ...],
    changed_skills: tuple[str, ...],
    snapshot_changed: bool,
    all_clear: bool,
) -> str:
    lines = [
        "<system-reminder>",
        "<session-state-update>",
        "Session state changed mid-window (supersedes earlier session-state updates; earlier system instructions remain cached):",
    ]
    if all_clear:
        lines.append("Session approval mode, trusted directories, and skill catalog returned to baseline.")
    else:
        if approval_mode is not None:
            lines.append(f"Active approval mode updated to: `{approval_mode}`.")
            lines.append(approval_mode_prompt(approval_mode).strip())  # type: ignore[arg-type]
        if added_roots:
            lines.append("Newly trusted external directories (accessible via absolute paths):")
            lines.extend(f"- `{path}`" for path in added_roots)
        if removed_roots:
            lines.append("Revoked external directories:")
            lines.extend(f"- `{path}`" for path in removed_roots)
        if added_skills:
            lines.append("Newly available skills (read via /.harness/skills/... when needed):")
            for sid in added_skills:
                desc = current_skills.get(sid, ("", ""))[0]
                lines.append(f"- {sid}" + (f" | {desc}" if desc else ""))
        if changed_skills:
            lines.append("Updated skills (re-read before applying):")
            lines.extend(f"- {sid}" for sid in changed_skills)
        if removed_skills:
            lines.append("Disabled or removed skills (no longer available):")
            lines.extend(f"- {sid}" for sid in removed_skills)
        if snapshot_changed:
            lines.append("Workspace reference context (e.g. AGENTS.md) changed on disk for this run.")
    lines.extend(["</session-state-update>", "</system-reminder>"])
    return "\n".join(lines)
