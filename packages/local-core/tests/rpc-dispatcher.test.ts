import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  createLocalFsBrowser,
  createPersonalRpcDispatcher,
  decodePersonalRpcJson,
  encodePersonalRpcJson,
  LocalConversationStore,
  LocalDirectoryService,
  createLocalExecutionCoordinator,
  PersonalStore,
  type LocalExecutionNotice,
  type LocalIdentityProvider,
  type PersonalAuthPort,
  type PersonalAuthState,
} from "../src/index.js"

test("createPersonalRpcDispatcher 在纯个人无团队环境下完成登录、会话创建、目录授权与文件读取", async () => {
  const dir = await mkdtemp(join(tmpdir(), "local-core-rpc-"))
  const workspaceDir = join(dir, "repo")
  await mkdir(workspaceDir, { recursive: true })
  await writeFile(join(workspaceDir, "README.md"), "# Personal Mode\n", "utf8")

  const accountId = "11111111111111111111111111111111"
  let signedIn = false
  const listeners = new Set<() => void>()
  const authListeners = new Set<(state: PersonalAuthState) => void>()

  const identity: LocalIdentityProvider = {
    personalIdentity: () => signedIn ? { generation: 1, accountId, workspaces: [], offline: false } : null,
    onStateChanged(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  const profile = { id: accountId, userNo: "dev01", userName: "Dev One", photo: "" }
  const auth: PersonalAuthPort = {
    getState: async () => ({ ok: true, value: signedIn ? { status: "signedIn", user: profile } : { status: "signedOut" } }),
    refreshIdentity: async () => signedIn
      ? { ok: true, value: profile }
      : { ok: false, error: { code: "AUTHENTICATION_REQUIRED", message: "未登录", requestId: "r1", retryable: false } },
    signIn: async () => {
      signedIn = true
      for (const l of listeners) l()
      for (const l of authListeners) l({ status: "signedIn", user: profile })
      return { ok: true, value: profile }
    },
    signOut: async () => {
      signedIn = false
      for (const l of listeners) l()
      for (const l of authListeners) l({ status: "signedOut" })
      return { ok: true, value: null }
    },
    onStateChanged(listener) {
      authListeners.add(listener)
      return () => authListeners.delete(listener)
    },
  }

  const localConversations = new LocalConversationStore(join(dir, "conversations"), "http://127.0.0.1")
  const personal = new PersonalStore(identity, "http://127.0.0.1", dir, localConversations)
  const localDirectory = new LocalDirectoryService(() => identity.personalIdentity()?.accountId ?? null)
  const notices: LocalExecutionNotice[] = []
  const localExecution = createLocalExecutionCoordinator(
    { isAlive: () => true, publish: notice => notices.push(notice) },
    identity,
    null,
    { error: "test runtime" },
    { grantsDir: join(dir, "grants"), personal, localConversations },
  )

  const dispatch = createPersonalRpcDispatcher({
    auth,
    identity,
    localConversations,
    localExecution,
    localDirectory,
    personal,
    fsBrowser: createLocalFsBrowser({ defaultRoots: [workspaceDir] }),
  })

  try {
    // 未登录拒绝敏感调用
    const unauth = await dispatch("localConversations.list", {})
    assert.equal(unauth.ok, false)
    if (!unauth.ok) assert.equal(unauth.error.code, "AUTHENTICATION_REQUIRED")

    // 登录后可创建纯个人会话并授权目录
    const login = await dispatch("auth.signIn", { userNo: "dev01" })
    assert.equal(login.ok, true)

    const conv = await dispatch("localConversations.create", { input: { workspaceId: null, title: "Codex Task" } })
    assert.equal(conv.ok, true)
    if (!conv.ok) throw new Error("create failed")

    const authDir = await dispatch("localExecution.authorizeDirectory", { path: workspaceDir })
    assert.equal(authDir.ok, true)

    const bound = await dispatch("localDirectory.bindDirectory", {
      workspaceId: null,
      projectId: null,
      conversationKey: conv.value.conversationId,
      directoryPath: workspaceDir,
    })
    assert.equal(bound.ok, true)

    const preview = await dispatch("localDirectory.readDirectory", {
      workspaceId: null,
      projectId: null,
      conversationKey: conv.value.conversationId,
      action: { kind: "readPreview", path: "README.md" },
    })
    assert.equal(preview.ok, true)
    if (preview.ok && preview.value.kind === "readPreview") {
      assert.match(preview.value.value.content, /Personal Mode/)
    }

    const saved = await dispatch("personal.load", {
      key: { kind: "conversation", workspaceId: null, projectId: null, conversationId: conv.value.conversationId },
    })
    assert.equal(saved.ok, true)

    // 未知 RPC 方法返回明确的 INVALID_REQUEST，而非 undefined
    const unknown = await dispatch("unknown.method" as never, {})
    assert.equal(unknown.ok, false)
    if (!unknown.ok) assert.equal(unknown.error.code, "INVALID_REQUEST")

    // 共用 RPC 二进制编解码往返一致
    const rawBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255])
    const encoded = encodePersonalRpcJson({ bytes: rawBytes, label: "png" })
    const decoded = decodePersonalRpcJson(JSON.parse(JSON.stringify(encoded))) as { bytes: Uint8Array; label: string }
    assert.equal(decoded.label, "png")
    assert.deepEqual(decoded.bytes, rawBytes)
  } finally {
    await localExecution.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
