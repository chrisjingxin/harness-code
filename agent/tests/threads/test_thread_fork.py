"""ThreadPersistence 历史轮次分叉（fork_thread）单测。"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from harness_agent.threads.context_projection import (
    CompressionCheckpointDraft,
    ContextProjector,
)
from harness_agent.threads.prompting import HISTORY_REWRITE_VERSION
from harness_agent.threads.thread_persistence import (
    AcceptRun,
    CommitContextRewrite,
    ThreadPersistence,
    ThreadPersistenceError,
    TranscriptAppend,
)
from langchain_core.messages import AIMessage, HumanMessage
from tests.support.thread_fixtures import test_binding as make_test_binding


async def _seed_two_turn_thread(store: ThreadPersistence, thread_id: str) -> tuple[str, str]:
    """写入两轮完整顶层对话（第一轮含超过内联上限的大型工具结果与终态用量）。"""
    run1 = "run-turn-1"
    await store.accept_run(
        AcceptRun(
            message="第一轮问题：请分析架构",
            binding=make_test_binding(thread_id, run1),
        )
    )
    large_tool_output = "A" * 40_000
    await store.append_transcript_batch(
        (
            TranscriptAppend(
                thread_id=thread_id,
                record_id=f"run:{run1}:assistant:1",
                kind="assistant",
                content="",
                run_id=run1,
                execution_id=f"root-{run1}",
                tool_calls=({"id": "call-1", "name": "read_file", "args": {"path": "README.md"}},),
            ),
            TranscriptAppend(
                thread_id=thread_id,
                record_id=f"run:{run1}:tool:1",
                kind="tool",
                content=large_tool_output,
                run_id=run1,
                execution_id=f"root-{run1}",
                tool_call_id="call-1",
                tool_name="read_file",
                tool_status="success",
            ),
            TranscriptAppend(
                thread_id=thread_id,
                record_id=f"run:{run1}:assistant:2",
                kind="assistant",
                content="第一轮最终回答",
                run_id=run1,
                execution_id=f"root-{run1}",
            ),
        )
    )
    await store.save_run_summary(
        thread_id,
        run1,
        "completed",
        {
            "input_tokens": 1200,
            "output_tokens": 340,
            "cached_tokens": 400,
            "input_complete": True,
            "output_complete": True,
        },
        duration_ms=1500,
    )

    run2 = "run-turn-2"
    await store.accept_run(
        AcceptRun(
            message="第二轮问题：继续深入",
            binding=make_test_binding(thread_id, run2),
        )
    )
    await store.append_transcript(
        TranscriptAppend(
            thread_id=thread_id,
            record_id=f"run:{run2}:assistant:1",
            kind="assistant",
            content="第二轮最终回答",
            run_id=run2,
            execution_id=f"root-{run2}",
        )
    )
    await store.save_run_summary(
        thread_id,
        run2,
        "completed",
        {
            "input_tokens": 2100,
            "output_tokens": 500,
            "cached_tokens": 800,
            "input_complete": True,
            "output_complete": True,
        },
        duration_ms=2200,
    )
    return run1, run2


@pytest.mark.asyncio
async def test_fork_thread_copies_prefix_and_survives_source_deletion(tmp_path: Path) -> None:
    """分叉仅复制截止点以内规范记录、重写独立 Artifact，且不泄漏后续轮次或压缩检查点。"""
    project = tmp_path / "project"
    project.mkdir()
    store = await ThreadPersistence.open(project=project, home=tmp_path / "home")
    try:
        run1, _run2 = await _seed_two_turn_thread(store, "source-thread")
        await store.set_user_title("source-thread", "架构讨论")

        # 在源会话第二轮之后写入一条压缩检查点，验证分叉后不会把第二轮压缩摘要带进新会话。
        await store.commit_context(
            CommitContextRewrite(
                thread_id="source-thread",
                checkpoint=CompressionCheckpointDraft(
                    checkpoint_id="ckpt-after-turn-2",
                    mode="full",
                    rewrite_version=HISTORY_REWRITE_VERSION,
                    projected_messages=(
                        HumanMessage(content="压缩摘要：含第二轮内容"),
                        AIMessage(content="第二轮最终回答"),
                    ),
                    trigger="manual",
                ),
            )
        )

        fork_res = await store.fork_thread("source-thread", run1, "forked-thread")
        assert fork_res["created"] is True
        assert fork_res["source_run_id"] == run1
        assert fork_res["source_record_id"] == f"run:{run1}:assistant:2"
        assert fork_res["thread"].title == "架构讨论（分叉）"

        # 相同 (source, cutoff, target) 支持按 run_id 或 record_id 幂等重试。
        retry_by_run = await store.fork_thread("source-thread", run1, "forked-thread")
        retry_by_record = await store.fork_thread(
            "source-thread", f"run:{run1}:assistant:2", "forked-thread"
        )
        assert retry_by_run["created"] is False
        assert retry_by_record["created"] is False

        # 原会话仍完整保留两轮记录。
        source_opened = await store.open_thread("source-thread")
        assert [m.content for m in source_opened.messages if m.kind == "assistant" and m.content] == [
            "第一轮最终回答",
            "第二轮最终回答",
        ]

        # 分叉会话只包含第一轮，且继承了第一轮终态用量，不包含压缩检查点。
        forked_opened = await store.open_thread("forked-thread")
        assert [m.content for m in forked_opened.messages if m.kind == "user"] == [
            "第一轮问题：请分析架构"
        ]
        assert [m.content for m in forked_opened.messages if m.kind == "assistant" and m.content] == [
            "第一轮最终回答"
        ]
        summaries = await store.load_run_summaries("forked-thread")
        assert len(summaries) == 1
        assert summaries[0]["run_id"] == run1
        assert summaries[0]["usage"]["input_tokens"] == 1200

        latest_ckpt = await store.load_latest_valid_compression_checkpoint(
            "forked-thread", max_source_sequence=999
        )
        assert latest_ckpt is None

        # 彻底物理删除源会话所有行，验证分叉会话的大型工具 Artifact 与上下文投影完全独立可用。
        db_path = store.database_path
        await store.close()
        with sqlite3.connect(db_path) as raw:
            for table in (
                "harness_threads",
                "harness_thread_transcript",
                "harness_context_artifacts",
                "harness_run_execution_bindings",
                "harness_run_context_snapshots",
                "harness_compression_checkpoints",
            ):
                raw.execute(f"DELETE FROM {table} WHERE thread_id = ?", ("source-thread",))
            raw.commit()

        reopened = await ThreadPersistence.open(project=project, home=tmp_path / "home")
        try:
            projection = await ContextProjector(reopened).project("forked-thread")
            assert projection.checkpoint is None
            assert len(projection.messages) == 4
            assert projection.messages[2].content == "A" * 40_000
            assert projection.messages[3].content == "第一轮最终回答"

            # 在分叉会话上继续独立走新的一轮对话。
            await reopened.accept_run(
                AcceptRun(
                    message="分叉后的新追问",
                    binding=make_test_binding("forked-thread", "run-fork-next"),
                )
            )
            await reopened.append_transcript(
                TranscriptAppend(
                    thread_id="forked-thread",
                    record_id="run:run-fork-next:assistant:1",
                    kind="assistant",
                    content="分叉后的独立回答",
                    run_id="run-fork-next",
                    execution_id="root-run-fork-next",
                )
            )
            after_next = await reopened.open_thread("forked-thread")
            assert [m.content for m in after_next.messages if m.kind == "user"] == [
                "第一轮问题：请分析架构",
                "分叉后的新追问",
            ]
        finally:
            await reopened.close()
    finally:
        if not store._closed:
            await store.close()


@pytest.mark.asyncio
async def test_fork_thread_rejects_invalid_cutoffs_and_target_conflicts(tmp_path: Path) -> None:
    """拒绝用户消息、中间工具步、子代理记录、失败轮次以及同一 targetId 的冲突复用。"""
    project = tmp_path / "project"
    project.mkdir()
    store = await ThreadPersistence.open(project=project, home=tmp_path / "home")
    try:
        run1, run2 = await _seed_two_turn_thread(store, "src")

        # 1. 不能把中间带 tool_calls 的 assistant 记录当作分叉点
        with pytest.raises(ThreadPersistenceError, match="INVALID_FORK_POINT"):
            await store.fork_thread("src", f"run:{run1}:assistant:1", "bad-target-1")

        # 2. 不能把 tool 记录当作分叉点
        with pytest.raises(ThreadPersistenceError, match="INVALID_FORK_POINT"):
            await store.fork_thread("src", f"run:{run1}:tool:1", "bad-target-2")

        # 3. 不能把子代理 execution 记录当作分叉点
        await store.append_transcript(
            TranscriptAppend(
                thread_id="src",
                record_id=f"run:{run2}:subagent:final",
                kind="assistant",
                content="子代理输出",
                run_id="sub-run-only",
                execution_id="child-sub-run-only",
            )
        )
        with pytest.raises(ThreadPersistenceError, match="INVALID_FORK_POINT"):
            await store.fork_thread("src", f"run:{run2}:subagent:final", "bad-target-3")

        # 4. 失败终态的轮次不能分叉
        failed_run = "run-failed"
        await store.accept_run(
            AcceptRun(
                message="失败轮次提问",
                binding=make_test_binding("src", failed_run),
            )
        )
        await store.append_transcript(
            TranscriptAppend(
                thread_id="src",
                record_id=f"run:{failed_run}:assistant:1",
                kind="assistant",
                content="半截输出",
                run_id=failed_run,
                execution_id=f"root-{failed_run}",
            )
        )
        await store.save_run_summary(
            "src",
            failed_run,
            "failed",
            {"input_tokens": None, "output_tokens": None},
            duration_ms=100,
        )
        with pytest.raises(ThreadPersistenceError, match="INVALID_FORK_POINT"):
            await store.fork_thread("src", failed_run, "bad-target-4")

        # 5. 已成功占用的 target_thread_id 若更换 cutoff 或源会话，必须报冲突
        await store.fork_thread("src", run1, "shared-target")
        with pytest.raises(ThreadPersistenceError, match="THREAD_FORK_TARGET_CONFLICT"):
            await store.fork_thread("src", run2, "shared-target")
        with pytest.raises(ThreadPersistenceError, match="THREAD_FORK_TARGET_CONFLICT"):
            await store.fork_thread("src", run1, "src")
    finally:
        await store.close()
