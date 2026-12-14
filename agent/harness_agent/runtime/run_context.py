"""单次 AI 执行上下文与动态状态注入（RunContext）。

【这是做什么的？】
在后台，编译好的 Agent 状态图（包含模型连接、工具定义与中间件）是可以被不同会话复用的（存储在 AgentEnginePool 中，避免每轮对话都耗时重新构图）。
而每一次对话又有它专属的瞬时状态（如当前会话 ID、运行 ID、用户指定的审批级别、取消令牌、上下文快照）。
本模块定义的 `RunContext` 就是在执行时动态注入给状态图的“单次执行上下文”：
1. 它随调用的发起而注入，随调用结束而释放，绝不持久化到数据库；
2. 保证同一张编译好的 Agent 图可以安全并发服务多个会话，数据绝不互相串台。
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Mapping
from typing import TYPE_CHECKING

from langchain.agents.middleware.types import AgentMiddleware, ExtendedModelResponse, ModelRequest, ModelResponse
from langchain_core.messages import HumanMessage, SystemMessage

from harness_agent.policy.approval_mode import ApprovalMode
from harness_agent.policy.approval_policy import approval_mode_prompt
from harness_agent.runtime.approval_presentation import ApprovalPresentationStore
from harness_agent.runtime.approval_tool_calls import ToolCallIdStore
from harness_agent.runtime.execution_binding import ExecutionMode
from harness_agent.runtime.steering import RunSteering
from harness_agent.threads.context_lifecycle import RunContextSnapshot
from harness_agent.threads.context_pressure import ModelCallLifecycle

_LEGACY_APPROVAL_MODE_MARKER = "\n\n## 审批模式："

if TYPE_CHECKING:
    from harness_agent.runtime.agent_catalog import DelegationPolicy


class RunContextError(ValueError):
    """Run Context 缺失、归属不一致或提示词不合法时抛出。"""


@dataclass(slots=True)
class ApprovalModeState:
    """Host 拥有的单次 Run 审批状态；更新由 Coordinator 临界区串行化。"""

    mode: ApprovalMode
    revision: int = 0
    # 进入 plan 之前的模式。批准计划后切回去；不是 plan 时必须为空。
    pre_plan: ApprovalMode | None = None

    def __post_init__(self) -> None:
        """校验初始 mode/revision，避免无效权限语义进入运行时。"""
        self._validate_mode(self.mode)
        if not isinstance(self.revision, int) or isinstance(self.revision, bool) or self.revision < 0:
            raise ValueError("APPROVAL_MODE_REVISION_INVALID")
        if self.pre_plan is not None:
            self._validate_mode(self.pre_plan)
        if self.mode != "plan" or self.pre_plan == "plan":
            self.pre_plan = None

    def snapshot(self) -> tuple[ApprovalMode, int]:
        """返回当前实际 mode 与单调 revision。"""
        return self.mode, self.revision

    def set(self, mode: ApprovalMode) -> tuple[ApprovalMode, int]:
        """更新 mode；幂等重复写不推进 revision。"""
        self._validate_mode(mode)
        if mode != self.mode:
            # 记下进 plan 之前的模式；离开 plan 后这份记忆作废。
            self.pre_plan = self.mode if mode == "plan" else None
            self.mode = mode
            self.revision += 1
        return self.snapshot()

    def restore_after_plan_approval(self) -> tuple[ApprovalMode, int]:
        """计划被批准后回到进入 plan 之前的模式；没有记录时回到 default。"""
        if self.mode != "plan":
            return self.snapshot()
        target: ApprovalMode = "default" if self.pre_plan in (None, "plan") else self.pre_plan
        return self.set(target)

    @staticmethod
    def _validate_mode(mode: object) -> None:
        """只允许协议中的五种审批模式。"""
        if mode not in {"plan", "default", "auto-edit", "auto", "yolo"}:
            raise ValueError("APPROVAL_MODE_INVALID")


@dataclass(slots=True)
class RunPlanConstraint:
    """同一 Run 内可单向开启的计划约束；不进入 checkpoint 或持久化。"""

    _active: bool = field(default=False, repr=False)

    @property
    def active(self) -> bool:
        """返回本 Run 是否已由用户点头进入计划约束。"""
        return self._active

    def activate(self) -> None:
        """幂等开启计划约束；当前 Run 内不提供模型侧关闭入口。"""
        self._active = True


@dataclass(slots=True)
class RunCancellationToken:
    """一次 run 的协作式取消标记，供后续 scheduler 或 worker 安全观察。"""

    _event: asyncio.Event = field(default_factory=asyncio.Event, repr=False)

    def cancel(self) -> None:
        """标记取消；实际 Agent task 仍由 server 立即取消以保持现有语义。"""
        self._event.set()

    @property
    def cancelled(self) -> bool:
        """返回当前 run 是否已收到取消请求。"""
        return self._event.is_set()

    async def wait(self) -> None:
        """等待取消信号，供未来后台 worker 在安全边界处退出。"""
        await self._event.wait()


@dataclass(frozen=True, slots=True)
class RunContext:
    """传给单次 Agent 图调用的会话私有状态。

    【核心作用】
    封装当前对话回合独占的会话 ID、运行 ID、审批模式、取消令牌与上下文快照。
    只在单次运行的内存栈中传递，避免共享模型引擎把不同会话的数据混淆。
    """

    thread_id: str
    run_id: str
    approval_mode: ApprovalMode
    # 根 Run 与所有 child 共享 Host-owned 状态；child 可通过 provider 暴露求交 view。
    approval_state: ApprovalModeState | None = field(default=None, repr=False)
    approval_mode_provider: Callable[[], ApprovalMode] | None = field(default=None, repr=False)
    # 根图 checkpoint 的内部身份；公开 thread_id 仍绑定 Transcript、Skill、
    # 诊断日志和 UI provenance，不能用内部摘要伪造对外执行来源。
    checkpoint_thread_id: str | None = None
    context_snapshot: RunContextSnapshot | None = None
    profile_key: str | None = None
    execution_id: str = "root"
    parent_execution_id: str | None = None
    agent_id: str = "main"
    execution_mode: ExecutionMode = ExecutionMode.MANAGED
    cancellation_token: RunCancellationToken = field(default_factory=RunCancellationToken)
    model_call_lifecycle: ModelCallLifecycle = field(default_factory=ModelCallLifecycle)
    # 用户可在同一 Run 内批准 enter_plan_mode；该 flag 只会从 False 变 True。
    plan_constraint: RunPlanConstraint = field(default_factory=RunPlanConstraint, repr=False)
    # 共享图只能从当前 Run 取得对应的 immutable Skill snapshot；不写入持久化记录。
    skill_registry: Any | None = field(default=None, repr=False)
    delegation_policy: DelegationPolicy | None = None
    # Host-owned 的进程内 Snapshot store；文件 contract 只能从本字段取得当前
    # Run 的 Thread，不能把构图期 thread 捕获进共享 graph 闭包。
    snapshot_store: Any | None = field(default=None, repr=False)
    # 文件审批展示只在当前 Run 内短暂存活；它不参与授权或提交，也不进入持久化。
    approval_presentations: ApprovalPresentationStore = field(
        default_factory=ApprovalPresentationStore,
        repr=False,
    )
    # 审批预检登记的 provider tool_call_id；只在当前 Run 内短暂存活，供 ACP 把审批
    # 关联回工具卡片，不参与授权判断，也不进入持久化。
    tool_call_ids: ToolCallIdStore = field(default_factory=ToolCallIdStore, repr=False)
    # 额外工作目录 registry：可变、按引用共享，不进入执行资源池 fingerprint。
    workspace_root_registry: Any | None = field(default=None, repr=False)
    # Host-owned 的进程内 deferred 工具 reveal 存储；按 thread_id 隔离已激活的低频/MCP 工具。
    deferred_tool_store: Any | None = field(default=None, repr=False)
    # child HITL 把 Interaction 交给 Host 的回调；None 时询问 fail closed。
    interaction_port: Callable[[Any], Awaitable[Any]] | None = field(default=None, repr=False)
    # child 过程事件转发到 Host 的回调；None 时 child 过程不对外可见。
    event_port: (
        Callable[
            [str, Mapping[str, object], str | None, str | None, str | None], None
        ]
        | None
    ) = field(default=None, repr=False)
    # 把 approve_thread / approve_project 暂存到父 Run 的 rule store 边界。
    record_approval: Callable[[str, dict[str, Any], str], None] | None = field(default=None, repr=False)
    # 当前 Run 的 Diagnostic Log；共享图在调用时读取，不在构图期捕获。
    diagnostic_log: Any | None = field(default=None, repr=False)
    usage_ledger: Any | None = field(default=None, repr=False)
    # Goal-backed Run 冻结的目标身份与独立验收依赖；普通 Run 为 None。
    goal_binding: Any | None = field(default=None, repr=False)
    steering: RunSteering | None = field(default=None, repr=False)
    code_index_query_lease: Any | None = field(default=None, repr=False)
    goal_store: Any | None = field(default=None, repr=False)
    verification_registry: Any | None = field(default=None, repr=False)
    # 子代理执行预算：仅子执行持有；根执行保持 None。
    subagent_budget: Any | None = field(default=None, repr=False)
    # 压缩窗口前缀冻结存储（按 Thread 隔离）；同一压缩窗口内保持 SystemMessage 与工具前缀字节一致。
    prefix_window_store: Any | None = field(default=None, repr=False)
    compaction_checkpoint_id: str | None = None

    def __post_init__(self) -> None:
        """在执行前验证 thread 与 snapshot 的绑定，阻止跨 project 注入。"""
        if not self.thread_id or not self.run_id:
            raise RunContextError("RUN_CONTEXT_ID_INVALID")
        if self.checkpoint_thread_id is not None and (
            not isinstance(self.checkpoint_thread_id, str)
            or not self.checkpoint_thread_id
        ):
            raise RunContextError("RUN_CONTEXT_CHECKPOINT_ID_INVALID")
        if self.context_snapshot is None:
            raise RunContextError("RUN_CONTEXT_SNAPSHOT_REQUIRED")
        if self.context_snapshot.thread_id != self.thread_id:
            raise RunContextError("RUN_CONTEXT_SNAPSHOT_THREAD_MISMATCH")
        snapshot_skill_id = self.context_snapshot.skill_snapshot_id
        if snapshot_skill_id is not None:
            if self.skill_registry is None or getattr(self.skill_registry, "snapshot_id", None) != snapshot_skill_id:
                raise RunContextError("RUN_CONTEXT_SKILL_SNAPSHOT_MISMATCH")
        if not self.execution_id or not self.agent_id:
            raise RunContextError("RUN_CONTEXT_EXECUTION_ID_INVALID")
        if self.parent_execution_id == self.execution_id:
            raise RunContextError("RUN_CONTEXT_PARENT_SELF_REFERENCE")


def require_run_context(runtime: object) -> RunContext:
    """从 LangGraph runtime 读取已验证的 RunContext，缺失时 fail closed。"""
    context = getattr(runtime, "context", None)
    if not isinstance(context, RunContext):
        raise RunContextError("RUN_CONTEXT_REQUIRED")
    return context


def current_approval_mode(
    context: object,
    *,
    fallback: ApprovalMode | None = None,
) -> ApprovalMode | None:
    """读取 Run 当前实际审批模式；child provider 只能返回有界求交 view。"""
    provider = getattr(context, "approval_mode_provider", None)
    if callable(provider):
        mode = provider()
        ApprovalModeState._validate_mode(mode)
        return mode
    state = getattr(context, "approval_state", None)
    if isinstance(state, ApprovalModeState):
        return state.mode
    mode = fallback if fallback is not None else getattr(context, "approval_mode", None)
    if mode is None:
        return None
    ApprovalModeState._validate_mode(mode)
    return mode


def plan_constraint_active(context: object) -> bool:
    """统一判定当前 Run 的计划约束：初始 plan 档位或运行时已点头。"""
    if current_approval_mode(context) == "plan":
        return True
    constraint = getattr(context, "plan_constraint", None)
    return bool(getattr(constraint, "active", False))


def thread_id_for_runtime(runtime: object) -> str | None:
    """从显式 Context 优先取 thread ID，并校验 configurable 不会串线。"""
    context = getattr(runtime, "context", None)
    if isinstance(context, RunContext):
        config = getattr(runtime, "config", {})
        configurable = config.get("configurable", {}) if isinstance(config, Mapping) else {}
        configured_thread = configurable.get("thread_id") if isinstance(configurable, Mapping) else None
        expected_thread = context.checkpoint_thread_id or context.thread_id
        if configured_thread is not None and str(configured_thread) != expected_thread:
            raise RunContextError("RUN_CONTEXT_CONFIG_THREAD_MISMATCH")
        return context.thread_id
    return None


class RunContextSnapshotMiddleware(AgentMiddleware):
    """在模型调用边界注入本压缩窗口冻结的 system prompt，并将动态变更转为尾部提醒。"""

    def __init__(self, fallback_store: Any | None = None) -> None:
        super().__init__()
        from harness_agent.threads.prefix_window import ThreadPrefixWindowStore

        self._fallback_store = fallback_store or ThreadPrefixWindowStore()

    def _prepare_request(self, request: ModelRequest) -> ModelRequest:
        from harness_agent.threads.prefix_window import ThreadPrefixWindowStore, append_trailing_reminder

        context = require_run_context(request.runtime)
        base_prompt = _system_message_text(getattr(request, "system_message", None))
        prompt = _without_legacy_approval_mode_section(context.context_snapshot.system_prompt)
        current_mode = current_approval_mode(context, fallback=context.approval_mode)
        effective_mode: ApprovalMode = "plan" if plan_constraint_active(context) else current_mode  # type: ignore[assignment]
        prompt = f"{prompt}{approval_mode_prompt(effective_mode)}"
        extra_roots = _extra_roots_list(request.runtime)
        extra_roots_block = _render_extra_roots_prompt(extra_roots)
        if extra_roots_block:
            prompt = f"{prompt}{extra_roots_block}"
        initial_system_prompt = f"{prompt}\n\n{base_prompt}" if base_prompt else prompt

        store = getattr(context, "prefix_window_store", None)
        if not isinstance(store, ThreadPrefixWindowStore):
            store = self._fallback_store

        model = getattr(request, "model", None)
        model_fp = str(
            getattr(model, "model_name", None)
            or getattr(model, "model", None)
            or getattr(context, "profile_key", None)
            or "default"
        )
        plan = store.resolve_system_turn(
            thread_id=context.thread_id,
            checkpoint_id=getattr(context, "compaction_checkpoint_id", None),
            model_fingerprint=model_fp,
            rendered_initial_prompt=initial_system_prompt,
            approval_mode=str(effective_mode),
            extra_roots=extra_roots,
            skill_registry=getattr(context, "skill_registry", None),
            snapshot_fingerprint=context.context_snapshot.system_fingerprint,
        )
        override_kwargs: dict[str, Any] = {
            "system_message": SystemMessage(content=plan.system_prompt),
        }
        if plan.trailing_reminder:
            messages = getattr(request, "messages", None) or ()
            override_kwargs["messages"] = append_trailing_reminder(messages, plan.trailing_reminder)
        return request.override(**override_kwargs)

    def wrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], ModelResponse],
    ) -> ModelResponse | ExtendedModelResponse:
        """同步模型调用复用同一前缀窗口冻结逻辑。"""
        return handler(self._prepare_request(request))

    async def abefore_model(self, state: Any, runtime: Any) -> dict[str, Any] | None:
        """只在根模型调用前加入当前 Run 已受理的追发。"""
        context = require_run_context(runtime)
        if context.steering is None:
            return None
        text = await context.steering.consume()
        return {"messages": [HumanMessage(content=text)]} if text is not None else None

    async def awrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], Awaitable[ModelResponse]],
    ) -> ModelResponse | ExtendedModelResponse:
        """冻结窗口内的 SystemMessage，并把模式/目录/Skill 变更以尾部提醒送达。"""
        return await handler(self._prepare_request(request))


class ApprovalModePromptMiddleware(AgentMiddleware):
    """在不拥有根快照的 child 图中冻结初始审批模式提示，变更时改走尾部提醒。"""

    def __init__(self, approval_mode: ApprovalMode) -> None:
        """保存 child 构图期回退档位，并记录每个 execution 的初始冻结模式。"""
        super().__init__()
        self._approval_mode = approval_mode
        self._baseline_by_exec: dict[str, tuple[str, str]] = {}
        self._last_told_mode: dict[str, str] = {}

    def _request_with_current_prompt(self, request: ModelRequest) -> ModelRequest:
        """首轮冻结 child 的 SystemMessage；后续模式变化仅在尾部追加提醒。"""
        from harness_agent.threads.prefix_window import append_trailing_reminder

        runtime = getattr(request, "runtime", None)
        context = getattr(runtime, "context", None)
        current_mode = current_approval_mode(context, fallback=self._approval_mode)
        effective_mode: ApprovalMode = (
            "plan"
            if plan_constraint_active(context)
            else (current_mode or self._approval_mode)
        )
        exec_id = str(getattr(context, "execution_id", None) or id(context) or "child")
        baseline = self._baseline_by_exec.get(exec_id)
        if baseline is None:
            prompt = _without_legacy_approval_mode_section(
                _system_message_text(getattr(request, "system_message", None))
            )
            frozen_prompt = f"{prompt}{approval_mode_prompt(effective_mode)}"
            self._baseline_by_exec[exec_id] = (str(effective_mode), frozen_prompt)
            return request.override(system_message=SystemMessage(content=frozen_prompt))

        baseline_mode, frozen_prompt = baseline
        override_kwargs: dict[str, Any] = {
            "system_message": SystemMessage(content=frozen_prompt),
        }
        last_told = self._last_told_mode.get(exec_id, baseline_mode)
        if str(effective_mode) != last_told:
            reminder = (
                "<system-reminder>\n"
                f"Active child approval mode updated to `{effective_mode}`:\n"
                f"{approval_mode_prompt(effective_mode).strip()}\n"
                "</system-reminder>"
            )
            messages = getattr(request, "messages", None) or ()
            override_kwargs["messages"] = append_trailing_reminder(messages, reminder)
            self._last_told_mode[exec_id] = str(effective_mode)
        return request.override(**override_kwargs)

    def wrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], ModelResponse],
    ) -> ModelResponse:
        """同步模型调用使用当前 child 模式。"""
        return handler(self._request_with_current_prompt(request))

    async def awrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], Awaitable[ModelResponse]],
    ) -> ModelResponse | ExtendedModelResponse:
        """异步模型调用使用当前 child 模式。"""
        return await handler(self._request_with_current_prompt(request))


def _extra_roots_list(runtime: object) -> tuple[str, ...]:
    """从 RunContext / Host 侧 registry 读取已信任额外根路径元组。"""
    try:
        context = require_run_context(runtime)
    except Exception:  # noqa: BLE001
        return ()
    registry = getattr(context, "workspace_root_registry", None)
    if registry is None:
        registry = getattr(getattr(runtime, "context", None), "workspace_root_registry", None)
    if registry is None or not hasattr(registry, "display_extra_roots"):
        return ()
    return tuple(str(path) for path in registry.display_extra_roots())


def _render_extra_roots_prompt(roots: Sequence[str]) -> str:
    """渲染已信任额外工作目录提示片段；为空时返回空串。"""
    if not roots:
        return ""
    lines = "\n".join(f"- `{path}`" for path in roots)
    return f"""

## 已信任的额外工作目录

以下目录已获用户授权，可使用真实绝对路径访问，与主工作区等价：
{lines}
"""


def _extra_roots_prompt(runtime: object) -> str:
    """从 RunContext / Host 侧 registry 生成已信任额外根提示；缺失时返回空串。"""
    return _render_extra_roots_prompt(_extra_roots_list(runtime))


def _without_legacy_approval_mode_section(prompt: str) -> str:
    """剥离历史迁移快照末尾可能内嵌的审批模式小节。"""
    index = prompt.find(_LEGACY_APPROVAL_MODE_MARKER)
    if index == -1:
        return prompt
    return prompt[:index]


def _system_message_text(message: object | None) -> str:
    """将 DeepAgents 生成的基础 system message 转为文本，保持现有顺序。"""
    if message is None:
        return ""
    content = getattr(message, "content", "")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        values: list[str] = []
        for item in content:
            if isinstance(item, str):
                values.append(item)
            elif isinstance(item, Mapping) and isinstance(item.get("text"), str):
                values.append(str(item["text"]))
        return "".join(values).strip()
    return str(content).strip()
