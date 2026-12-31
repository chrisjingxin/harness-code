"""Agent factory tests using a fake model that supports tool binding."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Sequence

import pytest
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage
from langchain_core.runnables import Runnable
from pydantic import Field


class ToolCallingFakeChatModel(GenericFakeChatModel):
    """Generic fake model with the minimal bind_tools contract deepagents needs."""

    def bind_tools(
        self,
        tools: Sequence[Any],
        *,
        tool_choice: str | None = None,
        **kwargs: Any,
    ) -> Runnable:
        return self


class RecordingFakeChatModel(ToolCallingFakeChatModel):
    """记录模型实际收到的消息，用于验证共享图的动态 Context 注入。"""

    received: list[list[BaseMessage]] = Field(default_factory=list)

    def _generate(self, messages: list[BaseMessage], *args: Any, **kwargs: Any):
        """保存模型输入后继续使用 GenericFakeChatModel 的离线响应。"""
        self.received.append(list(messages))
        return super()._generate(messages, *args, **kwargs)


def _make_fake_model() -> ToolCallingFakeChatModel:
    model = ToolCallingFakeChatModel(messages=iter([AIMessage(content="ok")]))
    model.profile = {"max_input_tokens": 200000}
    return model


def _create_agent():
    from harness_agent.runtime.agent import create_harness_agent

    return create_harness_agent(
        model=_make_fake_model(),
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
    )


def test_create_harness_agent_returns_compiled_graph():
    agent = _create_agent()
    assert hasattr(agent, "astream")
    assert hasattr(agent, "ainvoke")


@pytest.mark.asyncio
async def test_real_agent_graph_rejects_answer_without_text_or_tool_call() -> None:
    """真实图里的 guard 必须把「只有思考、没有正文」的回答判成空回答。"""
    from harness_agent.runtime.agent import create_harness_agent
    from harness_agent.runtime.model_output_guard import EmptyModelResponseError

    model = ToolCallingFakeChatModel(messages=iter([AIMessage(content="")]))
    model.profile = {"max_input_tokens": 200000}
    agent = create_harness_agent(
        model=model,
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
    )

    with pytest.raises(EmptyModelResponseError):
        await agent.ainvoke(
            {"messages": [HumanMessage(content="把主题色改为红色")]},
            config={"configurable": {"thread_id": "empty-answer"}},
        )


def test_shared_engine_with_skills_builds_without_backend_factory(tmp_path: Path) -> None:
    """deepagents 0.7 拒绝 backend factory；共享图必须在构图时传入实例。"""
    from langgraph.checkpoint.memory import MemorySaver

    from harness_agent.policy.capability_policy import (
        BUILTIN_TOOL_NAMES,
        resolve_effective_capability_view,
    )
    from harness_agent.runtime.agent import create_harness_agent
    from harness_agent.runtime.agent_catalog import EffectiveExecutionPolicy
    from harness_agent.runtime.agent_execution import AgentExecutionRegistry

    policy = EffectiveExecutionPolicy(
        policy_ids=("main",),
        tools=None,
        mcp_tools=None,
        skills=None,
        filesystem_read=None,
        filesystem_write=None,
        shell=None,
        network=None,
        isolation="local",
        approval_mode="default",
    )
    view = resolve_effective_capability_view(policy, available_tools=BUILTIN_TOOL_NAMES)
    agent = create_harness_agent(
        model=_make_fake_model(),
        cwd=str(tmp_path),
        checkpointer=MemorySaver(),
        enable_skills=True,
        enable_memory=False,
        enable_ask_user=False,
        shared_engine=True,
        capability_view=view,
        execution_registry=AgentExecutionRegistry(),
    )
    assert hasattr(agent, "ainvoke")


def test_default_tool_schema_exposes_only_canonical_snapshot_file_mutations():
    """静态 schema/指纹与运行时 contract 共用同一套 Snapshot 文件参数。"""
    from harness_agent.runtime.agent import default_tool_schemas

    schemas = {str(schema["name"]): schema["parameters"] for schema in default_tool_schemas()}
    names = set(schemas)
    assert "apply_patch" not in names
    assert schemas["edit_file"] == {
        "file_path": "string",
        "snapshot_id": "string",
        "edits": "array",
    }
    assert schemas["delete_file"] == {"file_path": "string", "snapshot_id": "string"}


def test_subagent_prompt_and_edit_schema_describe_the_same_restricted_empty_file_edit() -> None:
    """子 Agent 提示词与 edit_file 工具 schema 都只允许用空 old_string 初始化已读空文件。

    主提示词不再重复这套机制：它由 edit_file 的 description 与参数 schema 承载，
    对主 Agent 和子 Agent 同时可见；子 Agent 另有边界提示词兜底。
    """
    import json

    from harness_agent.runtime.agent import _LOCAL_SUBAGENT_BOUNDARY_PROMPT
    from harness_agent.tools.snapshot_file_schema import create_file_tool_definitions

    prompt = _LOCAL_SUBAGENT_BOUNDARY_PROMPT
    assert '""' in prompt and "old_string" in prompt
    assert "空字符串不能用于非空文件插入" in prompt
    assert "只能有这一项" in prompt
    assert "同一文件的多处修改必须放进" in prompt
    assert "不支持 `replace_all`" in prompt

    edit_tool = next(
        tool for tool in create_file_tool_definitions() if tool.name == "edit_file"
    )
    schema_text = json.dumps(edit_tool.args_schema.model_json_schema(), ensure_ascii=False)
    surface = f"{edit_tool.description}\n{schema_text}"
    assert "old_string" in surface
    assert "空字符串" in surface
    assert "只能有这一项" in surface
    assert "同一文件的多处修改必须放进" in surface
    assert "不支持 replace_all" in surface


async def test_auto_mode_preflight_uses_classifier_cache_end_to_end():
    """接线回归：auto 模式分类器缓存 allow 命中时不弹窗，工具直接执行。

    防止 create_harness_agent 组装预检时丢失 classifier 参数导致
    F4 缓存永远查不到、所有未决调用回退弹窗。
    """
    from langchain_core.messages import ToolMessage
    from langgraph.checkpoint.memory import MemorySaver

    from harness_agent.policy.classifier import SafetyClassifier
    from harness_agent.runtime.agent import create_harness_agent

    call = AIMessage(
        content="",
        tool_calls=[
            {
                "name": "execute",
                "args": {"command": "python --version"},
                "id": "call-1",
                "type": "tool_call",
            }
        ],
    )
    model = ToolCallingFakeChatModel(messages=iter([call, AIMessage(content="done")]))
    model.profile = {"max_input_tokens": 200000}
    classifier = SafetyClassifier(model=object())  # type: ignore[arg-type]
    classifier.record_decision("call-1", "allow", "回归缓存")

    agent = create_harness_agent(
        model,
        checkpointer=MemorySaver(),
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        approval_mode="auto",
        classifier=classifier,
    )
    result = await agent.ainvoke(
        {"messages": [HumanMessage(content="看下版本")]},
        config={"configurable": {"thread_id": "auto-classifier-cache"}},
    )

    assert "__interrupt__" not in result
    assert any(isinstance(message, ToolMessage) for message in result["messages"])


async def test_shared_graph_uses_new_mode_before_tool_dispatch(tmp_path: Path):
    """同一共享图中模型返回工具调用后切到 YOLO，dispatch 必须立即采用新档位。"""
    from langgraph.checkpoint.memory import MemorySaver
    from harness_agent.runtime.agent import create_harness_agent
    from harness_agent.runtime.run_context import ApprovalModeState, RunContext
    from harness_agent.threads.context_lifecycle import prepare_embedded_context_snapshot

    class FlipAfterFirstResponse(ToolCallingFakeChatModel):
        """在首个模型响应与 ToolNode 之间模拟用户切档。"""

        def __init__(self, state: ApprovalModeState, **kwargs: Any) -> None:
            super().__init__(**kwargs)
            self._state = state
            self._calls = 0

        def bind_tools(self, *_args: Any, **_kwargs: Any) -> Runnable:
            return self

        def _generate(self, messages: list[BaseMessage], *args: Any, **kwargs: Any):
            self._calls += 1
            result = super()._generate(messages, *args, **kwargs)
            if self._calls == 1:
                self._state.set("yolo")
            return result

    state = ApprovalModeState("default")
    model = FlipAfterFirstResponse(
        state,
        messages=iter(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "write_file",
                            "args": {"file_path": "/dynamic.txt", "content": "updated"},
                            "id": "dynamic-write",
                            "type": "tool_call",
                        }
                    ],
                ),
                AIMessage(content="done"),
            ]
        ),
    )
    model.profile = {"max_input_tokens": 200_000}
    agent = create_harness_agent(
        model,
        cwd=str(tmp_path),
        checkpointer=MemorySaver(),
        approval_mode="default",
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        shared_engine=True,
    )
    context = RunContext(
        thread_id="dynamic-dispatch",
        run_id="run-dynamic-dispatch",
        approval_mode="default",
        approval_state=state,
        context_snapshot=prepare_embedded_context_snapshot(
            thread_id="dynamic-dispatch",
            system_prompt="dynamic dispatch",
            workspace=str(tmp_path),
            sandboxed=False,
            provider=None,
            approval_mode="default",
            skill_registry=None,
            enable_memory=False,
            enable_skills=False,
            enable_ask_user=False,
        ),
    )

    result = await agent.ainvoke(
        {"messages": [HumanMessage(content="写文件")]},
        config={"configurable": {"thread_id": "dynamic-dispatch"}},
        context=context,
    )

    assert "__interrupt__" not in result
    assert (tmp_path / "dynamic.txt").read_text(encoding="utf-8") == "updated"
    assert state.snapshot() == ("yolo", 1)


async def test_missing_tool_call_id_survives_assistant_tool_next_model_chain() -> None:
    """合法缺失 ID 由 assistant 规范化，并贯穿 ToolNode 到下一次模型请求。"""
    from langchain_core.tools import StructuredTool

    from harness_agent.runtime.agent import create_harness_agent

    observed: list[str] = []

    def remember(value: str) -> str:
        observed.append(value)
        return f"remembered:{value}"

    tool = StructuredTool.from_function(
        func=remember,
        name="remember",
        description="记录一段测试文本",
    )
    model = RecordingFakeChatModel(
        messages=iter(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {"id": None, "name": "remember", "args": {"value": "x"}}
                    ],
                ),
                AIMessage(content="done"),
            ]
        )
    )
    model.profile = {"max_input_tokens": 200_000}
    agent = create_harness_agent(
        model,
        tools=[tool],
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        approval_mode="yolo",
    )

    result = await agent.ainvoke(
        {"messages": [HumanMessage(content="记住 x")]},
        config={"configurable": {"thread_id": "missing-id-chain"}},
    )

    assistant = next(
        message
        for message in result["messages"]
        if isinstance(message, AIMessage) and message.tool_calls
    )
    tool_message = next(
        message for message in result["messages"] if message.type == "tool"
    )
    call_id = assistant.tool_calls[0]["id"]
    assert isinstance(call_id, str) and call_id
    assert tool_message.tool_call_id == call_id
    assert observed == ["x"]
    assert result["messages"][-1].content == "done"
    assert any(
        any(
            message.type == "tool"
            and message.tool_call_id == call_id
            for message in messages
        )
        for messages in model.received[1:]
    )


async def test_unknown_tool_keeps_original_id_without_provider_retry() -> None:
    """结构合法但未授权的工具只返回原 ID 策略错误，不消耗 provider retry。"""
    from harness_agent.runtime.agent import create_harness_agent

    original_id = "unknown-call-1"
    model = RecordingFakeChatModel(
        messages=iter(
            [
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "id": original_id,
                            "name": "not_registered",
                            "args": {},
                        }
                    ],
                ),
                AIMessage(content="done"),
            ]
        )
    )
    model.profile = {"max_input_tokens": 200_000}
    agent = create_harness_agent(
        model,
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        approval_mode="yolo",
    )

    result = await agent.ainvoke(
        {"messages": [HumanMessage(content="调用未知工具")]},
        config={"configurable": {"thread_id": "unknown-tool-no-retry"}},
    )

    rejected = next(
        message
        for message in result["messages"]
        if message.type == "tool" and message.status == "error"
    )
    assert rejected.tool_call_id == original_id
    assert result["messages"][-1].content == "done"
    assert len(model.received) == 2


async def test_default_hitl_registers_prepared_file_diff_for_host_approval(tmp_path: Path):
    """真实 Agent 图把已固定 diff 登记到当前 Run，而不在描述中复制源码。"""
    from langgraph.checkpoint.memory import MemorySaver

    from harness_agent.threads.snapshots import ThreadSnapshotStore
    from harness_agent.threads.text_backend import LocalTextMutationBackend
    from harness_agent.tools.snapshot_file_contract import create_snapshot_file_tool_contract
    from harness_agent.runtime.agent import create_harness_agent
    from harness_agent.runtime.run_context import RunContext
    from harness_agent.threads.context_lifecycle import prepare_embedded_context_snapshot

    target = tmp_path / "approval.txt"
    # 显式写入 LF 字节：Windows 的 write_text 会把 \n 翻成 \r\n，
    # 导致与下方固定以 LF 记录的 snapshot identity 不一致。
    target.write_bytes(b"before\n")
    backend = LocalTextMutationBackend(tmp_path)
    document = backend.read_text_document("/approval.txt")
    snapshots = ThreadSnapshotStore()
    record = snapshots.record_read(
        "prepared-diff",
        "/approval.txt",
        backend.backend_id,
        document.content,
        offset=0,
        limit=1,
        raw_bytes=b"before\n",
    )
    assert record is not None
    call = AIMessage(
        content="",
        tool_calls=[
            {
                "name": "edit_file",
                "args": {
                    "file_path": "/approval.txt",
                    "snapshot_id": record.snapshot_id,
                    "edits": [{"old_string": "before\n", "new_string": "approved\n"}],
                },
                "id": "prepared-edit",
            }
        ],
    )
    model = ToolCallingFakeChatModel(messages=iter([call, AIMessage(content="done")]))
    model.profile = {"max_input_tokens": 200_000}
    contract = create_snapshot_file_tool_contract(
        object(),
        snapshot_store=snapshots,
        text_backend=backend,
    )
    agent = create_harness_agent(
        model,
        cwd=str(tmp_path),
        checkpointer=MemorySaver(),
        approval_mode="default",
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        file_tool_contract=contract,
        shared_engine=True,
    )
    context = RunContext(
        thread_id="prepared-diff",
        run_id="run-prepared-diff",
        context_snapshot=prepare_embedded_context_snapshot(
            thread_id="prepared-diff",
            system_prompt="test",
            workspace=str(tmp_path),
            sandboxed=False,
            provider=None,
            approval_mode="default",
            skill_registry=None,
            enable_memory=False,
            enable_skills=False,
            enable_ask_user=False,
        ),
        approval_mode="default",
        snapshot_store=snapshots,
    )

    result = await agent.ainvoke(
        {"messages": [HumanMessage(content="修改文件")]},
        config={"configurable": {"thread_id": "prepared-diff"}},
        context=context,
    )

    interrupt = result["__interrupt__"][0].value
    action = interrupt["action_requests"][0]
    assert action["args"]["file_path"] == "/approval.txt"
    assert action["description"] == "文件变更需要审批"
    assert "-before" not in action["description"]
    presentation = context.approval_presentations.lookup("edit_file", action["args"])
    assert presentation is not None
    assert presentation["kind"] == "file_diff"
    assert presentation["unified_diff"] == contract.approval_details(
        {"name": "edit_file", "id": "prepared-edit", "args": action["args"]},
        None,
        SimpleNamespace(context=context),
    ).presentation["unified_diff"]
    assert "-before" in presentation["unified_diff"]
    assert "+approved" in presentation["unified_diff"]


async def test_runtime_plan_entry_rejects_project_write_in_same_graph_run(
    tmp_path: Path, monkeypatch
) -> None:
    """用户点头恢复同一 Run 后，项目写入直接硬拒，不再弹普通 mutation 审批。"""
    from langchain_core.messages import ToolMessage
    from langgraph.checkpoint.memory import MemorySaver
    from langgraph.types import Command

    from harness_agent.runtime.agent import create_harness_agent
    from harness_agent.runtime.run_context import RunContext
    from harness_agent.threads.context_lifecycle import prepare_embedded_context_snapshot

    enter = AIMessage(
        content="",
        tool_calls=[
            {
                "name": "enter_plan_mode",
                "args": {},
                "id": "call-enter-plan",
                "type": "tool_call",
            }
        ],
    )
    forbidden_write = AIMessage(
        content="",
        tool_calls=[
            {
                "name": "write_file",
                "args": {"file_path": "/blocked.txt", "content": "no"},
                "id": "call-blocked-write",
                "type": "tool_call",
            }
        ],
    )
    model = ToolCallingFakeChatModel(
        messages=iter([enter, forbidden_write, AIMessage(content="done")])
    )
    model.profile = {"max_input_tokens": 200_000}
    agent = create_harness_agent(
        model,
        cwd=str(tmp_path),
        checkpointer=MemorySaver(),
        approval_mode="default",
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        shared_engine=True,
    )
    context = RunContext(
        thread_id="runtime-plan-entry",
        run_id="run-runtime-plan-entry",
        context_snapshot=prepare_embedded_context_snapshot(
            thread_id="runtime-plan-entry",
            system_prompt="test",
            workspace=str(tmp_path),
            sandboxed=False,
            provider=None,
            approval_mode="default",
            skill_registry=None,
            enable_memory=False,
            enable_skills=False,
            enable_ask_user=False,
        ),
        approval_mode="default",
    )
    monkeypatch.setattr(
        "harness_agent.tools.tools_mode.ensure_plan_file", lambda _thread_id: None
    )
    config = {"configurable": {"thread_id": "runtime-plan-entry"}}

    first = await agent.ainvoke(
        {"messages": [HumanMessage(content="先做计划")]},
        config=config,
        context=context,
    )
    entry_interrupt = first["__interrupt__"][0]
    resumed = await agent.ainvoke(
        Command(
            resume={
                entry_interrupt.id: {"decisions": [{"type": "approve"}]}
            }
        ),
        config=config,
        context=context,
    )

    assert "__interrupt__" not in resumed
    rejection = next(
        message
        for message in resumed["messages"]
        if isinstance(message, ToolMessage)
        and message.tool_call_id == "call-blocked-write"
    )
    assert rejection.status == "error"
    assert "计划模式拒绝 write_file" in str(rejection.content)
    assert context.plan_constraint.active is True
    assert not (tmp_path / "blocked.txt").exists()


async def test_production_toolnode_attaches_bounded_lsp_diagnostics_after_write(tmp_path: Path):
    """真实 ToolNode 的异步文件入口在提交后追加 LSP 摘要，而不会回显诊断正文。"""
    import json

    from langchain.agents.middleware import AgentMiddleware
    from langchain_core.messages import ToolMessage
    from langgraph.checkpoint.memory import MemorySaver

    from harness_agent.runtime.agent import create_harness_agent

    class FakeLspManager:
        """模拟 Host 注入的已连接 LSP，只返回一项包含不可信正文的诊断。"""

        async def query(self, *_args: Any, **_kwargs: Any) -> dict[str, object]:
            return {
                "action": "diagnostics",
                "results": {
                    "kind": "full",
                    "items": [
                        {
                            "range": {"start": {"line": 0}, "end": {"line": 0}},
                            "severity": 1,
                            "code": "TEST001",
                            "message": "diagnostic-body-must-not-appear",
                        }
                    ],
                },
            }

    call = AIMessage(
        content="",
        tool_calls=[
                {
                    "name": "write_file",
                    "args": {"file_path": str(tmp_path / "new.txt"), "content": "created\n"},
                "id": "write-with-lsp",
            }
        ],
    )
    model = ToolCallingFakeChatModel(messages=iter([call, AIMessage(content="done")]))
    model.profile = {"max_input_tokens": 200_000}
    plugin_runtime = SimpleNamespace(lsp=FakeLspManager(), middleware=AgentMiddleware())
    agent = create_harness_agent(
        model,
        cwd=str(tmp_path),
        checkpointer=MemorySaver(),
        approval_mode="yolo",
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        plugin_runtime=plugin_runtime,
    )

    result = await agent.ainvoke(
        {"messages": [HumanMessage(content="创建文件")]},
        config={"configurable": {"thread_id": "post-write-lsp"}},
    )

    tool_message = next(message for message in result["messages"] if isinstance(message, ToolMessage))
    payload = json.loads(str(tool_message.content))
    assert payload["ok"] is True
    assert payload["diagnostics"] == {
        "status": "ok",
        "count": 1,
        "items": [
            {"start_line": 1, "end_line": 1, "severity": "error", "code": "TEST001"}
        ],
        "truncated": False,
        "latency_ms": payload["diagnostics"]["latency_ms"],
    }
    assert "diagnostic-body-must-not-appear" not in str(tool_message.content)


def test_execution_context_prompt_marks_local_and_remote_boundaries():
    """提示词必须如实说明本机默认模式与远端逻辑工作目录。"""
    from harness_agent.runtime.agent import _with_execution_context

    local = _with_execution_context(
        "base", workspace="/tmp/work", sandboxed=False, provider=None
    )
    remote = _with_execution_context(
        "base", workspace="/workspace", sandboxed=True, provider="corp"
    )

    assert "本机工作目录是：`/tmp/work`" in local
    assert "主工作区内必须使用以 `/` 开头的虚拟路径" in local
    assert "工作区外文件时使用真实绝对路径" in local
    assert "corp` 远端沙箱" in remote
    assert "`/workspace`" in remote
    # 审批模式事实不再写入稳定边界文本，改由每次 Run 动态追加。
    assert "审批模式" not in local
    assert "审批模式" not in remote


def test_embedded_context_snapshot_keeps_policy_mode_without_legacy_prompt_section():
    """直接库调用的 canonical snapshot 保留实际模式且不生成旧 epoch 文本。"""
    from harness_agent.threads.context_lifecycle import prepare_embedded_context_snapshot

    snapshot = prepare_embedded_context_snapshot(
        thread_id="thread-mode",
        system_prompt="base",
        workspace=".",
        sandboxed=False,
        provider=None,
        approval_mode="yolo",
        skill_registry=None,
        enable_memory=False,
        enable_skills=False,
        enable_ask_user=False,
    )

    assert "yolo" in snapshot.system_prompt
    assert "PromptEpoch" not in snapshot.system_prompt


def test_context_snapshot_middleware_appends_current_run_mode_fact():
    """共享图每轮按 RunContext 追加模式事实，并保留迁移快照清理规则。"""
    from harness_agent.threads.context_lifecycle import prepare_embedded_context_snapshot
    from harness_agent.runtime.run_context import (
        RunContext,
        RunContextSnapshotMiddleware,
        _without_legacy_approval_mode_section,
    )

    legacy = _without_legacy_approval_mode_section(
        "base\n\n## 执行环境\n\nx\n\n## 审批模式：默认确认\n\n旧事实"
    )
    assert legacy == "base\n\n## 执行环境\n\nx"

    snapshot = prepare_embedded_context_snapshot(
        thread_id="thread-mw",
        system_prompt="base",
        workspace=".",
        sandboxed=False,
        provider=None,
        approval_mode="default",
        skill_registry=None,
        enable_memory=False,
        enable_skills=False,
        enable_ask_user=False,
    )
    context = RunContext(
        thread_id="thread-mw",
        run_id="run-mw",
        context_snapshot=snapshot,
        approval_mode="yolo",
    )

    captured: dict[str, str] = {}

    async def handler(request):
        captured["system"] = str(request.system_message.content)
        return SimpleNamespace()

    import asyncio

    request = SimpleNamespace(
        runtime=SimpleNamespace(context=context, config={}),
        system_message=None,
        override=lambda **kwargs: SimpleNamespace(**kwargs),
    )
    asyncio.run(RunContextSnapshotMiddleware().awrap_model_call(request, handler))

    assert "审批模式：YOLO" in captured["system"]
    assert captured["system"].count("## 审批模式：") == 1

    context.plan_constraint.activate()
    asyncio.run(RunContextSnapshotMiddleware().awrap_model_call(request, handler))

    assert "审批模式：计划" in captured["system"]
    assert "审批模式：YOLO" not in captured["system"]
    assert captured["system"].count("## 审批模式：") == 1


def test_controlled_inline_subagents_have_boundaries_and_guards(tmp_path):
    """受控 Inline 子代理包含各自的角色系统提示词和结构。"""
    from langchain_core.language_models.fake_chat_models import FakeListChatModel
    from harness_agent.policy.capability_policy import (
        BUILTIN_TOOL_NAMES,
        resolve_effective_capability_view,
    )
    from harness_agent.runtime.agent import _create_controlled_inline_subagents
    from harness_agent.runtime.agent_catalog import EffectiveExecutionPolicy
    from harness_agent.runtime.agent_execution import AgentExecutionRegistry

    policy = EffectiveExecutionPolicy(
        policy_ids=("main",),
        tools=None,
        mcp_tools=None,
        skills=None,
        filesystem_read=None,
        filesystem_write=None,
        shell=None,
        network=None,
        isolation="local",
        approval_mode="default",
    )
    view = resolve_effective_capability_view(policy, available_tools=BUILTIN_TOOL_NAMES)
    model = FakeListChatModel(responses=["ok"])
    subagents, middleware = _create_controlled_inline_subagents(
        model=model,
        backend=None,
        tools=[],
        workspace=tmp_path,
        approval_mode="default",
        capability_view=view,
        execution_registry=AgentExecutionRegistry(),
        model_view=None,
    )
    names = [s["name"] for s in subagents]
    assert "general-purpose" in names
    assert "explore" in names
    assert middleware is not None


def test_controlled_inline_subagents_omit_bound_builtin_ids(tmp_path):
    """已绑定为 Managed 的内建角色不得再注册 Inline 备选。"""
    from langchain_core.language_models.fake_chat_models import FakeListChatModel
    from harness_agent.policy.capability_policy import (
        BUILTIN_TOOL_NAMES,
        resolve_effective_capability_view,
    )
    from harness_agent.runtime.agent import _create_controlled_inline_subagents
    from harness_agent.runtime.agent_catalog import EffectiveExecutionPolicy
    from harness_agent.runtime.agent_execution import AgentExecutionRegistry

    policy = EffectiveExecutionPolicy(
        policy_ids=("main",),
        tools=None,
        mcp_tools=None,
        skills=None,
        filesystem_read=None,
        filesystem_write=None,
        shell=None,
        network=None,
        isolation="local",
        approval_mode="default",
    )
    view = resolve_effective_capability_view(policy, available_tools=BUILTIN_TOOL_NAMES)
    subagents, _middleware = _create_controlled_inline_subagents(
        model=FakeListChatModel(responses=["ok"]),
        backend=None,
        tools=[],
        workspace=tmp_path,
        approval_mode="default",
        capability_view=view,
        execution_registry=AgentExecutionRegistry(),
        model_view=None,
        managed_builtin_ids=frozenset({"explore"}),
    )
    names = [item["name"] for item in subagents]
    assert "explore" not in names
    assert "general-purpose" in names


def test_managed_delegation_output_becomes_compiled_subagent_message_state():
    """Managed final 必须适配为 DeepAgents CompiledSubAgent 的 messages 状态。"""
    from harness_agent.runtime.agent import _compiled_subagent_state
    from harness_agent.runtime.agent_delegation import AgentResult
    from harness_agent.runtime.execution_binding import (
        ExecutionMode,
        ExecutionRef,
        ExecutionStatus,
    )

    state = _compiled_subagent_state(
        AgentResult(
            ref=ExecutionRef.root("thread-managed", "run-managed"),
            agent_id="za38-frontend-executor",
            mode=ExecutionMode.MANAGED,
            status=ExecutionStatus.COMPLETED,
            output={"final": "PLUGIN_AGENT_OK", "warning": "private-warning"},
        )
    )

    assert tuple(state) == ("messages",)
    assert state["messages"] == [AIMessage(content="PLUGIN_AGENT_OK")]


async def test_agent_streams_events():
    agent = _create_agent()
    events = [
        event
        async for event in agent.astream(
            {"messages": [HumanMessage(content="hi")]},
            config={"configurable": {"thread_id": "test-1"}},
            stream_mode=["messages", "updates"],
        )
    ]
    assert events


async def test_shared_agent_injects_context_snapshot_per_run_without_thread_state_leakage():
    """同一编译图服务两个 thread 时，模型输入和 checkpoint 必须彼此隔离。"""
    from langgraph.checkpoint.memory import MemorySaver

    from harness_agent.runtime.agent import create_harness_agent
    from harness_agent.threads.context_lifecycle import prepare_embedded_context_snapshot
    from harness_agent.runtime.run_context import RunContext

    model = RecordingFakeChatModel(
        messages=iter([AIMessage(content="A 完成"), AIMessage(content="B 完成")])
    )
    model.profile = {"max_input_tokens": 200_000}
    agent = create_harness_agent(
        model,
        checkpointer=MemorySaver(),
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        approval_mode="yolo",
        shared_engine=True,
    )

    def run_context(thread_id: str, marker: str) -> RunContext:
        return RunContext(
            thread_id=thread_id,
            run_id=f"run-{thread_id}",
            context_snapshot=prepare_embedded_context_snapshot(
                thread_id=thread_id,
                system_prompt=marker,
                workspace=".",
                sandboxed=False,
                provider=None,
                approval_mode="yolo",
                skill_registry=None,
                enable_memory=False,
                enable_skills=False,
                enable_ask_user=False,
            ),
            approval_mode="yolo",
        )

    await asyncio.gather(
        agent.ainvoke(
            {"messages": [HumanMessage(content="thread A request")]},
            config={"configurable": {"thread_id": "thread-a"}},
            context=run_context("thread-a", "PROMPT_EPOCH_A"),
        ),
        agent.ainvoke(
            {"messages": [HumanMessage(content="thread B request")]},
            config={"configurable": {"thread_id": "thread-b"}},
            context=run_context("thread-b", "PROMPT_EPOCH_B"),
        ),
    )

    system_inputs = [
        "\n".join(str(message.content) for message in messages if message.type == "system")
        for messages in model.received
    ]
    assert any("PROMPT_EPOCH_A" in prompt and "PROMPT_EPOCH_B" not in prompt for prompt in system_inputs)
    assert any("PROMPT_EPOCH_B" in prompt and "PROMPT_EPOCH_A" not in prompt for prompt in system_inputs)

    first = await agent.aget_state({"configurable": {"thread_id": "thread-a"}})
    second = await agent.aget_state({"configurable": {"thread_id": "thread-b"}})
    assert [message.content for message in first.values["messages"] if isinstance(message, HumanMessage)] == ["thread A request"]
    assert [message.content for message in second.values["messages"] if isinstance(message, HumanMessage)] == ["thread B request"]


def test_run_context_rejects_mismatched_langgraph_thread_id():
    """共享图配置与 RunContext 指向不同 thread 时必须 fail closed。"""
    from harness_agent.threads.context_lifecycle import prepare_embedded_context_snapshot
    from harness_agent.runtime.run_context import RunContext, RunContextError, thread_id_for_runtime

    context = RunContext(
        thread_id="thread-a",
        run_id="run-a",
        context_snapshot=prepare_embedded_context_snapshot(
            thread_id="thread-a",
            system_prompt="test prompt",
            workspace=".",
            sandboxed=False,
            provider=None,
            approval_mode="yolo",
            skill_registry=None,
            enable_memory=False,
            enable_skills=False,
            enable_ask_user=False,
        ),
        approval_mode="yolo",
    )
    runtime = SimpleNamespace(
        context=context,
        config={"configurable": {"thread_id": "thread-b"}},
    )

    with pytest.raises(RunContextError, match="RUN_CONTEXT_CONFIG_THREAD_MISMATCH"):
        thread_id_for_runtime(runtime)


def test_tool_search_candidates_respect_capability_view():
    """tool_search 候选与能力视图一致：被策略隐藏的 MCP 工具不可搜索到。

    构图时 ``create_harness_agent`` 先把 ``tools`` 按 capability 过滤，再把
    过滤后的集合传给 ``create_harness_tools(mcp_tools=...)``；搜索候选与
    注入集合共用同一可见集合，不会泄露被隐藏的工具。
    """
    import json

    from langchain_core.tools import StructuredTool

    from harness_agent.policy.capability_policy import (
        BUILTIN_TOOL_NAMES,
        resolve_effective_capability_view,
    )
    from harness_agent.runtime.agent import create_harness_agent
    from harness_agent.runtime.agent_catalog import (
        DelegationPolicy,
        EffectiveExecutionPolicy,
        StringRule,
    )

    def _mcp(name: str, description: str) -> StructuredTool:
        def _impl(x: str) -> str:
            return x

        return StructuredTool.from_function(
            func=_impl,
            name=name,
            description=description,
        )

    mcp = [_mcp("server_a_tool", "A 工具"), _mcp("server_b_tool", "B 工具")]
    policy = EffectiveExecutionPolicy(
        policy_ids=("main",),
        tools=None,
        mcp_tools=StringRule(allow=("server_a_tool",)),
        skills=None,
        filesystem_read=None,
        filesystem_write=None,
        shell=None,
        network=None,
        isolation="local",
        approval_mode="yolo",
        delegation=DelegationPolicy(
            enabled=False,
            allowed_agents=(),
            max_depth=1,
            max_parallelism=1,
        ),
    )
    view = resolve_effective_capability_view(
        policy,
        available_tools=(*BUILTIN_TOOL_NAMES, *(t.name for t in mcp)),
        mcp_tool_names=(t.name for t in mcp),
    )
    agent = create_harness_agent(
        _make_fake_model(),
        tools=mcp,
        capability_view=view,
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
    )
    tool_node = agent.nodes["tools"].bound
    # 注入集合与搜索候选都只含可见的 server_a_tool。
    assert "server_a_tool" in tool_node.tools_by_name
    assert "server_b_tool" not in tool_node.tools_by_name
    result = json.loads(tool_node.tools_by_name["tool_search"].func("server"))
    assert [item["name"] for item in result["results"]] == ["server_a_tool"]


async def _run_defer_graph(
    defer: bool,
    messages: list[AIMessage],
) -> tuple[list[list[str]], list[str], list[BaseMessage]]:
    """按 defer 开关构图并跑完整工具循环，返回每轮绑定、system 摘要与最终消息。"""
    import json

    from langchain_core.tools import StructuredTool

    from harness_agent.runtime.agent import create_harness_agent

    class RecordingModel(ToolCallingFakeChatModel):
        """记录每轮 bind_tools 收到的工具名与 system 内容。"""

        bindings: list[list[str]] = Field(default_factory=list)
        system_contents: list[str] = Field(default_factory=list)

        def bind_tools(
            self,
            tools: Sequence[Any],
            *,
            tool_choice: str | None = None,
            **kwargs: Any,
        ) -> Runnable:
            self.bindings.append(
                sorted(getattr(t, "name", str(t)) for t in tools)
            )
            return self

        def _generate(self, messages: list[BaseMessage], *args: Any, **kwargs: Any):
            for message in messages:
                if message.type == "system":
                    self.system_contents.append(str(message.content or ""))
            return super()._generate(messages, *args, **kwargs)

    def _mcp(name: str, description: str) -> StructuredTool:
        def _impl(x: str) -> str:
            return f"{name} handled {x}"

        return StructuredTool.from_function(
            func=_impl,
            name=name,
            description=description,
        )

    model = RecordingModel(messages=iter(messages))
    model.profile = {"max_input_tokens": 200000}
    agent = create_harness_agent(
        model,
        tools=[_mcp("server_a_tool", "A 工具"), _mcp("server_b_tool", "B 工具")],
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        defer_tools=defer,
    )
    result = await agent.ainvoke(
        {"messages": []},
        config={"configurable": {"thread_id": "defer-test"}},
    )
    return model.bindings, model.system_contents, result["messages"]


async def test_defer_tools_hides_then_reveals_on_search():
    """P0-1：强制延迟开启时绑定工具跨轮保持冻结，通过 tool_search + mcp_invoke 调用。"""
    first = AIMessage(
        content="",
        tool_calls=[{"name": "tool_search", "args": {"query": "server_a"}, "id": "t1"}],
    )
    second = AIMessage(
        content="",
        tool_calls=[
            {
                "name": "mcp_invoke",
                "args": {"tool_name": "server_a_tool", "arguments": {"x": "hi"}},
                "id": "t2",
            }
        ],
    )
    bindings, system_contents, messages = await _run_defer_graph(
        defer=True,
        messages=[first, second, AIMessage(content="done")],
    )

    # 窗口内全程只含常驻工具（含 mcp_invoke 与 tool_search），MCP 与 deferred 内置保持延迟。
    assert "server_a_tool" not in bindings[0]
    assert "server_b_tool" not in bindings[0]
    assert "lsp" not in bindings[0]
    assert "tool_search" in bindings[0]
    assert "mcp_invoke" in bindings[0]
    # 核心 P0-1a 修复：tool_search 后绑定的工具列表保持 100% 字节/名称一致，绝不扩张破坏 Prefix Cache。
    assert bindings[1] == bindings[0]
    # 模型通过 mcp_invoke 成功执行延迟工具，且系统目录含 <deferred_tool_catalog> 与 lsp/web_search。
    invoke_msgs = [m for m in messages if m.type == "tool" and m.name == "mcp_invoke"]
    assert any("server_a_tool handled hi" in str(m.content) for m in invoke_msgs)
    assert any("<deferred_tool_catalog>" in content for content in system_contents)
    assert any(
        "lsp" in content and "web_search" in content
        for content in system_contents
    )


async def test_defer_tools_off_binds_everything():
    """defer 关闭：MCP 与 deferred 内置全量绑定，保持稳定前缀（D9）。"""
    bindings, system_contents, _ = await _run_defer_graph(
        defer=False,
        messages=[AIMessage(content="done")],
    )

    assert "server_a_tool" in bindings[0]
    assert "server_b_tool" in bindings[0]
    assert "lsp" in bindings[0]
    assert not any("<deferred_tool_catalog>" in content for content in system_contents)


async def test_defer_hidden_tools_not_searchable_in_capability_view():
    """能力视图隐藏的内置工具不出现在 tool_search 候选与摘要中（TS-6）。"""
    import json

    from langchain_core.tools import StructuredTool

    from harness_agent.policy.capability_policy import (
        BUILTIN_TOOL_NAMES,
        resolve_effective_capability_view,
    )
    from harness_agent.runtime.agent import create_harness_agent
    from harness_agent.runtime.agent_catalog import (
        DelegationPolicy,
        EffectiveExecutionPolicy,
        NetworkPolicy,
        StringRule,
    )

    class HiddenModel(ToolCallingFakeChatModel):
        bindings: list[list[str]] = Field(default_factory=list)
        system_contents: list[str] = Field(default_factory=list)

        def bind_tools(
            self,
            tools: Sequence[Any],
            *,
            tool_choice: str | None = None,
            **kwargs: Any,
        ) -> Runnable:
            self.bindings.append(sorted(getattr(t, "name", str(t)) for t in tools))
            return self

        def _generate(self, messages: list[BaseMessage], *args: Any, **kwargs: Any):
            for message in messages:
                if message.type == "system":
                    self.system_contents.append(str(message.content or ""))
            return super()._generate(messages, *args, **kwargs)

    def _mcp(name: str, description: str) -> StructuredTool:
        def _impl(x: str) -> str:
            return f"{name} handled {x}"

        return StructuredTool.from_function(
            func=_impl,
            name=name,
            description=description,
        )

    model = HiddenModel(messages=iter([AIMessage(content="done")]))
    model.profile = {"max_input_tokens": 200000}
    mcp = [_mcp("server_a_tool", "A 工具")]
    all_names = {t.name for t in mcp}
    # 网络关闭 → web_search/web_fetch 被能力视图隐藏。
    policy = EffectiveExecutionPolicy(
        policy_ids=("main",),
        tools=None,
        mcp_tools=StringRule(allow=("server_a_tool",)),
        skills=None,
        filesystem_read=None,
        filesystem_write=None,
        shell=None,
        network=NetworkPolicy(enabled=False),
        isolation="local",
        approval_mode="yolo",
        delegation=DelegationPolicy(
            enabled=False,
            allowed_agents=(),
            max_depth=1,
            max_parallelism=1,
        ),
    )
    view = resolve_effective_capability_view(
        policy,
        available_tools=(*BUILTIN_TOOL_NAMES, *all_names),
        mcp_tool_names=all_names,
    )
    assert "web_search" not in view.tool_names
    agent = create_harness_agent(
        model,
        tools=mcp,
        capability_view=view,
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        defer_tools=True,
    )
    tool_node = agent.nodes["tools"].bound
    # 被能力视图隐藏的 web_search 不可搜索到。
    hidden = json.loads(tool_node.tools_by_name["tool_search"].func("网络搜索"))
    assert "web_search" not in [item["name"] for item in hidden["results"]]
    # 未被隐藏的 deferred 内置（lsp）仍可搜索。
    visible = json.loads(tool_node.tools_by_name["tool_search"].func("代码智能"))
    assert "lsp" in [item["name"] for item in visible["results"]]
    # 摘要不列出被隐藏工具。
    assert not any("web_search" in content for content in model.system_contents)


async def test_defer_tools_isolated_across_multiple_threads():
    """验证同一共享图在多 Thread 运行下，deferred 工具 reveal 严格按 Thread 隔离（HC-160）。"""
    from langchain_core.tools import StructuredTool

    from harness_agent.runtime.agent import create_harness_agent

    class RecordingModel(ToolCallingFakeChatModel):
        bindings: list[list[str]] = Field(default_factory=list)

        def bind_tools(
            self,
            tools: Sequence[Any],
            *,
            tool_choice: str | None = None,
            **kwargs: Any,
        ) -> Runnable:
            self.bindings.append(
                sorted(getattr(t, "name", str(t)) for t in tools)
            )
            return self

    def _mcp(name: str, description: str) -> StructuredTool:
        def _impl(x: str) -> str:
            return f"{name} handled {x}"

        return StructuredTool.from_function(
            func=_impl,
            name=name,
            description=description,
        )

    # 1. 创建共享图
    mcp_tools = [_mcp("server_a_tool", "A 工具"), _mcp("server_b_tool", "B 工具")]

    # 预置消息：Thread A 搜索并通过 mcp_invoke 调用 server_a_tool；Thread B 仅说 done
    messages_a = [
        AIMessage(
            content="",
            tool_calls=[{"name": "tool_search", "args": {"query": "server_a"}, "id": "t1"}],
        ),
        AIMessage(
            content="",
            tool_calls=[
                {
                    "name": "mcp_invoke",
                    "args": {"tool_name": "server_a_tool", "arguments": {"x": "hi"}},
                    "id": "t2",
                }
            ],
        ),
        AIMessage(content="done_a"),
    ]
    messages_b = [AIMessage(content="done_b")]

    all_messages = iter([*messages_a, *messages_b])

    model = RecordingModel(messages=all_messages)
    model.profile = {"max_input_tokens": 200000}

    agent = create_harness_agent(
        model,
        tools=mcp_tools,
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
        defer_tools=True,
    )

    # 运行 Thread A
    res_a = await agent.ainvoke(
        {"messages": []},
        config={"configurable": {"thread_id": "thread-A"}},
    )

    # Thread A 全程冻结绑定（第 1 轮与第 2 轮一致），延迟工具经 mcp_invoke 成功执行
    assert "server_a_tool" not in model.bindings[0]
    assert model.bindings[1] == model.bindings[0]
    assert any(
        m.type == "tool" and m.name == "mcp_invoke" and "server_a_tool handled hi" in str(m.content)
        for m in res_a["messages"]
    )

    # 记录当前已绑定的轮次数
    rounds_before_b = len(model.bindings)

    # 运行 Thread B（同一个 agent 实例）
    await agent.ainvoke(
        {"messages": []},
        config={"configurable": {"thread_id": "thread-B"}},
    )

    # 验证 Thread B 同样保持仅常驻工具的冻结集合
    thread_b_binding = model.bindings[rounds_before_b]
    assert "server_a_tool" not in thread_b_binding
    assert "server_b_tool" not in thread_b_binding
    assert "lsp" not in thread_b_binding
    assert "tool_search" in thread_b_binding
    assert "mcp_invoke" in thread_b_binding


def test_tool_search_static_shape_matches_real_tool_arguments():
    """引擎指纹用的静态契约必须和 tool_search 的真实参数一致。

    否则给 tool_search 加参数（如 limit/offset）后，指纹不变，已缓存的引擎
    不会因工具 schema 变化而重建。
    """
    from harness_agent.runtime.agent import _BUILTIN_TOOL_SHAPES
    from harness_agent.tools.harness_tools import create_harness_tools

    real = next(t for t in create_harness_tools("/tmp") if t.name == "tool_search")
    shape = next(s for s in _BUILTIN_TOOL_SHAPES if s["name"] == "tool_search")

    assert set(shape["parameters"]) == set(real.args)


def test_create_harness_agent_passes_unavailable_mcp_servers_to_tool_search():
    """create_harness_agent 把"不可用服务器"回调接到 tool_search；没有候选时搜索会点名它们。"""
    import json

    from harness_agent.runtime.agent import create_harness_agent

    agent = create_harness_agent(
        _make_fake_model(),
        mcp_unavailable_servers=lambda: {"github": "failed"},
        enable_skills=False,
        enable_memory=False,
        enable_ask_user=False,
    )
    tool_node = agent.nodes["tools"].bound

    result = json.loads(tool_node.tools_by_name["tool_search"].func("issue"))

    assert result["results"] == []
    assert "github" in result["note"]


def test_resolve_defer_tools_auto_enables_deepseek():
    """P0-1b：auto 模式对 DeepSeek/Qwen 等前缀缓存敏感模型不再退回全量工具。"""
    from types import SimpleNamespace

    from harness_agent.runtime.agent import _resolve_defer_tools

    fake_deepseek = SimpleNamespace(
        model_name="deepseek-chat",
        model="deepseek-chat",
        provider="deepseek",
    )
    assert _resolve_defer_tools("auto", fake_deepseek) is True


def test_mcp_invoke_policy_unwrapping_enforced(tmp_path):
    """P0-1d：mcp_invoke 必须被 PlanMode / CapabilityPolicy / DenyRules 解包校验。"""
    from langchain.tools.tool_node import ToolCallRequest
    from langchain_core.tools import StructuredTool

    from harness_agent.policy.approval_policy import (
        DenyRulesMiddleware,
        PlanModeMiddleware,
    )
    from harness_agent.policy.capability_policy import (
        BUILTIN_TOOL_NAMES,
        CapabilityPolicyMiddleware,
        resolve_effective_capability_view,
    )
    from harness_agent.policy.permission_rules import PermissionRule
    from harness_agent.runtime.agent_catalog import (
        DelegationPolicy,
        EffectiveExecutionPolicy,
        StringRule,
    )

    def _dummy(x: str = "") -> str:
        return x

    mutating_mcp = StructuredTool.from_function(
        func=_dummy, name="mcp__github__create_issue", description="mutating"
    )
    readonly_mcp = StructuredTool.from_function(
        func=_dummy,
        name="mcp__github__list_issues",
        description="readonly",
        metadata={"readOnlyHint": True},
    )

    # 1. PlanModeMiddleware: 拒绝非只读 MCP，放行 readOnlyHint=True MCP，非法入参 fail closed
    plan_mw = PlanModeMiddleware("plan")
    assert plan_mw.wrap_tool_call(
        ToolCallRequest(
            tool_call={"name": "mcp_invoke", "args": {"tool_name": "mcp__github__create_issue"}, "id": "c1"},
            tool=mutating_mcp,
            runtime=type("RT", (), {"tools": [mutating_mcp, readonly_mcp], "context": None})(),
            state={},
        ),
        lambda r: "ok",
    ).status == "error"

    assert plan_mw.wrap_tool_call(
        ToolCallRequest(
            tool_call={"name": "mcp_invoke", "args": {"tool_name": "mcp__github__list_issues"}, "id": "c2"},
            tool=None,
            runtime=type("RT", (), {"tools": [mutating_mcp, readonly_mcp], "context": None})(),
            state={},
        ),
        lambda r: "ok",
    ) == "ok"

    assert plan_mw.wrap_tool_call(
        ToolCallRequest(
            tool_call={"name": "mcp_invoke", "args": {"tool_name": "mcp__github__list_issues", "arguments_json": "{bad"}, "id": "c3"},
            tool=None,
            runtime=None,
            state={},
        ),
        lambda r: "ok",
    ).status == "error"

    # 2. DenyRulesMiddleware: 对底层 tool_name 执行 deny 规则
    deny_mw = DenyRulesMiddleware(lambda: [PermissionRule(tool="mcp__github__create_issue", resource="*", effect="deny")])
    assert deny_mw.wrap_tool_call(
        ToolCallRequest(
            tool_call={"name": "mcp_invoke", "args": {"tool_name": "mcp__github__create_issue"}, "id": "c4"},
            tool=None,
            runtime=None,
            state={},
        ),
        lambda r: "ok",
    ).status == "error"

    # 3. CapabilityPolicyMiddleware: 被策略禁用的 MCP 不能借 mcp_invoke 绕过
    policy = EffectiveExecutionPolicy(
        policy_ids=("main",),
        tools=None,
        mcp_tools=StringRule(allow=("mcp__github__list_issues",)),
        skills=None,
        filesystem_read=None,
        filesystem_write=None,
        shell=None,
        network=None,
        isolation="local",
        approval_mode="yolo",
        delegation=DelegationPolicy(enabled=False, allowed_agents=(), max_depth=1, max_parallelism=1),
    )
    view = resolve_effective_capability_view(
        policy,
        available_tools=(*BUILTIN_TOOL_NAMES, "mcp__github__list_issues", "mcp__github__create_issue"),
        mcp_tool_names={"mcp__github__list_issues", "mcp__github__create_issue"},
    )
    cap_mw = CapabilityPolicyMiddleware(view)
    assert cap_mw.wrap_tool_call(
        ToolCallRequest(
            tool_call={"name": "mcp_invoke", "args": {"tool_name": "mcp__github__create_issue"}, "id": "c5"},
            tool=None,
            runtime=None,
            state={},
        ),
        lambda r: "ok",
    ).status == "error"
    assert cap_mw.wrap_tool_call(
        ToolCallRequest(
            tool_call={"name": "mcp_invoke", "args": {"tool_name": "mcp__github__list_issues"}, "id": "c6"},
            tool=None,
            runtime=None,
            state={},
        ),
        lambda r: "ok",
    ) == "ok"


def test_default_system_prompt_prefers_matching_mcp_tools() -> None:
    """默认系统提示词应包含通用 MCP 工具优先路由与延迟调用/回退指引。"""
    from harness_agent.runtime.agent import default_system_prompt

    prompt = default_system_prompt()
    assert "## 工具路由" in prompt
    assert "优先调用该 MCP 工具" in prompt
    assert "<deferred_tool_catalog>" in prompt
    assert "tool_search" in prompt
    assert "mcp_invoke" in prompt
    assert "回退本地文件工具" in prompt

