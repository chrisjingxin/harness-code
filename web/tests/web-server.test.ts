import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { AcpAgentList } from "@workbench/acp-runtime/types"
import {
  decodePersonalRpcJson,
  encodePersonalRpcJson,
  type DraftImage,
  type FsBrowseResult,
  type ImagePreviewData,
  type LocalConversationRecord,
  type LocalResult,
  type PersonalAccountProfile,
  type ProjectReadResponse,
} from "@workbench/local-core/contracts"
import { startWebServer } from "../src/server/http-server.ts"

const PNG_1X1 = new Uint8Array(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
)

async function rpc<T>(
  baseUrl: string,
  cookie: string,
  method: string,
  params?: unknown,
): Promise<LocalResult<T>> {
  const response = await fetch(`${baseUrl}/api/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-workbench-rpc": "1",
      cookie,
    },
    body: JSON.stringify(encodePersonalRpcJson({ method, params })),
  })
  assert.equal(response.status, 200)
  return decodePersonalRpcJson(await response.json()) as LocalResult<T>
}

test("startWebServer 完整覆盖令牌鉴权、企业登录、目录浏览与授权、Harness 默认代理、SSE 事件与目录锁释放", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "wb-web-server-test-"))
  const dataDir = join(tempRoot, "data")
  const repoDir = join(tempRoot, "sample-repo")
  await mkdir(repoDir, { recursive: true })
  await writeFile(join(repoDir, "README.md"), "# Harness Personal Web\n", "utf8")

  const server = await startWebServer({ port: 0, dataDir })
  try {
    // 1. /api/health 返回运行状态与默认 Harness Agent
    const healthRes = await fetch(`${server.url}/api/health`)
    assert.equal(healthRes.status, 200)
    const health = (await healthRes.json()) as { ok: boolean; mode: string; defaultProvider: string }
    assert.deepEqual(health, { ok: true, mode: "personal-web", defaultProvider: "harness" })

    // 2. 缺失 X-Workbench-RPC 头、跨端口 Origin 或未认证 Cookie 均拒绝访问
    const missingHeaderRes = await fetch(`${server.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "auth.getState" }),
    })
    assert.equal(missingHeaderRes.status, 403)

    const crossPortOriginRes = await fetch(`${server.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-workbench-rpc": "1",
        origin: "http://127.0.0.1:9999",
      },
      body: JSON.stringify({ method: "auth.getState" }),
    })
    assert.equal(crossPortOriginRes.status, 403)

    const unauthRes = await fetch(`${server.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-workbench-rpc": "1",
        origin: server.url,
      },
      body: JSON.stringify({ method: "auth.getState" }),
    })
    assert.equal(unauthRes.status, 401)

    // 3. GET /?token=<token> 换取 HttpOnly SameSite=Strict Cookie 并 302 跳转
    const bootstrapRes = await fetch(server.bootstrapUrl, { redirect: "manual" })
    assert.equal(bootstrapRes.status, 302)
    assert.equal(bootstrapRes.headers.get("location"), "/")
    const setCookie = bootstrapRes.headers.get("set-cookie") ?? ""
    assert.match(setCookie, /wb_personal_session=/)
    assert.match(setCookie, /HttpOnly/i)
    assert.match(setCookie, /SameSite=Strict/i)
    const cookie = setCookie.split(";")[0]!

    // 4. 列出内置企业开发账号并登录
    const demos = await rpc<{ users: readonly PersonalAccountProfile[] }>(server.url, cookie, "auth.listDemoUsers")
    assert.equal(demos.ok, true)
    if (!demos.ok) throw new Error(demos.error.message)
    assert.ok(demos.value.users.length >= 1)

    const login = await rpc<PersonalAccountProfile>(server.url, cookie, "auth.signIn", {
      userNo: demos.value.users[0]!.userNo,
    })
    assert.equal(login.ok, true)
    if (!login.ok) throw new Error(login.error.message)
    assert.match(login.value.id, /^[0-9a-f]{32}$/)

    // 5. fsBrowser.list 浏览临时工作区目录
    const browse = await rpc<FsBrowseResult>(server.url, cookie, "fsBrowser.list", {
      path: repoDir,
      mode: "all",
    })
    assert.equal(browse.ok, true)
    if (!browse.ok) throw new Error(browse.error.message)
    assert.ok(browse.value.entries.some(item => item.name === "README.md"))

    // 6. 建立 SSE /api/events 监听，确保连接建立后再创建会话并接收 localConversations:changed
    const abortController = new AbortController()
    const sseRes = await fetch(`${server.url}/api/events`, {
      headers: { cookie },
      signal: abortController.signal,
    })
    assert.equal(sseRes.status, 200)
    const ssePromise = (async () => {
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        if (buffer.includes("localConversations:changed")) {
          return buffer
        }
      }
      return buffer
    })()

    // 7. 授权工作目录并创建个人会话 -> bindDirectory -> readDirectory
    const granted = await rpc<string>(server.url, cookie, "localExecution.authorizeDirectory", { path: repoDir })
    assert.equal(granted.ok, true, granted.ok ? "" : JSON.stringify(granted.error))

    const created = await rpc<LocalConversationRecord>(server.url, cookie, "localConversations.create", {
      input: { workspaceId: null, title: "Web Smoke Task", directoryPath: granted.ok ? granted.value : repoDir },
    })
    assert.equal(created.ok, true, created.ok ? "" : JSON.stringify(created.error))
    if (!created.ok) throw new Error(created.error.message)

    const sseOutput = await Promise.race([
      ssePromise,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error("等待 SSE localConversations:changed 超时")), 3000)),
    ])
    abortController.abort()
    assert.match(sseOutput, /localConversations:changed/)

    const bound = await rpc<{ directoryPath: string; isGitRepository: boolean }>(
      server.url,
      cookie,
      "localDirectory.bindDirectory",
      {
        workspaceId: null,
        projectId: null,
        conversationKey: created.value.conversationId,
        directoryPath: repoDir,
      },
    )
    assert.equal(bound.ok, true, bound.ok ? "" : JSON.stringify(bound.error))

    const readReadme = await rpc<ProjectReadResponse>(
      server.url,
      cookie,
      "localDirectory.readDirectory",
      {
        workspaceId: null,
        projectId: null,
        conversationKey: created.value.conversationId,
        action: { kind: "readPreview", path: "README.md" },
      },
    )
    assert.equal(readReadme.ok, true, readReadme.ok ? "" : JSON.stringify(readReadme.error))
    if (!readReadme.ok || readReadme.value.kind !== "readPreview") throw new Error("readPreview failed")
    assert.match(readReadme.value.value.content, /Harness Personal Web/)

    // 8. Harness Code 默认出现在 Provider 列表中
    const providers = await rpc<AcpAgentList>(server.url, cookie, "localExecution.listProviders")
    assert.equal(providers.ok, true, providers.ok ? "" : JSON.stringify(providers.error))
    if (!providers.ok) throw new Error(providers.error.message)
    assert.ok(providers.value.providers.some(p => p.id === "harness"))

    // 9. Uint8Array 经 HTTP JSON 无损往返 (stageImage + readImage) 与未知方法拒绝
    const scope = {
      accountId: login.value.id,
      workspaceId: null,
      projectId: null,
      conversationId: created.value.conversationId,
    }
    const staged = await rpc<DraftImage>(server.url, cookie, "localExecution.stageImage", {
      scope,
      input: { name: "pixel.png", mimeType: "image/png", bytes: PNG_1X1 },
    })
    assert.equal(staged.ok, true, staged.ok ? "" : JSON.stringify(staged.error))
    if (staged.ok) {
      const previewImg = await rpc<ImagePreviewData>(server.url, cookie, "localExecution.readImage", {
        scope,
        imageId: staged.value.id,
      })
      assert.equal(previewImg.ok, true, previewImg.ok ? "" : JSON.stringify(previewImg.error))
      if (previewImg.ok) {
        assert.ok(previewImg.value.bytes instanceof Uint8Array)
        assert.deepEqual(previewImg.value.bytes, PNG_1X1)
      }
    }

    const unknownMethod = await rpc<unknown>(server.url, cookie, "unknown.method")
    assert.equal(unknownMethod.ok, false)
    if (!unknownMethod.ok) assert.equal(unknownMethod.error.code, "INVALID_REQUEST")

    // 验证创建/修改会话不会重复广播同一 localConversations:changed 事件
    const matches = sseOutput.match(new RegExp(created.value.conversationId, "g")) ?? []
    assert.equal(matches.length, 1)
  } finally {
    await server.close()
  }

  // 9. close() 释放数据目录锁，允许立即再次启动同目录服务
  const reopened = await startWebServer({ port: 0, dataDir })
  await reopened.close()
  await rm(tempRoot, { recursive: true, force: true })
})
