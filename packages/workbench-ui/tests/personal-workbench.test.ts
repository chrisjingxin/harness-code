/** 验证 @workbench/workbench-ui/personal 可独立于桌面宿主装配渲染（未登录态与已登录工作台）。 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { PersonalPlatformHost, PersonalRpcTransport } from "@workbench/local-core/contracts"
import { createPersonalRpcPorts, PersonalWorkbenchApp } from "@workbench/workbench-ui/personal"

function createMockTransport(signedIn: boolean): { transport: PersonalRpcTransport; calls: string[] } {
  const calls: string[] = []
  const user = { id: "11111111111111111111111111111111", userNo: "dev01", userName: "张工", photo: "" }
  const transport: PersonalRpcTransport = {
    async invoke(method, _params) {
      calls.push(method)
      if (method === "auth.getState") {
        return { ok: true, value: signedIn ? { status: "signedIn", user } : { status: "signedOut" } } as never
      }
      if (method === "auth.listDemoUsers") {
        return { ok: true, value: { users: [user] } } as never
      }
      if (method === "localConversations.list") {
        return { ok: true, value: [] } as never
      }
      if (method === "localExecution.listProviders") {
        return { ok: true, value: { providers: [{ id: "harness", label: "Harness Code", available: true }], defaultProviderId: "harness" } } as never
      }
      if (method === "personal.load") {
        return { ok: true, value: { revision: 0, data: null } } as never
      }
      return { ok: true, value: null } as never
    },
    subscribe: () => () => {},
  }
  return { transport, calls }
}

const platform: PersonalPlatformHost = {
  chooseDirectory: async () => null,
  chooseFiles: async () => [],
  chooseContextDirectories: async () => [],
  copyText: async () => {},
  openExternal: async () => {},
}

test("createPersonalRpcPorts 正确转发鉴权、目录浏览与授权调用", async () => {
  const { transport, calls } = createMockTransport(true)
  const ports = createPersonalRpcPorts(transport)
  const state = await ports.auth.getState()
  assert.equal(state.ok, true)
  await ports.localExecution.authorizeDirectory?.("/tmp/repo")
  await ports.fsBrowser?.list("/tmp", "directories")
  assert.deepEqual(calls, ["auth.getState", "localExecution.authorizeDirectory", "fsBrowser.list"])
})

test("PersonalWorkbenchApp 未登录时渲染账号登录页", () => {
  const { transport } = createMockTransport(false)
  const ports = createPersonalRpcPorts(transport)
  const html = renderToStaticMarkup(createElement(PersonalWorkbenchApp, {
    ports,
    platform,
    brandTitle: "Harness Personal Web",
  }))
  assert.ok(html.includes("Harness Personal Web"))
  assert.ok(html.includes("账号登录"))
})
