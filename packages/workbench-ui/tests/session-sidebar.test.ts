/** 独立侧栏的分组、菜单和操作前确认。 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ConfirmDialog } from "@workbench/workbench-ui/layout"
import { SessionDirectorySidebar, planSessionMenu, planDirectoryGroupMenu, groupSessionsByDirectory, partitionSessions, filterSessionSidebar } from "@workbench/workbench-ui/sidebar"
import type { SessionSidebarActions, SessionSidebarEntry, SessionDirectoryGroup } from "@workbench/workbench-ui/sidebar"

const personalEntry = (overrides: Partial<SessionSidebarEntry> = {}): SessionSidebarEntry => ({
  conversationId: "conv-p1",
  title: "个人会话",
  timeLabel: "10:00",
  status: "idle",
  directoryLabel: "retail-core",
  hasDirectory: true,
  ...overrides,
})

const success = async () => null
const allPersonalActions: SessionSidebarActions = {
  renameSession: success, pinSession: success, archiveSession: success, restoreSession: success,
  deleteSession: success, copySessionMarkdown: success, copyDirectoryPath: success, revealDirectory: success,
  archiveGroup: success, deleteGroup: success, newSessionInDirectory() {},
  getExtraSessionMenuItems: entry => entry.archived ? [] : [{ id: "extra", label: "宿主扩展", onSelect() {} }],
}

test("planSessionMenu 未归档会话按 Spec 6.3 输出全部菜单项", () => {
  const items = planSessionMenu(personalEntry(), allPersonalActions)
  assert.deepEqual(
    items.map(item => item.id),
    ["rename", "pin", "copy-markdown", "copy-directory", "reveal-directory", "extra", "archive", "delete"],
  )
  assert.equal(items.find(item => item.id === "pin")?.label, "置顶")
  assert.equal(items.find(item => item.id === "delete")?.danger, true)
  assert.ok(items.every(item => !item.disabled))
})

test("planSessionMenu 运行中会话置灰归档/删除，已停止共享置灰删除，已归档只出取消归档", () => {
  const running = planSessionMenu(personalEntry({ status: "running" }), allPersonalActions)
  assert.equal(running.find(item => item.id === "archive")?.disabled, true)
  assert.equal(running.find(item => item.id === "archive")?.disabledReason, "会话正在运行，请先停止")
  assert.equal(running.find(item => item.id === "delete")?.disabledReason, "会话正在运行，请先停止")

  const stopped = planSessionMenu(personalEntry({ deleteDisabledReason: "当前记录不可删除" }), allPersonalActions)
  assert.equal(stopped.find(item => item.id === "delete")?.disabled, true)
  assert.equal(stopped.find(item => item.id === "delete")?.disabledReason, "当前记录不可删除")

  const archived = planSessionMenu(personalEntry({ archived: true }), allPersonalActions)
  assert.deepEqual(
    archived.map(item => item.id),
    ["rename", "copy-markdown", "copy-directory", "reveal-directory", "restore", "delete"],
  )
})

test("planSessionMenu 无目录会话隐藏目录项，置顶项按状态切换文案", () => {
  const noDir = planSessionMenu(personalEntry({ directoryLabel: "未设置目录", hasDirectory: false }), allPersonalActions)
  assert.equal(noDir.find(item => item.id === "copy-directory"), undefined)
  assert.equal(noDir.find(item => item.id === "reveal-directory"), undefined)

  const pinned = planSessionMenu(personalEntry({ pinned: true }), allPersonalActions)
  assert.equal(pinned.find(item => item.id === "pin")?.label, "取消置顶")
})

test("planDirectoryGroupMenu 按目录与组内会话产出分组「更多」菜单项", () => {
  const withDir: SessionDirectoryGroup<SessionSidebarEntry> = {
    directoryKey: "/repo/retail-core",
    directoryPath: "/repo/retail-core",
    label: "retail-core",
    records: [personalEntry()],
  }
  assert.deepEqual(
    planDirectoryGroupMenu(withDir, allPersonalActions).map(item => item.id),
    ["new-in-directory", "copy-directory", "reveal-directory", "archive-group", "delete-group"],
  )
  assert.equal(planDirectoryGroupMenu(withDir, allPersonalActions).find(item => item.id === "delete-group")?.danger, true)

  const noDir: SessionDirectoryGroup<SessionSidebarEntry> = { ...withDir, directoryPath: null, label: "未设置目录" }
  assert.deepEqual(
    planDirectoryGroupMenu(noDir, allPersonalActions).map(item => item.id),
    ["archive-group", "delete-group"],
  )
})

test("planSessionMenu 依据 hasDirectory 字段而非目录文案判断有无目录", () => {
  // 目录恰好叫「未设置目录」时，显式字段仍应判为有目录
  const realDir = planSessionMenu(
    personalEntry({ directoryLabel: "未设置目录", hasDirectory: true }),
    allPersonalActions,
  )
  assert.ok(realDir.find(item => item.id === "copy-directory"))
  assert.ok(realDir.find(item => item.id === "reveal-directory"))

  const unsetDir = planSessionMenu(
    personalEntry({ directoryLabel: "未设置目录", hasDirectory: false }),
    allPersonalActions,
  )
  assert.equal(unsetDir.find(item => item.id === "copy-directory"), undefined)
  assert.equal(unsetDir.find(item => item.id === "reveal-directory"), undefined)

  const missingField = planSessionMenu(personalEntry({ hasDirectory: undefined }), allPersonalActions)
  assert.equal(missingField.find(item => item.id === "copy-directory"), undefined)
  assert.equal(missingField.find(item => item.id === "reveal-directory"), undefined)
})

test("按时间归组，归档优先于置顶，搜索遵守含已归档开关", () => {
  const entries = [
    { ...personalEntry({ conversationId: "a", title: "写代码" }), directoryPath: "/tmp/one", updatedAtMs: 1 },
    { ...personalEntry({ conversationId: "b", title: "测试", directoryLabel: "two" }), directoryPath: "/tmp/two", updatedAtMs: 2, archivedAtMs: 10, pinnedAtMs: 11 },
    { ...personalEntry({ conversationId: "c", directoryLabel: "two" }), directoryPath: "/tmp/two", updatedAtMs: 3, pinnedAtMs: 12 },
    { ...personalEntry({ conversationId: "d" }), directoryPath: null, updatedAtMs: 4 },
  ]
  const grouped = groupSessionsByDirectory(entries)
  assert.deepEqual(grouped.map(group => group.label), ["未设置目录", "two", "one"])
  assert.deepEqual(grouped[1]?.records.map(entry => entry.conversationId), ["c", "b"])
  const partition = partitionSessions(entries)
  assert.deepEqual(partition.pinned.map(entry => entry.conversationId), ["c"])
  assert.deepEqual(partition.archived.map(entry => entry.conversationId), ["b"])
  const groups = groupSessionsByDirectory(partition.sessions)
  const filter = (search: string, includeArchived: boolean) => filterSessionSidebar(groups, partition.pinned, partition.archived, search, includeArchived)
  assert.equal(filter("two", false).pinned.length, 1)
  assert.equal(filter("two", false).archived.length, 0)
  assert.equal(filter("two", true).archived.length, 1)
  assert.equal(filter("写代码", false).groups[0]?.records[0]?.conversationId, "a")
  const html = renderToStaticMarkup(createElement(SessionDirectorySidebar, {
    groups, pinnedEntries: partition.pinned, archivedEntries: partition.archived, selectedSessionId: "a",
    search: "", actions: { ...allPersonalActions, setSearch() {}, setIncludeArchived() {} },
  }))
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /aria-pressed="false"/)
  assert.match(html, /目录操作：one/)
})

test("整组删除确认要求先勾选", () => {
  const html = renderToStaticMarkup(createElement(ConfirmDialog, {
    title: "删除整组会话", body: "说明", confirmLabel: "删除", danger: true,
    requireAckLabel: "我已了解，不会删除磁盘目录", onClose() {}, onSubmit: success,
  }))
  assert.match(html, /type="checkbox"/)
  assert.match(html, /type="submit"[^>]*disabled/)
})
