/** 桌面打包态配置解析（环境变量优先于 `workbench-config.json`）与 ASAR Worker 路径映射测试。 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { resolveDesktopServiceOrigin, resolvePackagedWorkerUrl } from "../src/main/runtime-config.ts"

test("resolveDesktopServiceOrigin 按环境变量 -> workbench-config.json -> undefined 顺序解析并校验 URL", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-desktop-runtime-cfg-"))
  try {
    const resourcesDir = join(root, "resources")
    await mkdir(resourcesDir, { recursive: true })

    assert.equal(resolveDesktopServiceOrigin({}, resourcesDir), undefined)

    await writeFile(
      join(resourcesDir, "workbench-config.json"),
      JSON.stringify({ serviceOrigin: "https://collab.example.com/" }),
      "utf8",
    )
    assert.equal(resolveDesktopServiceOrigin({}, resourcesDir), "https://collab.example.com")
    assert.equal(
      resolveDesktopServiceOrigin({ WORKBENCH_SERVICE_ORIGIN: "http://127.0.0.1:18084/" }, resourcesDir),
      "http://127.0.0.1:18084",
    )

    // 畸形 JSON 或非 http(s) 协议安全回退为 undefined
    await writeFile(join(resourcesDir, "workbench-config.json"), "{not-json", "utf8")
    assert.equal(resolveDesktopServiceOrigin({}, resourcesDir), undefined)

    await writeFile(
      join(resourcesDir, "workbench-config.json"),
      JSON.stringify({ serviceOrigin: "file:///etc/passwd" }),
      "utf8",
    )
    assert.equal(resolveDesktopServiceOrigin({}, resourcesDir), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("resolvePackagedWorkerUrl 在存在 app.asar.unpacked 对应文件时自动重定向", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-desktop-worker-url-"))
  try {
    const asarMainDir = join(root, "app.asar", "dist", "main")
    const unpackedMainDir = join(root, "app.asar.unpacked", "dist", "main")
    await Promise.all([
      mkdir(asarMainDir, { recursive: true }),
      mkdir(unpackedMainDir, { recursive: true }),
    ])
    const baseMetaUrl = pathToFileURL(join(asarMainDir, "index.js")).href

    // 未解包时保持原 app.asar URL
    const beforeUnpack = resolvePackagedWorkerUrl("./search-index-worker.js", baseMetaUrl)
    assert.equal(beforeUnpack.href, pathToFileURL(join(asarMainDir, "search-index-worker.js")).href)

    // 存在 app.asar.unpacked 文件时重定向到真实磁盘路径
    const unpackedWorker = join(unpackedMainDir, "search-index-worker.js")
    await writeFile(unpackedWorker, "export {}\n", "utf8")
    const afterUnpack = resolvePackagedWorkerUrl("./search-index-worker.js", baseMetaUrl)
    assert.equal(afterUnpack.href, pathToFileURL(unpackedWorker).href)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
