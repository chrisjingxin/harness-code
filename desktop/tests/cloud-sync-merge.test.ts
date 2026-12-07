import assert from "node:assert/strict"
import { test } from "node:test"
import { applyAcpExecutionEvent, emptyAcpExecutionView } from "@workbench/workbench-ui/acp"
import { applyCloudUploadNotice, cloudUploadStatus, mergeCloudSyncedTurns } from "../src/renderer/features/session/cloud-sync-merge.js"

test("上传确认同步序号后，桌面 去重并保留本地推理与工具顺序", () => {
  const accepted = applyAcpExecutionEvent(emptyAcpExecutionView, { kind: "accepted", turnId: "t-1", text: "第一轮提问", author: undefined })
  let state = applyAcpExecutionEvent(accepted, {
    kind: "thought", turnId: "t-1", text: "本地思考",
  })
  state = applyAcpExecutionEvent(state, { kind: "tool", turnId: "t-1", tool: { id: "c-1", status: "completed", output: "ok" } })
  state = applyAcpExecutionEvent(state, { kind: "assistant-text", turnId: "t-1", text: "第一轮回答" })
  state = applyAcpExecutionEvent(state, { kind: "finished", turnId: "t-1" })
  const cloud = applyCloudUploadNotice({}, { turnId: "t-1", firstSequence: 10, syncedSequence: 11,
  })

  const syncedHistory = [
    { kind: "message" as const, id: "seq-9", role: "user" as const, text: "更早消息" },
    { kind: "message" as const, id: "seq-10", role: "user" as const, text: "第一轮提问" },
    { kind: "message" as const, id: "seq-11", role: "assistant" as const, text: "第一轮回答" },
    { kind: "message" as const, id: "seq-12", role: "assistant" as const, text: "队友插话" },
  ]
  const projected = mergeCloudSyncedTurns(syncedHistory, state.entries, cloud.syncedTurnRanges)
  assert.deepEqual(
    projected.map(e => e.id),
    [
      "seq-9",
      "local-execution:t-1:user",
      "local-execution:t-1:reasoning:0",
      "local-execution:t-1:tool:c-1",
      "local-execution:t-1:assistant",
      "seq-12",
    ],
  )
})

test("同一上传失败重复送达时保持状态，成功只清除对应轮次的失败", () => {
  const first = applyCloudUploadNotice({}, { turnId: "turn-a", failure: "第一次失败" })
  const second = applyCloudUploadNotice(first, { turnId: "turn-b", failure: "第二次失败" })
  assert.equal(cloudUploadStatus(second), "第一次失败")
  assert.equal(applyCloudUploadNotice(second, { turnId: "turn-a", failure: "第一次失败" }), second)
  const retried = applyCloudUploadNotice(second, { turnId: "turn-a", firstSequence: 4, syncedSequence: 7 })
  assert.equal(cloudUploadStatus(retried), "第二次失败")
  assert.deepEqual(retried.syncedTurnRanges, { "turn-a": { firstSequence: 4, syncedSequence: 7 } })
})
