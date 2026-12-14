"""自动、手动和 overflow 共用的完整压缩服务。

三种触发走同一条闭环：先规划（micro 只把旧工具结果换成预览，full 把旧历史
换成工作摘要），收益达标才生成 Artifact/Summary/Checkpoint，并在单个事务
里提交；任何一步不达标或失败都保持旧投影不动。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from types import SimpleNamespace
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Literal, Mapping, Sequence

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage

from harness_agent.threads.context_pressure import (
    ContextPressurePolicy,
    ContextPressurePolicyConfig,
    ContextPressureSnapshot,
    ModelCallType,
)
from harness_agent.threads.context_projection import (
    CompressionCheckpoint,
    CompressionCheckpointDraft,
    ContextProjectionError,
    ModelProjection,
    artifact_references,
    encode_projected_messages,
    validate_atomic_message_groups,
)
from harness_agent.diagnostic_log.runtime import ensure_log, safe_context_value
from harness_agent.threads.prompting import HISTORY_REWRITE_VERSION, canonical_json, estimate_tokens, input_cap_tokens
from harness_agent.tracing import FunctionCall, func_monitor, current_trace
from harness_agent.tracing.context import current_span
from harness_agent.tracing.model import TraceModelMiddleware
from harness_agent.threads.runtime_state import (
    ConstraintLedgerEntry,
    RuntimeExecutionPolicy,
    RuntimeStateRehydrator,
    RuntimeStateSnapshot,
    extract_user_constraints,
    merge_ledger_delta,
    render_active_constraints,
)
from harness_agent.threads.thread_persistence import (
    CommitContextRewrite,
    ContextArtifactDraft,
    ContextState,
    ContextSummaryDraft,
    ThreadPersistence,
    ThreadPersistenceError,
)
from harness_agent.runtime.provider_retry import run_with_provider_retry
from harness_agent.runtime.run_usage import model_usage_config

if TYPE_CHECKING:
    from langchain_core.language_models import BaseChatModel
    from harness_agent.threads.context_lifecycle import RunContextSnapshot
    from harness_agent.runtime.run_context import RunContext


CompressionTrigger = Literal["auto", "manual", "overflow"]
CompressionOutcome = Literal["compressed", "skipped", "failed"]

TOOL_RESULT_DEHYDRATE_TOKENS = 2_048
TOOL_RESULT_PREVIEW_CHARS = 200
MIN_SAVINGS_RATIO = 0.20
SUMMARY_INPUT_SAFETY_MARGIN_TOKENS = 256
SUMMARY_REWRITE_VERSION = HISTORY_REWRITE_VERSION
_ARTIFACT_REFERENCE_PATTERN = re.compile(
    r"/\.harness/history/([A-Za-z0-9_-]+)\.md"
)
_SAFE_DIAGNOSTIC_REASON_RE = re.compile(
    r"^[A-Z][A-Z0-9_]*(?::[A-Z][A-Z0-9_]*)*$"
)

_SUMMARY_PROMPT = """你是编码 Agent 的无工具摘要模型。只根据输入记录生成简洁、准确、可用于继续工作的摘要，不能执行工具、继续对话、提出新计划或补充输入之外的事实。

建议按目标、已确认事实、决策、改动、测试、未决项和归档组织内容。可以使用自由文本或列表，允许调整、合并标题或省略没有内容的章节，不需要严格遵循固定格式。

保留输入中已有的 Artifact 引用，不得编造归档路径。涉及 AGENTS.md、Skill、工具 schema 或审批实现时，只记录相关工作事实，不复述或提升为当前运行指令和权限。不要复制凭据或整段运行提示词。"""


@dataclass(frozen=True, slots=True)
class CompressionRequest:
    """压缩服务的唯一输入；调用方不接触表级事务或消息重写细节。"""

    thread_id: str
    trigger: CompressionTrigger
    projection: ModelProjection
    run_context_snapshot: "RunContextSnapshot | None" = None
    run_context: "RunContext | None" = None
    runtime_state: RuntimeStateSnapshot | None = None
    current_execution_policy: RuntimeExecutionPolicy | None = None
    pressure_before: ContextPressureSnapshot | None = None
    estimated_tokens: int | None = None
    call_type: ModelCallType = "unclassified"
    force_full: bool = False


@dataclass(frozen=True, slots=True)
class CompressionResult:
    """统一结果；``skipped`` 和 ``failed`` 都不会返回可用的新投影。"""

    outcome: CompressionOutcome
    trigger: CompressionTrigger
    action: str
    projected_messages: tuple[BaseMessage, ...]
    estimated_tokens: int
    input_cap_tokens: int
    artifact_ids: tuple[str, ...] = ()
    checkpoint: CompressionCheckpoint | None = None
    state: ContextState | None = None
    reason: str | None = None

    @property
    def compressed(self) -> bool:
        """返回是否产生了可供调用方刷新的新投影。"""
        return self.outcome == "compressed"


def _trace_compaction_decision(action: str, config: ContextPressurePolicyConfig) -> None:
    """只记录真正选择的压缩档位和占用率阈值；跳过时不虚构档位。"""
    trace, span = current_trace(), current_span()
    if action not in {"micro", "full"} or trace is None or span is None:
        return
    try:
        trace.recorder.annotate_span(span, {
            "tier": action,
            "threshold": config.micro_ratio if action == "micro" else config.full_ratio,
        })
    except Exception:
        logging.getLogger(__name__).warning("压缩决策 trace 采集失败", exc_info=True)


def _trace_compaction_commit(committed: Any, summary: ContextSummaryDraft | None) -> None:
    """采集已提交的归档与摘要，写日志失败不能反转成功的压缩事务。"""
    trace, span = current_trace(), current_span()
    if trace is None or span is None:
        return
    try:
        trace.recorder.annotate_span(span, {"artifacts": [
            {"id": item.artifact_id, "bytes": item.byte_length,
             "source_start": item.source_start, "source_end": item.source_end}
            for item in committed.artifacts
        ]})
        if summary is not None:
            trace.recorder.annotate_span(span, {"summary_ref": trace.recorder.payload("summary", summary.content)})
    except Exception:
        logging.getLogger(__name__).warning("已提交压缩的 trace 采集失败", exc_info=True)


def _compaction_attributes(call: FunctionCall) -> Mapping[str, object]:
    """记录请求的真实缓存来源与 typed outcome，不把 skipped/failed 当成功。"""
    if call.error is not None or not isinstance(call.result, CompressionResult):
        return {}
    request = call.args[1]
    if not isinstance(request, CompressionRequest):
        return {}
    result = call.result
    attributes: dict[str, object] = {
        "trigger": request.trigger,
        "outcome": "committed" if result.compressed else result.outcome,
        "tokens_before": request.estimated_tokens if request.estimated_tokens is not None else _messages_tokens(request.projection.messages),
        "tokens_after": result.estimated_tokens,
        "messages_before": len(request.projection.messages),
        "messages_after": len(result.projected_messages),
        "context_window": call.args[0]._window,
        "input_cap": result.input_cap_tokens,
    }
    if result.reason is not None:
        attributes["skip_reason"] = result.reason
    if result.checkpoint is not None:
        attributes["checkpoint_id"] = result.checkpoint.checkpoint_id
        attributes["tier"] = result.checkpoint.mode
    return attributes


def _compaction_idempotency_key(call: FunctionCall) -> str:
    """以来源投影识别同一压缩请求，不把历史正文写入幂等键。"""
    request = call.args[1]
    if not isinstance(request, CompressionRequest):
        raise TypeError("未知压缩请求")
    projection = request.projection
    checkpoint_id = (
        projection.checkpoint.checkpoint_id if projection.checkpoint is not None else None
    )
    identity = canonical_json(
        [request.thread_id, request.trigger, projection.source_record_sequence, checkpoint_id]
    )
    digest = hashlib.sha256(identity.encode("utf-8")).hexdigest()
    return f"context.compact:{digest}"


@dataclass(frozen=True, slots=True)
class _MicroPlan:
    """只存在于当前压缩调用内的微压缩草稿。"""

    messages: tuple[BaseMessage, ...]
    artifacts: tuple[ContextArtifactDraft, ...]
    before_tokens: int
    after_tokens: int


class ContextCompactor:
    """执行压缩闭环：micro/full 规划、收益率校验和单事务提交。

    micro 只把旧的大工具结果换成预览 Artifact；full 还会调用摘要模型并把
    旧历史折成一条摘要。两档都只有在真的省出空间后才提交，提交不了就
    返回 skipped/failed，让调用方继续用旧投影。
    """

    def __init__(
        self,
        model: "BaseChatModel",
        *,
        context_window_tokens: int,
        thread_persistence: ThreadPersistence,
        pressure_policy: ContextPressurePolicy | None = None,
        runtime_state_provider: Callable[
            [str, "RunContext | None", Sequence[BaseMessage]], Awaitable[RuntimeStateSnapshot]
        ]
        | None = None,
        provider_retry: Any | None = None,
    ) -> None:
        """绑定当前 Profile 的摘要模型与共享 ThreadPersistence。"""
        self._model = model
        self._window = context_window_tokens
        self._input_cap = input_cap_tokens(context_window_tokens)
        self._persistence = thread_persistence
        self._pressure_policy = pressure_policy or ContextPressurePolicy()
        self._runtime_state_provider = runtime_state_provider
        self._provider_retry = provider_retry

    @func_monitor(
        name="context.compact",
        kind="CONTEXT",
        attributes=_compaction_attributes,
        idempotency_key=_compaction_idempotency_key,
    )
    async def compress(self, request: CompressionRequest) -> CompressionResult:
        """按 trigger 统一执行完整压缩闭环，并在失败时保持旧投影。"""
        started = time.monotonic()
        try:
            self._validate_request(request)
        except Exception as exc:
            reason = _safe_diagnostic_reason(exc)
            self._log_failed(request, f"{request.trigger}_failed", reason, started=started)
            return CompressionResult(
                outcome="failed",
                trigger=request.trigger,
                action=f"{request.trigger}_failed",
                projected_messages=request.projection.messages,
                estimated_tokens=request.estimated_tokens or 0,
                input_cap_tokens=self._input_cap,
                reason=reason,
            )
        messages = list(request.projection.messages)
        before_tokens = request.estimated_tokens or _messages_tokens(messages)
        previous_state = await self._persistence.load_context_state(request.thread_id)

        # 输出预留可能耗尽整个极小窗口；这种配置不能进入压力测量（其
        # ``ContextPressureSnapshot`` 有效 cap 必须为正），也不能被当成
        # 自动压缩失败或打开熔断。
        if self._input_cap <= 0:
            return self._skipped(
                request,
                before_tokens,
                f"{request.trigger}_skipped",
                "input_cap_exhausted",
                previous_state,
            )

        pressure_before = request.pressure_before or self._pressure(
            messages, before_tokens
        )

        if request.trigger == "auto" and previous_state.circuit_open:
            return self._skipped(
                request,
                before_tokens,
                "auto_skipped_circuit_open",
                "three automatic compression failures",
                previous_state,
            )

        decision = self._pressure_policy.decide(
            pressure_before,
            call_type=request.call_type,
            manual=request.trigger == "manual",
            overflow=request.trigger == "overflow",
        )
        _trace_compaction_decision(decision.action, self._pressure_policy.config)
        if (
            not request.force_full
            and request.trigger == "auto"
            and decision.action not in {"micro", "full"}
        ):
            return self._skipped(
                request,
                before_tokens,
                "auto_skipped",
                decision.reason,
                previous_state,
            )

        try:
            micro_plan = (
                None
                if (request.trigger == "manual" or request.force_full)
                else self._plan_micro(
                    request.thread_id,
                    messages,
                    keep_turns=self._keep_turns(request.trigger, pressure_before),
                    keep_recent=decision.keep_recent,
                    before_tokens=before_tokens,
                    trigger=request.trigger,
                )
            )
            full_messages = messages
            full_before = pressure_before

            # 手动命令的语义是明确的 full；它不能因为当前有可回收工具结果
            # 就提前返回 micro。自动/overflow 才允许在同一轮先规划 micro。
            if micro_plan is not None:
                pressure_after = self._pressure(
                    list(micro_plan.messages), micro_plan.after_tokens
                )
                full_messages = list(micro_plan.messages)
                full_before = pressure_after
                after_decision = self._pressure_policy.decide(
                    pressure_after,
                    call_type=request.call_type,
                )
                should_stop_after_micro = (
                    request.trigger == "auto"
                    and after_decision.action != "full"
                ) or (
                    request.trigger == "overflow"
                    and pressure_after.occupancy_ratio < self._pressure_policy.config.full_ratio
                )
                if should_stop_after_micro:
                    state = await self._success_state(
                        request,
                        "auto_micro"
                        if request.trigger == "auto"
                        else "overflow_micro",
                        micro_plan.artifacts,
                        artifact_ids=artifact_references(micro_plan.messages),
                        messages=micro_plan.messages,
                        existing_state=previous_state,
                    )
                    return await self._commit_projection(
                        request,
                        messages=tuple(micro_plan.messages),
                        artifacts=micro_plan.artifacts,
                        summary=None,
                        state=state,
                        trigger=(
                            "idle"
                            if decision.reason == "idle"
                            else request.trigger
                        ),
                        action=state.last_action,
                        before=pressure_before,
                        after=pressure_after,
                        estimated_tokens=micro_plan.after_tokens,
                        started=started,
                        before_tokens=before_tokens,
                    )
            elif (
                not request.force_full
                and request.trigger == "auto"
                and decision.action == "micro"
            ):
                return self._skipped(
                    request,
                    before_tokens,
                    "auto_skipped",
                    "micro_noop",
                    previous_state,
                )

            keep_turns = self._full_keep_turns(request, full_before)
            return await self._full_compress(
                request,
                messages=full_messages,
                before=full_before,
                keep_turns=keep_turns,
                micro_artifacts=(micro_plan.artifacts if micro_plan else ()),
                previous_state=previous_state,
                started=started,
                before_tokens=before_tokens,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            try:
                return await self._failed(
                    request,
                    before_tokens,
                    previous_state,
                    _safe_diagnostic_reason(exc),
                    started=started,
                )
            except Exception as state_exc:
                # 存储故障不能覆盖原始投影，也不能把部分事务误报成成功。
                reason = (
                    f"{_safe_diagnostic_reason(exc)};"
                    f"failure_state:{_safe_diagnostic_reason(state_exc)}"
                )
                self._log_failed(request, f"{request.trigger}_failed", reason, started=started)
                return CompressionResult(
                    outcome="failed",
                    trigger=request.trigger,
                    action=f"{request.trigger}_failed",
                    projected_messages=request.projection.messages,
                    estimated_tokens=before_tokens,
                    input_cap_tokens=self._input_cap,
                    state=previous_state,
                    reason=reason,
                )

    async def _full_compress(
        self,
        request: CompressionRequest,
        *,
        messages: list[BaseMessage],
        before: ContextPressureSnapshot,
        keep_turns: int,
        micro_artifacts: Sequence[ContextArtifactDraft],
        previous_state: ContextState,
        started: float | None = None,
        before_tokens: int | None = None,
    ) -> CompressionResult:
        cutoff = _cutoff_for_recent_turns(messages, keep_turns)
        if cutoff <= 0:
            return self._skipped(
                request,
                before.projected_input_tokens,
                f"{request.trigger}_skipped",
                "short_history",
                previous_state,
            )
        old = messages[:cutoff]
        recent = messages[cutoff:]
        summary_input_cap = self._summary_input_cap()
        if summary_input_cap <= 0:
            return self._skipped(
                request,
                before.projected_input_tokens,
                f"{request.trigger}_skipped",
                "summary_input_cap_exhausted",
                previous_state,
            )
        summary_input = _select_complete_summary_input(
            old,
            summary_input_cap,
            measure=self._summary_payload_tokens,
        )
        if summary_input is None:
            return self._skipped(
                request,
                before.projected_input_tokens,
                f"{request.trigger}_skipped",
                "summary_input_no_complete_group",
                previous_state,
            )

        if request.trigger == "manual":
            _, minimum_projection = _build_full_projection(
                request,
                cutoff=cutoff,
                old=old,
                recent=recent,
                summary="",
            )
            minimum_after_tokens = _estimate_rewritten_tokens(
                before.projected_input_tokens,
                messages,
                minimum_projection,
            )
            if not _reduces_context(
                before.projected_input_tokens, minimum_after_tokens
            ):
                return self._skipped(
                    request,
                    before.projected_input_tokens,
                    "manual_skipped",
                    "manual_history_too_small",
                    previous_state,
                )

        summary_messages = [SystemMessage(content=_SUMMARY_PROMPT),
                            HumanMessage(content=_render_messages(summary_input))]

        response = await self._invoke_summary(summary_messages)
        summary = _summary_text(response)
        validation_reason = _validate_summary_response(response, summary, self._summary_cap())
        if validation_reason is not None:
            return await self._failed(
                request,
                before.projected_input_tokens,
                previous_state,
                validation_reason,
                started=started,
            )

        known_artifacts = set(artifact_references(messages))
        summary_refs = set(_ARTIFACT_REFERENCE_PATTERN.findall(summary))
        # 摘要只能引用输入历史里已存在的 Artifact；模型编造的引用会在提交前
        # 拦截，否则投影会指向永远读不到的归档文件。
        if not summary_refs.issubset(known_artifacts):
            return await self._failed(
                request,
                before.projected_input_tokens,
                previous_state,
                "summary_source_artifact_boundary_invalid",
                started=started,
            )

        # P0-3c：从历史状态与当前消息中提取强约束工作态账本，独立于摘要模型本身
        # 持久化并在 <=500 token 预算内回填至摘要顶部，确保多次有损压缩不丢失约束。
        existing_constraints: tuple[ConstraintLedgerEntry, ...] = (
            previous_state.runtime_state.constraints
            if previous_state.runtime_state is not None
            else ()
        )
        new_constraints = extract_user_constraints(messages)
        merged_constraints = merge_ledger_delta(existing_constraints, new_constraints)
        ledger_block = render_active_constraints(merged_constraints, max_tokens=500)
        effective_summary = f"{ledger_block}\n\n{summary}" if ledger_block else summary

        history_id, prospective = _build_full_projection(
            request,
            cutoff=cutoff,
            old=old,
            recent=recent,
            summary=effective_summary,
        )
        after_tokens = _estimate_rewritten_tokens(
            before.projected_input_tokens,
            messages,
            prospective,
        )
        savings_reason = None
        if request.trigger == "manual":
            if not _reduces_context(before.projected_input_tokens, after_tokens):
                savings_reason = "manual_no_savings"
        elif not _saves_enough(before.projected_input_tokens, after_tokens):
            savings_reason = "savings_below_20_percent"
        if savings_reason is not None:
            return self._skipped(
                request,
                before.projected_input_tokens,
                f"{request.trigger}_skipped",
                savings_reason,
                previous_state,
            )

        history_artifact = ContextArtifactDraft(
            kind="history",
            content=_render_messages(old),
            source_start=0,
            source_end=max(0, cutoff - 1),
            artifact_id=history_id,
        )
        all_artifacts = tuple(micro_artifacts) + (history_artifact,)
        artifact_ids = tuple(
            dict.fromkeys(
                (*artifact_references(prospective), *(artifact.artifact_id or "" for artifact in all_artifacts))
            )
        )
        if "" in artifact_ids:
            return await self._failed(
                request,
                before.projected_input_tokens,
                previous_state,
                "compression_artifact_id_invalid",
                started=started,
            )
        state = await self._success_state(
            request,
            f"{request.trigger}_full",
            all_artifacts,
            artifact_ids=artifact_ids,
            messages=prospective,
            constraints=merged_constraints,
            existing_state=previous_state,
        )
        summary_draft = ContextSummaryDraft(
            rewrite_version=SUMMARY_REWRITE_VERSION,
            content=effective_summary,
            source_start=0,
            source_end=max(0, cutoff - 1),
            artifact_indexes=tuple(range(len(all_artifacts))),
        )
        return await self._commit_projection(
            request,
            messages=prospective,
            artifacts=all_artifacts,
            summary=summary_draft,
            state=state,
            trigger=request.trigger,
            action=state.last_action,
            before=before,
            after=self._pressure(list(prospective), after_tokens),
            estimated_tokens=after_tokens,
            started=started,
            before_tokens=before_tokens,
        )

    async def _invoke_summary(self, summary_messages: Sequence[BaseMessage]) -> BaseMessage:
        """摘要模型共享根 Run 用量，Trace 开关和摘要提交成败不改变已发生的消耗。"""
        config = model_usage_config()
        async def invoke_summary(_request: object) -> object:
            message = await run_with_provider_retry(
                lambda: self._model.ainvoke(summary_messages, config=config), self._provider_retry,
            )
            return SimpleNamespace(result=[message])
        captured = await TraceModelMiddleware().awrap_model_call(
            SimpleNamespace(model=self._model, messages=summary_messages, tools=[]), invoke_summary,
        )
        return captured.result[0]

    async def _commit_projection(
        self,
        request: CompressionRequest,
        *,
        messages: tuple[BaseMessage, ...],
        artifacts: Sequence[ContextArtifactDraft],
        summary: ContextSummaryDraft | None,
        state: ContextState,
        trigger: str,
        action: str,
        before: ContextPressureSnapshot,
        after: ContextPressureSnapshot,
        estimated_tokens: int,
        started: float | None = None,
        before_tokens: int | None = None,
    ) -> CompressionResult:
        """只通过 ThreadPersistence 提交完整领域对象，禁止调用方拼事务。"""
        artifact_ids = tuple(
            dict.fromkeys(
                (*artifact_references(messages), *(artifact.artifact_id or "" for artifact in artifacts))
            )
        )
        checkpoint_id = _stable_checkpoint_id(
            request,
            messages,
            trigger,
            summary.content if summary is not None else "",
        )
        draft = CompressionCheckpointDraft(
            checkpoint_id=checkpoint_id,
            mode="micro" if summary is None else "full",
            rewrite_version=SUMMARY_REWRITE_VERSION,
            projected_messages=messages,
            artifact_ids=artifact_ids,
            trigger=trigger,
            pressure_before=before.record(),
            pressure_after=after.record(),
            source_record_sequence=request.projection.source_record_sequence,
        )
        committed = await self._persistence.commit_context(
            CommitContextRewrite(
                thread_id=request.thread_id,
                artifacts=tuple(artifacts),
                summary=summary,
                state=state,
                checkpoint=draft,
            )
        )
        checkpoint = committed.checkpoint
        if checkpoint is None:
            raise ThreadPersistenceError("COMPRESSION_CHECKPOINT_MISSING")
        _trace_compaction_commit(committed, summary)
        new_artifact_ids = tuple(
            artifact.artifact_id for artifact in committed.artifacts
        )
        result = CompressionResult(
            outcome="compressed",
            trigger=request.trigger,
            action=action,
            projected_messages=messages,
            estimated_tokens=estimated_tokens,
            input_cap_tokens=self._input_cap,
            artifact_ids=new_artifact_ids,
            checkpoint=checkpoint,
            state=committed.state,
        )
        started_at = time.monotonic() if started is None else started
        logged_before_tokens = estimated_tokens if before_tokens is None else before_tokens
        ensure_log(getattr(self._persistence, "diagnostic_log", None)).info(
            "context.compaction.completed",
            {
                "trigger": request.trigger,
                "action": action,
                "duration_ms": max(0, round((time.monotonic() - started_at) * 1000)),
                "before_estimated_tokens": logged_before_tokens,
                "after_estimated_tokens": estimated_tokens,
                "artifact_count": len(new_artifact_ids),
            },
        )
        return result

    async def _success_state(
        self,
        request: CompressionRequest,
        action: str,
        artifacts: Sequence[ContextArtifactDraft],
        *,
        artifact_ids: Sequence[str] = (),
        messages: Sequence[BaseMessage] | None = None,
        constraints: Sequence[ConstraintLedgerEntry] = (),
        existing_state: ContextState | None = None,
    ) -> ContextState:
        """成功后重置当前 Thread 的自动熔断，并保存真实结构化运行态。"""
        current = request.runtime_state
        if current is None:
            if self._runtime_state_provider is not None:
                current = await self._runtime_state_provider(
                    request.thread_id,
                    request.run_context,
                    messages or request.projection.messages,
                )
            else:
                current = RuntimeStateRehydrator.capture(
                    None,
                    request.run_context,
                    messages or request.projection.messages,
                    artifact_ids=artifact_ids,
                    context_snapshot=request.run_context_snapshot,
                    current_execution_policy=request.current_execution_policy,
                )
        prior_constraints = (
            existing_state.runtime_state.constraints
            if existing_state is not None and existing_state.runtime_state is not None
            else ()
        )
        merged_constraints = merge_ledger_delta(
            merge_ledger_delta(prior_constraints, current.constraints),
            constraints,
        )
        if request.current_execution_policy is not None:
            current = current.with_execution_policy(request.current_execution_policy)
        snapshot = request.run_context_snapshot
        if snapshot is not None:
            current = RuntimeStateSnapshot(
                todos=current.todos,
                execution_mode=current.execution_mode,
                approval_mode=current.approval_mode,
                context_snapshot_id=snapshot.snapshot_id,
                capability_fingerprint=(
                    snapshot.system_fingerprint or current.capability_fingerprint
                ),
                artifact_ids=current.artifact_ids,
                recent_tool_group=current.recent_tool_group,
                constraints=merged_constraints,
            )
        else:
            current = current.with_constraints(merged_constraints)
        created_ids = tuple(
            artifact.artifact_id
            for artifact in artifacts
            if artifact.artifact_id is not None
        )
        return ContextState(
            failures=0,
            circuit_open=False,
            last_action=action,
            runtime_state=current.with_artifacts((*created_ids, *artifact_ids)),
        )

    async def _failed(
        self,
        request: CompressionRequest,
        estimated_tokens: int,
        previous_state: ContextState,
        reason: str,
        *,
        started: float | None = None,
    ) -> CompressionResult:
        """失败只记录自动熔断计数，不创建 Artifact/Summary/Checkpoint。

        manual 失败不计入熔断：它是用户显式请求，连续失败不代表自动压缩
        不可用；auto/overflow 连续失败三次才打开熔断，避免反复烧摘要调用。
        """
        state = previous_state
        if request.trigger in {"auto", "overflow"}:
            failures = previous_state.failures + 1
            state = ContextState(
                failures=failures,
                circuit_open=failures >= 3,
                last_action=f"{request.trigger}_failed",
                runtime_state=previous_state.runtime_state,
            )
            await self._persistence.commit_context(
                CommitContextRewrite(thread_id=request.thread_id, state=state)
            )
        action = f"{request.trigger}_failed"
        self._log_failed(request, action, reason, started=started)
        return CompressionResult(
            outcome="failed",
            trigger=request.trigger,
            action=action,
            projected_messages=request.projection.messages,
            estimated_tokens=estimated_tokens,
            input_cap_tokens=self._input_cap,
            state=state,
            reason=reason,
        )

    def _log_failed(
        self,
        request: CompressionRequest,
        action: str,
        reason: str,
        *,
        started: float | None = None,
    ) -> None:
        """记录压缩失败的稳定分类；不写摘要、异常原文或消息正文。"""
        started_at = time.monotonic() if started is None else started
        summary_code = safe_context_value(reason) or "compaction_failed"
        ensure_log(getattr(self._persistence, "diagnostic_log", None)).error(
            "context.compaction.failed",
            {
                "trigger": request.trigger,
                "action": action,
                "duration_ms": max(0, round((time.monotonic() - started_at) * 1000)),
                "failure_stage": "compress",
                "error_type": "CompressionError",
                "summary_code": summary_code,
            },
        )

    def _skipped(
        self,
        request: CompressionRequest,
        estimated_tokens: int,
        action: str,
        reason: str,
        state: ContextState,
    ) -> CompressionResult:
        """返回可诊断 skipped，调用方不得把它当作成功重写。"""
        return CompressionResult(
            outcome="skipped",
            trigger=request.trigger,
            action=action,
            projected_messages=request.projection.messages,
            estimated_tokens=estimated_tokens,
            input_cap_tokens=self._input_cap,
            state=state,
            reason=reason,
        )

    def _pressure(
        self, messages: Sequence[BaseMessage], estimated_tokens: int
    ) -> ContextPressureSnapshot:
        count, tokens = _reclaimable_tool_pressure(
            messages,
            keep_turns=2,
            keep_recent=self._pressure_policy.config.keep_recent,
        )
        return self._pressure_policy.measure(
            estimated_tokens,
            self._input_cap,
            reclaimable_tool_tokens=tokens,
            reclaimable_tool_count=count,
        )

    def _plan_micro(
        self,
        thread_id: str,
        messages: list[BaseMessage],
        *,
        keep_turns: int,
        keep_recent: int,
        before_tokens: int,
        trigger: CompressionTrigger,
    ) -> _MicroPlan | None:
        cutoff = _cutoff_for_recent_turns(messages, keep_turns)
        if cutoff <= 0:
            return None
        candidates = _dehydratable_tool_candidates(messages, cutoff)
        reclaimable = candidates[:-max(1, keep_recent)]
        if not reclaimable:
            return None
        replacements = list(messages)
        drafts: list[ContextArtifactDraft] = []
        for index, message, tool_name in reclaimable:
            content = _message_content(message)
            rendered = _render_message(message)
            artifact_id = _stable_artifact_id(
                "tool", thread_id, index, trigger, rendered, content
            )
            preview = _tool_preview(content, artifact_id, tool_name=tool_name)
            if not _saves_enough(estimate_tokens(content), estimate_tokens(preview)):
                continue
            replacements[index] = message.model_copy(update={"content": preview})
            drafts.append(
                ContextArtifactDraft(
                    kind="tool",
                    content=rendered,
                    source_start=index,
                    source_end=index,
                    artifact_id=artifact_id,
                )
            )
        after_tokens = _estimate_rewritten_tokens(
            before_tokens, messages, replacements
        )
        if not drafts or not _saves_enough(before_tokens, after_tokens):
            return None
        return _MicroPlan(
            messages=tuple(replacements),
            artifacts=tuple(drafts),
            before_tokens=before_tokens,
            after_tokens=after_tokens,
        )

    def _validate_request(self, request: CompressionRequest) -> None:
        """验证来源边界和消息原子性，防止压缩服务接收旧缓存。"""
        if not request.thread_id:
            raise ContextProjectionError("COMPRESSION_THREAD_ID_INVALID")
        validate_atomic_message_groups(request.projection.messages)
        snapshot = request.run_context_snapshot
        if request.run_context is not None:
            context_snapshot = getattr(request.run_context, "context_snapshot", None)
            if context_snapshot is not None:
                if snapshot is not None and snapshot.snapshot_id != context_snapshot.snapshot_id:
                    raise ContextProjectionError("COMPRESSION_CONTEXT_SNAPSHOT_MISMATCH")
                snapshot = context_snapshot
        if snapshot is not None and snapshot.thread_id != request.thread_id:
            raise ContextProjectionError("COMPRESSION_CONTEXT_SNAPSHOT_THREAD_MISMATCH")
        if request.current_execution_policy is not None and not isinstance(
            request.current_execution_policy, RuntimeExecutionPolicy
        ):
            raise ContextProjectionError("COMPRESSION_EXECUTION_POLICY_INVALID")

    def _keep_turns(
        self, trigger: CompressionTrigger, pressure: ContextPressureSnapshot
    ) -> int:
        """micro 规划保留的最近轮数；高水位只留 1 轮，多挤出压缩空间。"""
        if trigger == "manual":
            return 2
        return 1 if pressure.occupancy_ratio >= self._pressure_policy.config.hard_ratio else 2

    def _full_keep_turns(
        self,
        request: CompressionRequest,
        pressure: ContextPressureSnapshot,
    ) -> int:
        if request.trigger == "manual":
            return 2
        return 1 if pressure.occupancy_ratio >= self._pressure_policy.config.hard_ratio else 2

    def _summary_cap(self) -> int:
        """限制摘要输出，并为模型输出保留稳定上限。"""
        return max(2_048, min(12_000, int(self._window * 0.06 + 0.999)))

    def _summary_input_cap(self) -> int:
        """从真实模型输入 cap 扣除 prompt、消息 framing 和安全余量。"""
        # ``self._input_cap`` 已经扣除了 output reserve；这里不能再次扣窗口
        # 或输出预算。只为当前无工具摘要 side query 扣除确定的输入开销。
        prompt_tokens = estimate_tokens(
            _render_message(SystemMessage(content=_SUMMARY_PROMPT))
        )
        human_framing_tokens = estimate_tokens(
            _render_message(HumanMessage(content=""))
        )
        return max(
            0,
            self._input_cap
            - prompt_tokens
            - human_framing_tokens
            - SUMMARY_INPUT_SAFETY_MARGIN_TOKENS,
        )

    @staticmethod
    def _summary_payload_tokens(messages: Sequence[BaseMessage]) -> int:
        """估算嵌入 outer HumanMessage 后的完整摘要正文负载。"""
        body = _render_messages(messages)
        with_body = estimate_tokens(_render_message(HumanMessage(content=body)))
        empty = estimate_tokens(_render_message(HumanMessage(content="")))
        return max(0, with_body - empty)


def _validate_summary_response(
    response: object, summary: str, output_cap: int
) -> str | None:
    """只校验摘要可用性；自然语言格式和历史关键词不作为硬门槛。"""
    if getattr(response, "tool_calls", None):
        return "summary_model_tools_forbidden"
    metadata = getattr(response, "response_metadata", {})
    if isinstance(metadata, Mapping):
        finish_reason = metadata.get("finish_reason") or metadata.get("stop_reason")
        if finish_reason in {"length", "max_tokens", "MAX_TOKENS"}:
            return "summary_output_truncated"
    if not summary:
        return "summary_empty"
    if estimate_tokens(summary) >= output_cap:
        return "summary_output_limit"
    return None


def _summary_text(response: object) -> str:
    content = getattr(response, "content", response)
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        return "".join(
            item if isinstance(item, str) else str(item.get("text", ""))
            for item in content
            if isinstance(item, (str, Mapping))
        ).strip()
    return ""


_SUMMARY_EMPTY_OUTER_BYTES = len(
    canonical_json({"content": "", "type": "human"}).encode("utf-8")
)
_SUMMARY_EMPTY_TOKENS = estimate_tokens(b"x" * _SUMMARY_EMPTY_OUTER_BYTES)


def _rendered_escaped_utf8_len(rendered: str) -> int:
    """计算单条消息在 HumanMessage.content JSON 字符串中转义后的 UTF-8 字节长度（不含外层引号）。"""
    return len(json.dumps(rendered, ensure_ascii=False).encode("utf-8")) - 2


def _select_complete_summary_input(
    messages: Sequence[BaseMessage],
    token_cap: int,
    *,
    measure: Callable[[Sequence[BaseMessage]], int] | None = None,
) -> tuple[BaseMessage, ...] | None:
    """从完整 user/tool 原子组取最近的连续后缀，不截断并行工具组。"""
    groups = _atomic_groups(messages)
    if not groups:
        return None
    fast_summary_payload = measure == ContextCompactor._summary_payload_tokens
    selected_rev: list[tuple[BaseMessage, ...]] = []
    total = 0
    acc_escaped_bytes = 0
    acc_msg_count = 0
    for group in reversed(groups):
        if fast_summary_payload:
            # 数学恒等式：JSON 字符串逐字独立转义，"\n".join(msgs) 的转义 UTF-8 字节长等于
            # 各条转义字节之和加上 (k - 1) * 2（每处 '\n' 转义为 "\\n" 占 2 字节）。
            group_escaped = sum(
                _rendered_escaped_utf8_len(_render_message(m)) for m in group
            )
            new_count = acc_msg_count + len(group)
            new_escaped = acc_escaped_bytes + group_escaped
            outer_bytes = _SUMMARY_EMPTY_OUTER_BYTES + new_escaped + 2 * max(0, new_count - 1)
            candidate_tokens = max(
                0,
                max(1, (outer_bytes + 3) // 4) - _SUMMARY_EMPTY_TOKENS,
            )
            if candidate_tokens > token_cap:
                if not selected_rev:
                    return None
                break
            acc_escaped_bytes = new_escaped
            acc_msg_count = new_count
        elif measure is not None:
            candidate_groups = [group, *reversed(selected_rev)]
            candidate = tuple(
                message for candidate_group in candidate_groups for message in candidate_group
            )
            if measure(candidate) > token_cap:
                if not selected_rev:
                    return None
                break
        else:
            group_tokens = _messages_tokens(group)
            if group_tokens > token_cap:
                if not selected_rev:
                    return None
                break
            if total + group_tokens > token_cap:
                break
            total += group_tokens
        selected_rev.append(group)
    if not selected_rev:
        return None
    return tuple(message for group in reversed(selected_rev) for message in group)


def _atomic_groups(messages: Sequence[BaseMessage]) -> list[tuple[BaseMessage, ...]]:
    groups: list[tuple[BaseMessage, ...]] = []
    current: list[BaseMessage] = []
    for message in messages:
        if isinstance(message, HumanMessage) and current:
            groups.append(tuple(current))
            current = []
        current.append(message)
    if current:
        groups.append(tuple(current))
    return groups


def _dehydratable_tool_candidates(
    messages: Sequence[BaseMessage], cutoff: int
) -> list[tuple[int, ToolMessage, str]]:
    """选取旧、完成、可恢复且未被 Artifact 占位的结果。"""
    active_calls: dict[str, str] = {}
    candidates: list[tuple[int, ToolMessage, str]] = []
    for index, message in enumerate(messages[:cutoff]):
        if isinstance(message, AIMessage):
            if active_calls:
                active_calls.clear()
            for call in message.tool_calls or ():
                if isinstance(call, Mapping):
                    call_id = call.get("id")
                    name = call.get("name")
                    if isinstance(call_id, str) and call_id:
                        active_calls[call_id] = (
                            name if isinstance(name, str) and name else "tool"
                        )
            continue
        if isinstance(message, HumanMessage) or not isinstance(message, ToolMessage):
            active_calls.clear()
            continue
        name = active_calls.pop(message.tool_call_id, None)
        if name is None:
            continue
        content = _message_content(message)
        content_tokens = estimate_tokens(content)
        if artifact_references((message,)) or content_tokens <= TOOL_RESULT_DEHYDRATE_TOKENS:
            continue
        preview = _tool_preview(content, "tool-preview", tool_name=message.name or name)
        if _saves_enough(content_tokens, estimate_tokens(preview)):
            candidates.append((index, message, message.name or name))
    return candidates


def _reclaimable_tool_pressure(
    messages: Sequence[BaseMessage], *, keep_turns: int, keep_recent: int
) -> tuple[int, int]:
    cutoff = _cutoff_for_recent_turns(list(messages), keep_turns)
    candidates = _dehydratable_tool_candidates(messages, cutoff)
    reclaimable = candidates[:-max(1, keep_recent)]
    return len(reclaimable), sum(
        estimate_tokens(_message_content(message))
        for _index, message, _name in reclaimable
    )


def _cutoff_for_recent_turns(messages: Sequence[BaseMessage], keep_turns: int) -> int:
    """按 HumanMessage 分轮，返回最近 keep_turns 轮的起点。

    历史不足 keep_turns 轮时返回 0：没有可压缩的前缀，调用方应直接放弃。
    """
    starts = [
        index for index, message in enumerate(messages) if isinstance(message, HumanMessage)
    ]
    return starts[-keep_turns] if len(starts) > keep_turns else 0


def _safe_diagnostic_reason(error: BaseException) -> str:
    """只把稳定错误码带到 context.updated，绝不回传异常原文。"""
    detail = str(error)
    if _SAFE_DIAGNOSTIC_REASON_RE.fullmatch(detail):
        return f"{type(error).__name__}:{detail}"
    return type(error).__name__


def _message_content(message: object) -> str:
    content = getattr(message, "content", "")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            item if isinstance(item, str) else str(item.get("text", ""))
            for item in content
            if isinstance(item, (str, Mapping))
        )
    return ""


def _render_message(message: BaseMessage) -> str:
    payload: dict[str, object] = {
        "type": message.type,
        "content": _message_content(message),
    }
    if isinstance(message, AIMessage) and message.tool_calls:
        payload["tool_calls"] = message.tool_calls
    if isinstance(message, ToolMessage):
        payload["tool_call_id"] = message.tool_call_id
        payload["name"] = message.name
        payload["status"] = getattr(message, "status", "success")
    return canonical_json(payload)


def _render_messages(messages: Sequence[BaseMessage]) -> str:
    return "\n".join(_render_message(message) for message in messages)


def _messages_tokens(messages: Sequence[BaseMessage]) -> int:
    return sum(estimate_tokens(_render_message(message)) + 8 for message in messages)


def _estimate_rewritten_tokens(
    before_tokens: int,
    before: Sequence[BaseMessage],
    after: Sequence[BaseMessage],
) -> int:
    if len(before) == len(after):
        delta = 0
        for b, a in zip(before, after):
            if b is not a:
                delta += estimate_tokens(_render_message(a)) - estimate_tokens(_render_message(b))
        return max(0, before_tokens + delta)
    return max(0, before_tokens - _messages_tokens(before) + _messages_tokens(after))


def _tool_preview(content: str, artifact_id: str, *, tool_name: str) -> str:
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    return (
        f"[tool={tool_name}]\n"
        f"Summary preview:\n{content[:TOOL_RESULT_PREVIEW_CHARS]}\n"
        f"...\n{content[-TOOL_RESULT_PREVIEW_CHARS:]}\n"
        f"sha256={digest}\n"
        f"Artifact: /.harness/history/{artifact_id}.md"
    )


def _stable_artifact_id(
    kind: str, thread_id: str, *parts: object
) -> str:
    material = canonical_json(
        {"kind": kind, "thread_id": thread_id, "parts": list(parts)}
    )
    return f"{kind}-{hashlib.sha256(material.encode('utf-8')).hexdigest()[:32]}"


def _build_full_projection(
    request: CompressionRequest,
    *,
    cutoff: int,
    old: Sequence[BaseMessage],
    recent: Sequence[BaseMessage],
    summary: str,
) -> tuple[str, tuple[BaseMessage, ...]]:
    """构造 full 候选投影；手动预检与最终提交必须使用同一包装开销。"""
    history_id = _stable_artifact_id(
        "history",
        request.thread_id,
        request.projection.source_record_sequence,
        cutoff,
        _render_messages(old),
        summary,
    )
    return history_id, (
        HumanMessage(
            content=(
                "<harness_context_summary>\n"
                f"{summary}\n\n"
                f"Archived original: /.harness/history/{history_id}.md\n"
                "</harness_context_summary>"
            )
        ),
        *recent,
    )


def _stable_checkpoint_id(
    request: CompressionRequest,
    messages: Sequence[BaseMessage],
    trigger: str,
    summary: str,
) -> str:
    encoded = encode_projected_messages(messages)
    return "projection-" + hashlib.sha256(
        canonical_json(
            {
                "thread_id": request.thread_id,
                "source_record_sequence": request.projection.source_record_sequence,
                "trigger": trigger,
                "summary": summary,
                "messages": encoded,
            }
        ).encode("utf-8")
    ).hexdigest()[:32]


def _saves_enough(before_tokens: int, after_tokens: int) -> bool:
    # 低于 20% 收益时，一次摘要模型调用加一次检查点提交不划算，宁可保持现状。
    return (
        _reduces_context(before_tokens, after_tokens)
        and (before_tokens - after_tokens) / before_tokens >= MIN_SAVINGS_RATIO
    )


def _reduces_context(before_tokens: int, after_tokens: int) -> bool:
    """手动压缩只要求投影严格变小，不复用自动路径的收益率门槛。"""
    return before_tokens > 0 and after_tokens < before_tokens
