"""ACP 扩展 `_harnessCode/inspect` 与 `_harnessCode/fork` 集成测试。"""

from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Any

from harness_agent.host.acp.ext import (
    CAP_APPROVAL,
    CAP_FORK,
    CAP_INSPECT,
    CAP_RUN_SUMMARY,
)
from harness_agent.threads.thread_persistence import AcceptRun, TranscriptAppend
from tests.support.acp_harness import (
    InProcessAcp,
    ScriptedAgent,
    make_host,
    make_persistent_host,
    text,
)
from tests.support.thread_fixtures import test_binding as make_test_binding


async def _init_client(client: Any, capabilities: list[str]) -> dict[str, Any]:
    return await client.request(
        1,
        "initialize",
        {
            "protocolVersion": 1,
            "clientCapabilities": {
                "_meta": {
                    "harnessCode": {
                        "version": 1,
                        "capabilities": capabilities,
                    }
                }
            },
        },
    )


async def test_inspect_extension_returns_five_sections_and_redacts_secrets(
    tmp_path: Path,
) -> None:
    """协商 inspect 后可查询五类只读面板快照，且所有敏感键与内嵌凭据均被清洗。"""
    host = make_host(tmp_path, agent=ScriptedAgent([text("你好")]))
    host._startup_error = "Gateway rejected Authorization: Bearer sk-supersecret1234567890"

    class _FakeMcpManager:
        def get_server_statuses(self) -> list[dict[str, Any]]:
            return [
                {
                    "name": "docs-mcp",
                    "transport": "http",
                    "status": "connected",
                    "tool_names": ["search_docs", "get_doc"],
                    "source": "project",
                    "headers": {"Authorization": "Bearer secret-header-token-99999999"},
                    "env": {"API_KEY": "sk- hidden-env-1234567890"},
                    "api_key": "sk-topsecretkey1234567890",
                    "error": "cookie=session_secret_abc; api_key=sk- leaked123456789012",
                }
            ]

    async def _noop_connect() -> None:
        return None

    async with InProcessAcp(host) as acp:
        init_res = await _init_client(
            acp.client,
            [CAP_APPROVAL, CAP_RUN_SUMMARY, CAP_INSPECT, CAP_FORK],
        )
        host._ensure_mcp_connected = _noop_connect  # type: ignore[method-assign]
        host._refresh_control_plane_catalog = _noop_connect  # type: ignore[method-assign]
        host._mcp_manager = _FakeMcpManager()  # type: ignore[assignment]
        host._mcp_diagnostics = ("Failed on https://alice:hunter2@mcp.example.test/sse",)
        host._startup_error = "Gateway rejected Authorization: Bearer sk-supersecret1234567890"
        negotiated = init_res["result"]["agentCapabilities"]["_meta"]["harnessCode"][
            "capabilities"
        ]
        assert negotiated == [CAP_APPROVAL, CAP_RUN_SUMMARY, CAP_INSPECT, CAP_FORK]

        new_res = await acp.client.request(
            2,
            "session/new",
            {"cwd": str(host.workspace), "mcpServers": []},
        )
        session_id = new_res["result"]["sessionId"]

        prompt_res = await acp.client.request(
            3,
            "session/prompt",
            {"sessionId": session_id, "prompt": [{"type": "text", "text": "测一下"}]},
        )
        run_meta = prompt_res["result"]["_meta"]["harnessCode"]["run"]
        assert isinstance(run_meta.get("run_id"), str) and run_meta["run_id"]

        inspect_res = await acp.client.request(
            4,
            "_harnessCode/inspect",
            {"sessionId": session_id},
        )

    assert "result" in inspect_res, inspect_res
    snapshot = inspect_res["result"]
    assert set(snapshot.keys()) >= {"models", "mcp", "skills", "agents", "status", "session"}
    assert snapshot["session"]["session_id"] == session_id
    assert snapshot["mcp"]["total_tools"] == 2
    assert snapshot["mcp"]["servers"][0]["name"] == "docs-mcp"
    assert isinstance(snapshot["agents"]["agents"], list)
    assert len(snapshot["agents"]["agents"]) >= 1

    serialized = json.dumps(snapshot, ensure_ascii=False)
    for forbidden in (
        "sk-supersecret1234567890",
        "secret-header-token-99999999",
        "sk-topsecretkey1234567890",
        "session_secret_abc",
        "alice:hunter2",
    ):
        assert forbidden not in serialized


async def test_inspect_and_fork_unnegotiated_return_method_not_found(tmp_path: Path) -> None:
    """未协商 inspect / fork 的客户端调用对应扩展方法时返回 -32601 Method not found。"""
    host = make_host(tmp_path, agent=ScriptedAgent([text("ok")]))
    async with InProcessAcp(host) as acp:
        await _init_client(acp.client, [CAP_APPROVAL])
        inspect_err = await acp.client.request(2, "_harnessCode/inspect", {})
        fork_err = await acp.client.request(
            3,
            "_harnessCode/fork",
            {
                "sourceSessionId": str(uuid.uuid4()),
                "sourceRunId": "run-1",
                "targetSessionId": str(uuid.uuid4()),
            },
        )
    assert inspect_err["error"]["code"] == -32601
    assert fork_err["error"]["code"] == -32601


async def test_fork_extension_creates_independent_loadable_session(tmp_path: Path) -> None:
    """通过 `_harnessCode/fork` 创建的新会话可通过 `session/load` 独立回放且不串入源会话后续轮次。"""
    host = make_persistent_host(tmp_path)
    store = await host._ensure_thread_persistence()
    source_id = str(uuid.uuid4())
    target_id = str(uuid.uuid4())

    await store.accept_run(
        AcceptRun(message="首轮提问", binding=make_test_binding(source_id, "run-a"))
    )
    await store.append_transcript(
        TranscriptAppend(
            thread_id=source_id,
            record_id="run:run-a:assistant:1",
            kind="assistant",
            content="首轮回答",
            run_id="run-a",
            execution_id="root-run-a",
        )
    )
    await store.save_run_summary(
        source_id,
        "run-a",
        "completed",
        {"input_tokens": 100, "output_tokens": 25},
        duration_ms=420,
    )

    await store.accept_run(
        AcceptRun(message="次轮提问", binding=make_test_binding(source_id, "run-b"))
    )
    await store.append_transcript(
        TranscriptAppend(
            thread_id=source_id,
            record_id="run:run-b:assistant:1",
            kind="assistant",
            content="次轮回答",
            run_id="run-b",
            execution_id="root-run-b",
        )
    )
    await store.save_run_summary(
        source_id,
        "run-b",
        "completed",
        {"input_tokens": 200, "output_tokens": 50},
        duration_ms=610,
    )

    async with InProcessAcp(host) as acp:
        init_res = await _init_client(acp.client, [CAP_FORK, CAP_RUN_SUMMARY])
        assert "result" in init_res, init_res

        fork_res = await acp.client.request(
            2,
            "_harnessCode/fork",
            {
                "sourceSessionId": source_id,
                "sourceRunId": "run-a",
                "targetSessionId": target_id,
            },
        )
        assert "result" in fork_res, fork_res
        assert fork_res["result"]["sessionId"] == target_id
        assert fork_res["result"]["created"] is True
        assert fork_res["result"]["sourceRunId"] == "run-a"

        # 重复重试返回幂等成功（created=False）
        retry_res = await acp.client.request(
            3,
            "_harnessCode/fork",
            {
                "sourceSessionId": source_id,
                "sourceRunId": "run-a",
                "targetSessionId": target_id,
            },
        )
        assert retry_res["result"]["created"] is False

        # 用不同轮次占用同一 targetSessionId 返回冲突错误
        conflict_res = await acp.client.request(
            4,
            "_harnessCode/fork",
            {
                "sourceSessionId": source_id,
                "sourceRunId": "run-b",
                "targetSessionId": target_id,
            },
        )
        assert conflict_res["error"]["code"] == -32603
        assert conflict_res["error"]["data"]["code"] == "THREAD_FORK_TARGET_CONFLICT"

        # 加载分叉会话：只能收到首轮历史，绝不能收到次轮回答
        load_res = await acp.client.request(
            5,
            "session/load",
            {"sessionId": target_id, "cwd": str(host.workspace), "mcpServers": []},
        )
        assert "result" in load_res, load_res

    replayed_texts = [
        frame["params"]["update"]["content"]["text"]
        for frame in acp.client.frames
        if frame.get("method") == "session/update"
        and frame.get("params", {}).get("sessionId") == target_id
        and isinstance(frame.get("params", {}).get("update", {}).get("content"), dict)
    ]
    assert replayed_texts == ["首轮提问", "首轮回答"]
