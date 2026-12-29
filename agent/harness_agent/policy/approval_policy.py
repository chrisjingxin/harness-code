"""Harness 工具多级安全审批策略与执行中间件。

【为什么审批必须在服务端中间件执行，而不是在前端 TUI 模拟？】
如果审批逻辑只写在前端 UI 上，那么一旦出现子 Agent 派发、后台多轮运行或外部调用，
未经验证的危险工具调用就会直接穿透到操作系统。
因此，Harness 将所有安全策略和人机协作审批（HITL）下沉至 Agent 运行时的边界中间件中，
由服务端保证无论调用来自何处，都必须走完严密的权限裁决流水线。

┌────────────────────────────────────────────────────────────────────────┐
│                 Harness 工具多级安全审批决策流水线 (L1 ~ L5)            │
└────────────────────────────────────────────────────────────────────────┘

    模型工具调用请求 (ToolCall: name, args)
           │
           ▼
    [L1 工具风险分类] ───> 标记工具类型 (只读/编辑/执行/网络等)
           │
           ▼
    [L2 绝对拒绝规则] ───> 命中 deny 规则? ──[是]──> 【硬拒绝 Deny】(任何模式不可覆盖)
           │ [否]
           ▼
    [L3 只读工具放行] ───> 纯只读工具(ls, read_file)? ──[是]──> 【直接放行 Allow】
           │ [否]
           ▼
    [L3.1 Shell 白名单] ─> 安全只读命令(如 git status)? ──[是]──> 【直接放行 Allow】
           │ [否]
           ▼
    [L3.5 敏感路径保护] ─> 涉及敏感文件(.git/config等)? ──[是]──> 【人工审批 Ask】
           │ [否]
           ▼
    [L4 用户自定义规则] ─> 命中 allow/ask 规则? ───────[命中]──> 【按规则决策 Allow/Ask】
           │ [未命中]
           ▼
    [L5 审批模式档位] ───> 按 plan / default / auto-edit / auto / yolo 查表裁决
           │
           ▼
        最终决策结果：Allow (直接执行) / Ask (等待用户确认) / Deny (硬拦截)
"""

from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Awaitable, Callable, Mapping
from typing import TYPE_CHECKING, Any, Literal

from langchain.agents.middleware.types import AgentMiddleware, ContextT, ResponseT
from langchain.tools.tool_node import ToolCallRequest
from langchain_core.messages import AIMessage, ToolMessage

from harness_agent.policy.approval_mode import ApprovalMode
from harness_agent.policy.auto_mode import evaluate_auto_mode
from harness_agent.policy.tool_risk import ToolKind, get_tool_kind, get_mode_permission, is_read_only
from harness_agent.policy.permission_rules import (
    PermissionRule,
    evaluate_tool_rules,
    extract_tool_resource,
)
from harness_agent.policy.sensitive_paths import requires_safety_check
from harness_agent.policy.safe_commands import is_safe_command
from harness_agent.policy.bash_floors import evaluate_safety_floors
from harness_agent.policy.bash_parser import extract_segments
from harness_agent.policy.concurrency import is_shell_command_mutating
from harness_agent.tools.file_tool_catalog import FILESYSTEM_WRITE_TOOL_NAMES
from harness_agent.tools.plan_file import PLAN_VIRTUAL_PATH, is_plan_virtual_path
from harness_agent.tracing import FunctionCall, current_trace, func_monitor

if TYPE_CHECKING:
    from langchain.agents.middleware.types import ModelRequest, ModelResponse

    from harness_agent.policy.classifier import SafetyClassifier

logger = logging.getLogger(__name__)

# default / auto-edit / auto 三种模式共用同一组需要进入 HITL 的工具：
# - 编辑类工具必须纳入：敏感路径（如 .git/config）的编辑仍需预检弹窗确认，工作区内
#   非敏感编辑由预检自动放行；auto 模式下还要经过四层过滤器（F1 快速通道放行，
#   敏感路径与 F4 回退仍走弹窗审批）。
# - 只读工具纳入是为了工作区外目录信任审批；工作区内读取由预检直接放行。
_HITL_TOOLS = frozenset(
    {
        "execute",
        *FILESYSTEM_WRITE_TOOL_NAMES,
        "ls",
        "read_file",
        "glob",
        "grep",
        "task",
        "web_fetch",
    }
)
_PLAN_DIRECTORY_TRUST_TOOLS = frozenset({"ls", "read_file", "glob", "grep", "lsp"})
_PLAN_ALLOWED_TOOLS = frozenset(
    {
        "ls",
        "read_file",
        "glob",
        "grep",
        "ask_user",
        "web_search",
        "web_fetch",
        "lsp",
        "tool_search",
        "memory_search",
        "history_search",
        "enter_plan_mode",
        "exit_plan_mode",
    }
)


def unwrap_mcp_invoke(
    tool_name: str,
    tool_args: Mapping[str, Any],
) -> tuple[str, dict[str, Any], str | None]:
    """将 ``mcp_invoke`` 网关调用解包为底层目标工具名与参数字典。

    若入参缺失或格式非法，返回错误信息并由各安全策略层 fail closed 拒绝执行，
    防止模型通过网关绕过计划模式、deny 规则或自动模式破坏性守卫。
    """
    if tool_name != "mcp_invoke":
        return tool_name, dict(tool_args), None
    target_name = tool_args.get("tool_name")
    if not isinstance(target_name, str) or not target_name.strip():
        return "", {}, "mcp_invoke 缺少有效的 tool_name"
    target_name = target_name.strip()
    raw_arguments = tool_args.get("arguments")
    if raw_arguments is not None:
        if not isinstance(raw_arguments, Mapping):
            return target_name, {}, "mcp_invoke 的 arguments 必须是对象"
        return target_name, dict(raw_arguments), None
    raw_json = tool_args.get("arguments_json")
    if raw_json is not None:
        if not isinstance(raw_json, str):
            return target_name, {}, "mcp_invoke 的 arguments_json 必须是字符串"
        try:
            loaded = json.loads(raw_json)
        except ValueError as exc:
            return target_name, {}, f"mcp_invoke 的 arguments_json 不是合法 JSON: {exc}"
        if not isinstance(loaded, dict):
            return target_name, {}, "mcp_invoke 的 arguments_json 必须是 JSON 对象"
        return target_name, loaded, None
    return target_name, {}, None

PlanShellDecision = Literal["allow", "ask", "deny"]
"""Plan 约束下 Shell 命令的三态处置结果。"""


def emit_policy_decision(
    *,
    tool: str,
    tool_args: Mapping[str, object],
    approval_mode: str,
    decision: str,
    layer: str,
    call_id: str | None = None,
    rule_source: str | None = None,
    rule_pattern: str | None = None,
    classifier: str | None = None,
    floors: list[str] | None = None,
) -> None:
    """把一次审批决定写成 policy.evaluate。没有活跃 trace 时不产生事件。"""
    context = current_trace()
    if context is None:
        return
    recorder = context.recorder
    attributes: dict[str, object] = {
        "tool": tool,
        "approval_mode": approval_mode,
        "decision": decision,
        "layer": layer,
    }
    if call_id:
        attributes["call_id"] = call_id
    payload_id = recorder.payload("tool_args", dict(tool_args))
    if payload_id:
        attributes["args_ref"] = payload_id
    if rule_source:
        attributes["rule_source"] = rule_source
    if rule_pattern:
        attributes["rule_pattern"] = rule_pattern
    if classifier:
        attributes["classifier"] = classifier
    if floors:
        attributes["floors"] = floors
    identity = repr((tool, sorted(tool_args.items()), approval_mode, call_id or ""))
    digest = hashlib.sha256(identity.encode("utf-8")).hexdigest()
    span = recorder.start_span(
        "policy.evaluate",
        kind="POLICY",
        attributes=attributes,
        idempotency_key=f"policy:{digest}",
    )
    recorder.end_span(span)


def _decision_attributes(call: FunctionCall) -> Mapping[str, object]:
    """仅投影真实决策；异常或敏感调用参数不进入 Trace。"""
    return {} if call.error is not None else {"decision": call.result}


def _decision_idempotency_key(call: FunctionCall) -> str:
    """按决策输入识别重放；JSONL 只保留不可逆摘要，不写命令或路径。"""
    identity = repr((call.function.__name__, call.args, sorted(call.kwargs.items())))
    digest = hashlib.sha256(identity.encode("utf-8")).hexdigest()
    return f"policy:{digest}"


@func_monitor(
    name="policy.classifier",
    kind="POLICY",
    attributes=_decision_attributes,
    idempotency_key=_decision_idempotency_key,
)
def classify_plan_shell_command(command: object) -> PlanShellDecision:
    """把 Plan Shell 命令分为只读、明确写入和未知三类。

    只读判定复用审批系统现有的跨平台白名单与安全底线；明确文件/Git mutation
    复用并发安全模块的静态写入识别；高危但不属于普通文件写入的命令继续复用
    AUTO 的确定性破坏性规则。无法静态确认的命令保守交给单次人工审批。
    """
    if not isinstance(command, str) or not command.strip():
        return "ask"
    normalized = command.strip()
    segments = extract_segments(normalized)
    floors = evaluate_safety_floors(normalized)
    if (
        segments
        and all(is_safe_command(segment) for segment in segments)
        and not floors["any_floor_triggered"]
    ):
        return "allow"
    if is_shell_command_mutating(normalized):
        return "deny"
    auto_decision, _reason = evaluate_auto_mode("execute", {"command": normalized})
    if auto_decision == "deny":
        return "deny"
    return "ask"


def interrupt_on_for_approval_mode(
    approval_mode: ApprovalMode,
    *,
    preflight: Callable[[ToolCallRequest], bool] | None = None,
    extra_interrupt_tools: frozenset[str] | None = None,
    approval_descriptions: Mapping[str, Callable[[dict[str, Any], Any, Any], str]] | None = None,
    dynamic: bool = False,
) -> dict[str, Any] | None:
    """返回应由 HumanInTheLoopMiddleware 拦截的工具集合。

    计划模式为目录信任、未知 Shell 和提交计划开启审批通道，明确写入仍由
    ``PlanModeMiddleware`` 硬拒绝。YOLO 图仅在提供预检时保留休眠的 Shell
    通道，供同一 Run 动态进入 Plan 后启用；外部路径仍由边界中间件自动授予
    session 根。

    Args:
        extra_interrupt_tools: 需要一并纳入审批的额外工具名（如 MCP 工具）。
            在 default、auto-edit 和 auto 模式下生效；plan 与 yolo 忽略。
        approval_descriptions: 每个工具可选的动态审批描述。文件 mutation 使用它展示
            prepare 阶段生成的有界 diff 预览；完整拟议内容仍由一次性计划固定，其他工具
            继续使用框架默认描述。
        dynamic: 共享 AgentEngine 使用的动态模式开关。开启后编译所有可能在同一
            Run 内启用的审批通道，由 ``when`` 预检按当前 Run 状态决定是否暂停。
    """
    if approval_mode == "yolo" and preflight is None and not dynamic:
        return None
    if dynamic:
        # 共享图只编译一次；模式切换不能重新创建 HumanInTheLoopMiddleware，
        # 因此把各模式的安全上限通道合并，真正是否暂停交给动态 preflight。
        tool_names = (
            _HITL_TOOLS
            | _PLAN_DIRECTORY_TRUST_TOOLS
            | {"execute", "exit_plan_mode"}
        )
    elif approval_mode == "yolo":
        tool_names = frozenset({"execute"})
    elif approval_mode == "plan":
        tool_names = _PLAN_DIRECTORY_TRUST_TOOLS
    else:  # default / auto-edit / auto 共用同一组工具
        tool_names = _HITL_TOOLS
    if extra_interrupt_tools and (
        dynamic or approval_mode in {"default", "auto-edit", "auto"}
    ):
        tool_names = tool_names | extra_interrupt_tools
    if approval_mode == "plan" and not dynamic:
        tool_names = tool_names | {"execute", "exit_plan_mode"}
    from langchain.agents.middleware.human_in_the_loop import InterruptOnConfig

    interrupt_on: dict[str, InterruptOnConfig] = {}
    for name in tool_names:
        approval = InterruptOnConfig(allowed_decisions=["approve", "reject"])
        if preflight is not None:
            # HumanInTheLoopMiddleware 在实际 ToolNode 之前暂停。把与执行守卫
            # 共用的预检挂在 `when`：非法路径不弹窗；可信任外部路径弹目录信任卡片；
            # 工作区内读取不弹窗。
            approval["when"] = preflight
        if approval_descriptions is not None and (description := approval_descriptions.get(name)):
            approval["description"] = description
        interrupt_on[name] = approval
    return interrupt_on


def approval_mode_prompt(approval_mode: ApprovalMode) -> str:
    """生成追加到系统提示词的模式事实，不让项目指令改变实际策略。"""
    if approval_mode == "plan":
        return f"""

## 审批模式：计划（Plan Mode）

当前处于严格的计划模式。用户要求你先制定方案，不要执行修改。你必须遵守以下规划工作流：

1. **只读调研**：使用只读工具（`ls`、`read_file`、`glob`、`grep`、`lsp`、只读 Shell 命令）充分调查代码库，理解现有架构，主动寻找可复用的现有函数与模块，不要重复发明轮子。
2. **主动澄清**：遇到需求歧义、边界情况或技术选型权衡时，使用 `ask_user` 提问，不要自行盲目假设。
3. **规划期无需维护 Todo**：在此阶段不要调用 `write_todos` 创建任务清单（任务清单将在用户批准计划后的实现阶段使用）。规划阶段你的唯一产物是计划文件。
4. **撰写方案**：使用 `write_file` 将完整方案覆盖写入 `{PLAN_VIRTUAL_PATH}`（包含：改动背景、影响文件列表、可复用的现有代码、具体实现步骤及端到端验证方案）。
5. **提交审阅**：计划写完后，调用 `exit_plan_mode` 弹出审阅窗口等待用户批准。

【工具拦截原则】：
- 项目文件写入、修改系统的 Shell、子 Agent 与会写的 MCP 会被服务端直接拒绝。
- 若工具被拦截，不要重试或尝试绕过，直接把该操作作为执行步骤写进 `{PLAN_VIRTUAL_PATH}`。
"""
    if approval_mode == "auto-edit":
        return """

## 审批模式：自动编辑

工作区内的文件创建和编辑会自动执行；命令执行、删除和子 Agent 仍会等待
用户审批。工作区边界和其他安全策略始终有效。
"""
    if approval_mode == "auto":
        return """

## 审批模式：自动

系统通过多层过滤器自动判断工具调用安全性。只读操作和工作区内编辑自动
执行；破坏性命令被硬拦截；其他操作由 AI 分类器判断安全性。分类器不可用
时安全回退到手动审批。工作区边界和其他安全策略始终有效。
"""
    if approval_mode == "yolo":
        return """

## 审批模式：YOLO

Harness 不会为工具调用请求人工审批。工作区边界、Shell 白名单、远端沙箱
和其他硬性安全策略仍然有效，不能通过此模式绕过。
"""
    return """

## 审批模式：默认确认

文件创建或编辑、命令执行、删除和子 Agent 都需要用户确认；工作区边界和
其他硬性安全策略始终有效。
"""


class PlanModeMiddleware(AgentMiddleware[dict[str, Any], ContextT, ResponseT]):
    """计划模式拦截中间件：强制执行“只做调研、只写方案、禁止改代码”的安全约束。
    
    在计划模式下，用户希望 Agent 充分调查并给出周全的技术方案，而不是立即动手改代码。
    因此除了只读工具（ls/grep/read_file等）、会话规划文件（.harness/plan.md）和向用户追问（ask_user）之外，
    任何文件写入、代码删除以及可能产生破坏的 Shell 命令均被硬拒绝。
    """

    def __init__(self, approval_mode: ApprovalMode = "plan") -> None:
        """保存非共享图的构图期档位；共享图优先读取 RunContext。"""
        super().__init__()
        self._approval_mode = approval_mode

    def _constraint_active(self, request: ToolCallRequest) -> bool:
        """检查当前运行是否处于生效的计划模式约束下。"""
        from harness_agent.runtime.run_context import (
            RunContextError,
            plan_constraint_active,
            require_run_context,
        )

        try:
            context = require_run_context(getattr(request, "runtime", None))
        except RunContextError:
            return self._approval_mode == "plan"
        return plan_constraint_active(context)

    def _rejection(self, request: ToolCallRequest) -> ToolMessage:
        """返回友好清晰的拒绝提示，引导大模型将动作写入计划文件而非尝试强行执行。"""
        tool_call = request.tool_call
        tool_name = str(tool_call.get("name", "unknown"))
        extra = ""
        if tool_name == "write_todos":
            extra = "计划模式下无需维护任务清单。"
        elif tool_name in {"write_file", "edit_file", "delete_file"}:
            extra = f"唯一可写路径是 `{PLAN_VIRTUAL_PATH}`。"
        return ToolMessage(
            content=(
                f"计划模式拒绝 {tool_name}：当前是计划模式，不能执行此操作。"
                f"{extra}请使用只读调查，或把动作写进 `{PLAN_VIRTUAL_PATH}` 后调用 exit_plan_mode。"
            ),
            name=tool_name,
            tool_call_id=str(tool_call.get("id") or "plan-mode"),
            status="error",
        )

    def _is_allowed(self, request: ToolCallRequest) -> bool:
        """白名单、会话计划文件写入、以及声明只读的 MCP 可以放行。"""
        tool_name = str(request.tool_call.get("name", ""))
        if tool_name == "mcp_invoke":
            args = request.tool_call.get("args") or {}
            if not isinstance(args, Mapping):
                return False
            target_name, _target_args, unwrap_err = unwrap_mcp_invoke(tool_name, args)
            if unwrap_err is not None:
                return False
            return target_name in _PLAN_ALLOWED_TOOLS or _declared_read_only_tool(
                request, target_name
            )
        if tool_name in _PLAN_ALLOWED_TOOLS:
            return True
        if tool_name == "execute":
            args = request.tool_call.get("args") or {}
            command = args.get("command") if isinstance(args, dict) else None
            # ask 已经由 HITL 完成单次批准；这里只硬拒明确 mutation。
            return classify_plan_shell_command(command) != "deny"
        if tool_name in {"write_file", "edit_file"} and is_plan_virtual_path(_tool_file_path(request)):
            return True
        return _declared_read_only_tool(request, tool_name)

    def wrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Any],
    ) -> Any:
        """同步调用：处理进入/提交计划，未受约束时透明放行。"""
        tool_name = request.tool_call.get("name")
        if tool_name == "enter_plan_mode":
            from harness_agent.tools.tools_mode import request_plan_entry

            return request_plan_entry(request)
        if not self._constraint_active(request):
            return handler(request)
        if tool_name == "exit_plan_mode":
            from harness_agent.tools.tools_mode import submit_plan

            return submit_plan(request)
        if not self._is_allowed(request):
            return self._rejection(request)
        return handler(request)

    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[Any]],
    ) -> Any:
        """异步调用沿用相同运行时判定。"""
        tool_name = request.tool_call.get("name")
        if tool_name == "enter_plan_mode":
            from harness_agent.tools.tools_mode import request_plan_entry

            return request_plan_entry(request)
        if not self._constraint_active(request):
            return await handler(request)
        if tool_name == "exit_plan_mode":
            from harness_agent.tools.tools_mode import submit_plan

            return submit_plan(request)
        if not self._is_allowed(request):
            return self._rejection(request)
        return await handler(request)


def _tool_file_path(request: ToolCallRequest) -> str:
    """从文件工具参数取出目标路径。"""
    args = request.tool_call.get("args") or {}
    if not isinstance(args, dict):
        return ""
    for key in ("file_path", "path", "target_path"):
        value = args.get(key)
        if isinstance(value, str):
            return value
    return ""


def _declared_read_only_tool(request: ToolCallRequest, tool_name: str) -> bool:
    """MCP 等外部工具只有显式声明只读才放行；未声明 fail-closed。"""
    candidates: list[object] = []
    tool = getattr(request, "tool", None)
    if tool is not None:
        candidates.append(tool)
    runtime = getattr(request, "runtime", None)
    for item in getattr(runtime, "tools", None) or ():
        candidates.append(item)
    for candidate in candidates:
        if getattr(candidate, "name", None) != tool_name:
            continue
        if getattr(candidate, "is_read_only", False) is True:
            return True
        metadata = getattr(candidate, "metadata", None) or {}
        if isinstance(metadata, dict) and metadata.get("readOnlyHint") is True:
            return True
        annotations = getattr(candidate, "annotations", None)
        if annotations is not None and getattr(annotations, "read_only_hint", None) is True:
            return True
        if isinstance(annotations, dict) and annotations.get("readOnlyHint") is True:
            return True
    return False


class DenyRulesMiddleware(AgentMiddleware[dict[str, Any], ContextT, ResponseT]):
    """在所有审批模式下强制执行 deny 规则，deny 命中即硬拒绝。

    该中间件注册在所有其他中间件之前，确保 deny 规则不可被任何模式覆盖（包括 yolo）。
    """

    def __init__(self, rules_provider: Callable[[], list[PermissionRule]]) -> None:
        """初始化 deny 规则中间件。

        Args:
            rules_provider: 返回当前所有权限规则的回调函数。
        """
        self._rules_provider = rules_provider

    def _check_deny(self, request: ToolCallRequest) -> ToolMessage | None:
        """检查工具调用是否命中 deny 规则，命中则返回错误消息。"""
        tool_call = request.tool_call
        tool_name = str(tool_call.get("name", "unknown"))
        tool_args = tool_call.get("args") or {}
        if not isinstance(tool_args, dict):
            tool_args = {}

        target_name, target_args, unwrap_err = unwrap_mcp_invoke(tool_name, tool_args)
        if unwrap_err is not None:
            logger.info("approval_deny source=mcp_invoke_invalid tool=%s reason=%s", tool_name, unwrap_err)
            return ToolMessage(
                content=f"权限规则拒绝 {tool_name}：{unwrap_err}",
                name=tool_name,
                tool_call_id=str(tool_call.get("id") or "deny-rule"),
                status="error",
            )

        rules = self._rules_provider()
        if not rules:
            return None

        effect = evaluate_tool_rules(tool_name, tool_args, rules)
        if effect != "deny" and target_name != tool_name:
            effect = evaluate_tool_rules(target_name, target_args, rules)
        if effect == "deny":
            # L2 deny 硬拦截审计：记录拒绝原因，任何模式（包括 yolo）不可覆盖。
            matched_name = target_name if target_name != tool_name and evaluate_tool_rules(tool_name, tool_args, rules) != "deny" else tool_name
            matched_args = target_args if matched_name == target_name else tool_args
            logger.info(
                "approval_deny source=rule tool=%s resource=%s",
                matched_name,
                extract_tool_resource(matched_name, matched_args),
            )
            return ToolMessage(
                content=f"权限规则拒绝 {matched_name}：该操作已被 deny 规则禁止，不可覆盖。",
                name=tool_name,
                tool_call_id=str(tool_call.get("id") or "deny-rule"),
                status="error",
            )
        return None

    def wrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Any],
    ) -> Any:
        """同步调用：deny 规则命中时硬拒绝。"""
        rejection = self._check_deny(request)
        if rejection is not None:
            return rejection
        return handler(request)

    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[Any]],
    ) -> Any:
        """异步调用：deny 规则命中时硬拒绝。"""
        rejection = self._check_deny(request)
        if rejection is not None:
            return rejection
        return await handler(request)


class AutoDestructiveGuardMiddleware(AgentMiddleware[dict[str, Any], ContextT, ResponseT]):
    """AUTO 模式破坏性操作执行层守卫（F3 + F4 deny 兜底）。

    预检对 deny 决策会跳过审批弹窗，本中间件在工具实际执行前兜底硬拒绝，
    保证破坏性命令"直接拒绝、不经过弹窗"。注入了分类器时优先复用其决策
    缓存（模型响应阶段已完成分类），缓存未命中再走确定性过滤器判断。
    """

    def __init__(
        self,
        rules_provider: Callable[[], list[PermissionRule]] | None,
        workspace_root: str | None,
        classifier: SafetyClassifier | None = None,
        *,
        approval_mode: ApprovalMode = "auto",
        dynamic: bool = False,
    ) -> None:
        """初始化 AUTO 模式破坏性命令守卫。

        Args:
            rules_provider: 返回当前合并权限规则的回调；为 None 或返回空列表
                时跳过规则判断，直接进入 AUTO 四层过滤器。
            workspace_root: 工作区根目录，供 AUTO 过滤器判断路径归属。
            classifier: F4 LLM 分类器；提供时其决策缓存作为守卫依据。
            approval_mode: 构图期模式；动态共享图只作为缺失 runtime 时的回退。
            dynamic: 是否从当前 RunContext 读取实时模式。
        """
        self._rules_provider = rules_provider
        self._workspace_root = workspace_root
        self._classifier = classifier
        self._approval_mode = approval_mode
        self._dynamic = dynamic

    def _is_auto_active(self, request: ToolCallRequest) -> bool:
        """只有当前 Run 的 AUTO 档位才启用守卫；计划约束优先。"""
        if not self._dynamic:
            return self._approval_mode == "auto"
        from harness_agent.runtime.run_context import current_approval_mode, plan_constraint_active

        runtime = getattr(request, "runtime", None)
        context = getattr(runtime, "context", None)
        if plan_constraint_active(context):
            return False
        return current_approval_mode(context, fallback=self._approval_mode) == "auto"

    def _check(self, request: ToolCallRequest) -> ToolMessage | None:
        """检查工具调用是否应被 AUTO 模式硬拒绝，命中时返回错误消息。"""
        if not self._is_auto_active(request):
            return None
        tool_call = request.tool_call
        tool_name = str(tool_call.get("name", "unknown"))
        tool_args = tool_call.get("args") or {}
        if not isinstance(tool_args, dict):
            tool_args = {}

        eval_name, eval_args, unwrap_err = unwrap_mcp_invoke(tool_name, tool_args)
        if unwrap_err is not None:
            return self._rejection(tool_call, tool_name, unwrap_err, source="mcp_invoke_invalid")

        rules = self._rules_provider() if self._rules_provider is not None else []
        if rules:
            effect = evaluate_tool_rules(tool_name, tool_args, rules)
            if effect is None and eval_name != tool_name:
                effect = evaluate_tool_rules(eval_name, eval_args, rules)
            # deny 由 DenyRulesMiddleware 统一硬拒绝；allow 规则按设计优先于
            # AUTO 过滤器（用户明确批准的操作不再进入过滤器判断）。
            if effect in ("allow", "deny"):
                return None

        # 分类器决策缓存命中时直接执行其结论：deny 硬拒绝；allow/ask 放行
        # （ask 已由 HITL 弹窗处理，用户批准后才会走到执行层）。
        if self._classifier is not None:
            from harness_agent.policy.classifier import classifier_namespace_for_request

            cached = self._classifier.lookup_decision(
                str(tool_call.get("id") or ""),
                namespace=classifier_namespace_for_request(request),
            )
            if cached is not None:
                decision, reason = cached
                if decision == "deny":
                    return self._rejection(tool_call, tool_name, reason, source="classifier")
                return None

        decision, reason = evaluate_auto_mode(eval_name, eval_args, self._workspace_root)
        if decision == "deny":
            return self._rejection(
                tool_call, tool_name, reason, source="auto_destructive_guard"
            )
        return None

    @staticmethod
    def _rejection(
        tool_call: dict[str, Any], tool_name: str, reason: str, *, source: str
    ) -> ToolMessage:
        """生成硬拒绝消息并记录审计日志；静默拒绝必须留痕。"""
        logger.info(
            "approval_deny source=%s tool=%s reason=%s", source, tool_name, reason
        )
        return ToolMessage(
            content=f"AUTO 模式拒绝 {tool_name}：{reason}",
            name=tool_name,
            tool_call_id=str(tool_call.get("id") or "auto-deny"),
            status="error",
        )

    def wrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Any],
    ) -> Any:
        """同步调用：AUTO 模式 F3 硬拒绝时不调用底层 handler。"""
        rejection = self._check(request)
        if rejection is not None:
            return rejection
        return handler(request)

    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[Any]],
    ) -> Any:
        """异步调用：AUTO 模式 F3 硬拒绝时不调用底层 handler。"""
        rejection = self._check(request)
        if rejection is not None:
            return rejection
        return await handler(request)


class AutoClassifierMiddleware(AgentMiddleware[dict[str, Any], ContextT, ResponseT]):
    """AUTO 模式 F4 分类器中间件：在模型响应阶段完成安全分类。

    HITL 预检（``when`` 回调）是同步的，无法在其中调用 LLM。本中间件挂在
    模型调用链上：模型返回工具调用后、HITL after_model 裁决前，对每个会进入
    F4 的调用执行两阶段分类，并把结论写入分类器决策缓存。预检与执行层守卫
    随后读取缓存决定弹窗与否，保证同一次工具调用最多被分类一次。

    分类前的裁决顺序与预检保持一致：deny/allow 规则、敏感路径和 F1-F3
    确定性过滤器能给出结论的调用不消耗分类器额度。
    """

    def __init__(
        self,
        classifier: SafetyClassifier,
        rules_provider: Callable[[], list[PermissionRule]] | None,
        workspace_root: str | None,
        *,
        approval_mode: ApprovalMode = "auto",
        dynamic: bool = False,
    ) -> None:
        """初始化 F4 分类器中间件。

        Args:
            classifier: 两阶段 LLM 安全分类器，同时充当决策缓存。
            rules_provider: 返回当前合并权限规则的回调。
            workspace_root: 工作区根目录，供 AUTO 过滤器判断路径归属。
            approval_mode: 构图期模式；动态共享图只作为缺失 runtime 时的回退。
            dynamic: 是否从当前 RunContext 读取实时模式。
        """
        self._classifier = classifier
        self._rules_provider = rules_provider
        self._workspace_root = workspace_root
        self._approval_mode = approval_mode
        self._dynamic = dynamic

    def _is_auto_active(self, request: object) -> bool:
        """模型响应到达时按当前 Run 事实判断是否仍在 AUTO。"""
        if not self._dynamic:
            return self._approval_mode == "auto"
        from harness_agent.runtime.run_context import current_approval_mode, plan_constraint_active

        runtime = getattr(request, "runtime", None)
        context = getattr(runtime, "context", None)
        if plan_constraint_active(context):
            return False
        return current_approval_mode(context, fallback=self._approval_mode) == "auto"

    def _needs_classifier(self, tool_name: str, tool_args: dict[str, Any]) -> bool:
        """判断调用是否会进入 F4：规则和确定性过滤器已裁决的不需要分类。"""
        rules = self._rules_provider() if self._rules_provider is not None else []
        if rules:
            effect = evaluate_tool_rules(tool_name, tool_args, rules)
            # deny 由 DenyRulesMiddleware 硬拒绝；allow 由预检/守卫处理
            # （敏感路径仍弹窗），两者都不需要分类器参与。
            if effect in ("allow", "deny"):
                return False
        # 敏感路径由预检强制弹窗，结论确定，不进入分类器。
        if requires_safety_check(tool_name, tool_args):
            return False
        # F1/F2 放行与 F3 硬拦截都是确定性结论；仅 ask（F4 未决）需要分类。
        decision, _ = evaluate_auto_mode(tool_name, tool_args, self._workspace_root)
        return decision == "ask"

    async def _classify_response(self, response: Any, request: object) -> None:
        """对模型响应中的工具调用逐个分类并记录结论。"""
        if not self._is_auto_active(request):
            return
        from harness_agent.policy.classifier import classifier_namespace_for_request

        namespace = classifier_namespace_for_request(request)
        for tool_call in _iter_response_tool_calls(response):
            tool_call_id = str(tool_call.get("id") or "")
            tool_name = str(tool_call.get("name") or "")
            tool_args = tool_call.get("args") or {}
            if not isinstance(tool_args, dict):
                tool_args = {}
            if not tool_name or self._classifier.lookup_decision(
                tool_call_id, namespace=namespace
            ):
                continue
            if not self._needs_classifier(tool_name, tool_args):
                continue
            decision, reason = await self._classifier.aclassify(
                tool_name, tool_args, namespace=namespace
            )
            self._classifier.record_decision(
                tool_call_id, decision, reason, namespace=namespace
            )

    def _classify_response_sync(self, response: Any, request: object) -> None:
        """同步路径分类：阻塞调用模型，仅供同步执行与测试使用。"""
        if not self._is_auto_active(request):
            return
        from harness_agent.policy.classifier import classifier_namespace_for_request

        namespace = classifier_namespace_for_request(request)
        for tool_call in _iter_response_tool_calls(response):
            tool_call_id = str(tool_call.get("id") or "")
            tool_name = str(tool_call.get("name") or "")
            tool_args = tool_call.get("args") or {}
            if not isinstance(tool_args, dict):
                tool_args = {}
            if not tool_name or self._classifier.lookup_decision(
                tool_call_id, namespace=namespace
            ):
                continue
            if not self._needs_classifier(tool_name, tool_args):
                continue
            decision, reason = self._classifier.classify(
                tool_name, tool_args, namespace=namespace
            )
            self._classifier.record_decision(
                tool_call_id, decision, reason, namespace=namespace
            )

    def wrap_model_call(
        self,
        request: ModelRequest[dict[str, Any]],
        handler: Callable[[ModelRequest[dict[str, Any]]], ModelResponse[Any]],
    ) -> Any:
        """同步模型调用：先取响应，再对其中的工具调用分类。"""
        response = handler(request)
        self._classify_response_sync(response, request)
        return response

    async def awrap_model_call(
        self,
        request: ModelRequest[dict[str, Any]],
        handler: Callable[[ModelRequest[dict[str, Any]]], Awaitable[ModelResponse[Any]]],
    ) -> Any:
        """异步模型调用：先取响应，再对其中的工具调用异步分类。"""
        response = await handler(request)
        await self._classify_response(response, request)
        return response


def _iter_response_tool_calls(response: Any) -> list[dict[str, Any]]:
    """从模型响应中收集工具调用，兼容 AIMessage 与各类响应包装。"""
    target = getattr(response, "model_response", None) or response
    result = getattr(target, "result", None)
    messages = result if isinstance(result, (list, tuple)) else [target]
    calls: list[dict[str, Any]] = []
    for message in messages:
        if isinstance(message, AIMessage):
            for tool_call in message.tool_calls:
                if isinstance(tool_call, dict):
                    calls.append(tool_call)
    return calls


# ---------------------------------------------------------------------------
# 多级审批流水线
# ---------------------------------------------------------------------------

PermissionDecision = Literal["allow", "ask", "deny"]
"""审批流水线最终决策：allow 直接执行，ask 需要用户审批，deny 硬拒绝。"""


def evaluate_permission(
    tool_name: str,
    tool_args: dict[str, Any],
    approval_mode: ApprovalMode,
    rules: list[PermissionRule] | None = None,
    *,
    auto_filter: Callable[[str, dict[str, Any]], PermissionDecision] | None = None,
    call_id: str | None = None,
) -> PermissionDecision:
    """多级安全审批流水线裁决总入口。
    
    当模型请求调用任何工具时，按照如下严格的 6 层顺序做权限判定：
    - L1：提取工具风险分类（只读、编辑、命令执行等）；
    - L2：检查绝对拒绝（deny）黑名单规则，命中则立即硬拒绝（任何模式包括 yolo 均不可覆盖）；
    - L3：纯只读工具（ls, read_file, grep 等）直接放行；
    - L3.1：Shell 安全只读命令（如 git status, cargo check 等）在非计划模式下放行；
    - L3.5：敏感路径保护（如修改 .git/config、密钥、环境变量等），强制弹窗让人类确认；
    - L4：评估用户与项目自定义规则（用户历史选择过“总是允许”或“需要确认”）；
    - L5：按当前审批模式档位（plan / default / auto-edit / auto / yolo）查表决定；
    - L6：执行外部插件安全钩子（只能收紧拒绝，不可放宽权限）。

    Returns:
        PermissionDecision: 最终裁决结果：
        - "allow": 具备充分授权，直接执行；
        - "ask": 存在潜在变更风险，需要向人类用户弹出审批卡片；
        - "deny": 违反安全策略或黑名单，服务端直接拦截并向模型报错。
    """
    def finish(decision: PermissionDecision, layer: str, **extra: object) -> PermissionDecision:
        """记录这一层的决定后返回，供父代理预检复用同一字段。"""
        raw_floors = extra.get("floors")
        emit_policy_decision(
            tool=tool_name,
            tool_args=tool_args,
            approval_mode=str(approval_mode),
            decision=decision,
            layer=layer,
            call_id=call_id,
            rule_source=extra.get("rule_source") if isinstance(extra.get("rule_source"), str) else None,
            rule_pattern=extra.get("rule_pattern") if isinstance(extra.get("rule_pattern"), str) else None,
            classifier=extra.get("classifier") if isinstance(extra.get("classifier"), str) else None,
            floors=[item for item in raw_floors if isinstance(item, str)] if isinstance(raw_floors, list) else None,
        )
        return decision

    # L1: 工具风险声明提取
    kind = get_tool_kind(tool_name)

    # L2: deny 规则硬拦截（任何模式不可覆盖）
    if rules:
        effect = evaluate_tool_rules(tool_name, tool_args, rules)
        if effect == "deny":
            return finish("deny", "L2")

    # L3: 只读工具放行（READ/INTERACT/PLAN 类别）
    if is_read_only(tool_name):
        return finish("allow", "L3")

    # L3.1: Shell 安全命令白名单（非 plan 模式下自动放行只读安全的命令）
    # 仅对 execute 工具生效，且需要检查安全底线。
    # 链式命令必须逐段判定：任一段不在白名单内则整体不走快速放行，
    # 防止 "git status && rm -rf /" 这类危险命令借首段白名单逃逸。
    if tool_name == "execute" and approval_mode != "plan":
        command = str(tool_args.get("command", "")).strip()
        if command:
            segments = extract_segments(command)
            if segments and all(is_safe_command(segment) for segment in segments):
                # 白名单命中，但仍需检查安全底线
                floors = evaluate_safety_floors(command)
                if not floors["any_floor_triggered"]:
                    return finish("allow", "L3.1")
                # 底线触发，强制 ask
                logger.info("安全命令白名单命中但底线触发: %s", command)
                names = [
                    str(item.get("floor"))
                    for item in floors.get("floors", [])
                    if isinstance(item, dict) and item.get("floor")
                ]
                return finish("ask", "L3.1", floors=names)

    # L3.5: 敏感路径 safetyCheck（yolo 免疫）
    if approval_mode != "yolo" and requires_safety_check(tool_name, tool_args):
        return finish("ask", "L3.5")

    # L4: 规则评估（allow/ask 规则，两级优先级）
    if rules:
        effect = evaluate_tool_rules(tool_name, tool_args, rules)
        if effect == "allow":
            # Shell：按规则前缀的剩余部分复核安全底线（ZC-117 约束 B）
            if tool_name == "execute":
                from harness_agent.policy.bash_matcher import allow_remainder_triggers_floor

                command = str(tool_args.get("command", "")).strip()
                if command and allow_remainder_triggers_floor(command, rules):
                    return finish("ask", "L4")
            return finish("allow", "L4")
        if effect == "ask":
            return finish("ask", "L4")

    # L5: 审批模式覆盖（按 ToolKind 查表）
    mode_perm = get_mode_permission(kind, approval_mode)

    # auto 模式下 "filter" 表示进入 AUTO 四层过滤器
    if mode_perm == "filter":
        if auto_filter is not None:
            return finish(auto_filter(tool_name, tool_args), "L5")
        # 过滤器不可用时回退到 ask（安全优先）
        return finish("ask", "L5")

    decision = mode_perm  # type: ignore[assignment]

    return finish(decision, "L5")
