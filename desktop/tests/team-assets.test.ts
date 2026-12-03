/** HC-245 B：只核对本机文件/身份和秘密边界，不执行Agent，也不重复服务端审核矩阵。 */
import test from "node:test"
import assert from "node:assert/strict"
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  symlink,
  lstat,
  chmod,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID, createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import {
  scanTeamAsset,
  assetSha256,
  type CollaborationState,
} from "@workbench/collaboration-client"
import type * as A from "@workbench/collaboration-client/types"
import { TeamAssetsService } from "../src/main/team-assets/service.js"
import { snapshotSkill } from "../src/main/team-assets/files.js"
const fixtures = JSON.parse(
  await readFile(
    new URL("../../contracts/fixtures/team-assets-scan.json", import.meta.url),
    "utf8",
  ),
)
const candidate = (name: string): A.TeamAssetCandidate =>
  structuredClone(fixtures.find((x: { name: string }) => x.name === name).candidate)
const ok = <T>(r: A.CollaborationResult<T>): T => {
  assert.equal(r.ok, true, JSON.stringify(r))
  if (!r.ok) throw new Error()
  return r.value
}
async function setup(
  t: import("node:test").TestContext,
  kind: string | A.TeamAssetCandidate = "valid-skill",
) {
  const root = await mkdtemp(join(tmpdir(), "hc245-b-unit-")),
    workspace = randomUUID(),
    asset = randomUUID(),
    version = randomUUID(),
    account = "a".repeat(32)
  let login = { accountId: account, generation: 1, workspaces: [workspace], offline: false },
    listener: ((s: unknown) => void) | undefined
  let choose: string | null = null,
    pending: (() => Promise<unknown>) | null = null,
    available = true
  const c = typeof kind === "string" ? candidate(kind) : kind,
    report = scanTeamAsset(c)
  const v: A.TeamAssetVersion = {
    assetId: asset,
    versionId: version,
    number: 1,
    candidate: c,
    contentDigest: report.contentDigest,
    scanReport: report,
    proposerId: account,
    reviewerId: account,
    publishedAtMs: 1,
    proposalId: randomUUID(),
  }
  const client = {
    readTeamAssetVersion: async () => {
      if (pending) await pending()
      return { ok: true, value: v }
    },
    resolveTeamAssets: async () => ({
      ok: true,
      value: {
        ruleSetVersion: "1",
        items: [
          {
            assetId: asset,
            versionId: version,
            status: "ready",
            currentVersionId: version,
            assetRevision: 1,
            contentDigest: report.contentDigest,
            scanReport: report,
          },
        ],
      },
    }),
  }
  const identity = {
    personalIdentity: () => login,
    refreshIdentity: async () => ({ ok: true, value: {} }),
    onStateChanged: (fn: (s: unknown) => void) => {
      listener = fn
      return () => {
        listener = undefined
      }
    },
    applicationWorkspace: async (_w: string, fn: (c: unknown) => unknown) => fn(client),
  } as unknown as CollaborationState
  const secureKey = randomBytes(32)
  const service = new TeamAssetsService({
    identity,
    userData: root,
    origin: "http://127.0.0.1:48001",
    chooseDirectory: async () => choose,
    chooseFile: async () => choose,
    confirmProgram: async () => true,
    secure: {
      decrypt: (bytes: Buffer) => {
        const decipher = createDecipheriv("aes-256-gcm", secureKey, bytes.subarray(0, 12))
        decipher.setAuthTag(bytes.subarray(-16))
        return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString(
          "utf8",
        )
      },
      isAvailable: () => available,
      encrypt: (text: string) => {
        const iv = randomBytes(12),
          cipher = createCipheriv("aes-256-gcm", secureKey, iv)
        return Buffer.concat([iv, cipher.update(text), cipher.final(), cipher.getAuthTag()])
      },
    },
  })
  const dir = join(
    root,
    "workbench",
    "team-assets",
    assetSha256("http://127.0.0.1:48001"),
    account,
    workspace,
  )
  t.after(async () => {
    service.dispose()
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    workspace,
    asset,
    version,
    c,
    v,
    service,
    dir,
    setChoose: (p: string) => {
      choose = p
    },
    delay: (fn: () => Promise<unknown>) => {
      pending = fn
    },
    unavailable: () => {
      available = false
    },
    changeIdentity: () => {
      login = { ...login, generation: 2, accountId: "b".repeat(32) }
    },
    removeTeam: () => {
      login = { ...login, workspaces: [] }
      listener?.({ status: "signedIn", user: { id: account }, workspaces: [] })
    },
  }
}
test("native快照拒绝链接；固定字节物化，篡改后暂停，显式重新准备可修复", async (t) => {
  const s = await setup(t),
    source = join(s.root, "picked")
  await mkdir(source)
  await writeFile(join(source, "SKILL.md"), s.c.skill!.files[0].text)
  s.setChoose(source)
  const choice = ok(await s.service.chooseSkill(s.workspace, []))
  assert.ok(choice)
  assert.ok(!JSON.stringify(choice).includes(source))
  await symlink(join(source, "SKILL.md"), join(source, "alias.md"))
  await assert.rejects(snapshotSkill(source))
  await rm(join(source, "alias.md"))
  const enabled = ok(await s.service.localAction(s.workspace, s.asset, s.version, "enable"))
  assert.equal(enabled!.state, "prepared")
  const path = join(s.dir, "versions", s.asset, s.version, "bundle", "SKILL.md")
  assert.equal(await readFile(path, "utf8"), s.c.skill!.files[0].text)
  await writeFile(path, "changed")
  assert.equal(ok(await s.service.localStatus(s.workspace))[0].state, "unavailable")
  ok(await s.service.localAction(s.workspace, s.asset, s.version, "enable"))
  assert.equal(await readFile(path, "utf8"), s.c.skill!.files[0].text)
  assert.equal(
    ok(await s.service.localAction(s.workspace, s.asset, s.version, "disable"))!.state,
    "disabled",
  )
})
test("个人凭据只保存密文，返回槽状态；安全存储失效拒绝明文降级", async (t) => {
  const s = await setup(t, "valid-http-slots"),
    file = join(s.root, "credentials.json"),
    secret = "synthetic-local-only-value-245"
  ok(await s.service.localAction(s.workspace, s.asset, s.version, "enable"))
  const payload = Object.fromEntries(s.c.mcp!.secretSlots.map((x) => [x.key, secret]))
  await writeFile(file, JSON.stringify(payload))
  s.setChoose(file)
  const status = ok(
    await s.service.localAction(s.workspace, s.asset, s.version, "import_credentials"),
  )
  assert.equal(status!.state, "prepared")
  assert.ok(!JSON.stringify(status).includes(secret))
  assert.ok(!JSON.stringify(status).includes(file))
  const encrypted = await readFile(join(s.dir, "credentials", s.asset, s.version + ".bin"))
  assert.ok(!encrypted.includes(secret))
  assert.ok(!JSON.stringify(await s.service.localStatus(s.workspace)).includes(secret))
  assert.equal(
    (await lstat(join(s.dir, "credentials", s.asset, s.version + ".bin"))).mode & 0o777,
    0o600,
  )
  await writeFile(join(s.dir, "credentials", s.asset, s.version + ".bin"), Buffer.from("corrupt"))
  assert.equal(ok(await s.service.localStatus(s.workspace))[0].state, "configuration_required")
  s.unavailable()
  assert.equal(
    (await s.service.localAction(s.workspace, s.asset, s.version, "import_credentials")).ok,
    false,
  )
})
test("迟到返回不写新账号；退出团队清除本卡目录，其他团队与个人文件保留", async (t) => {
  const s = await setup(t)
  let release!: () => void
  s.delay(
    () =>
      new Promise<void>((r) => {
        release = r
      }),
  )
  const pending = s.service.localAction(s.workspace, s.asset, s.version, "enable")
  await new Promise((r) => setTimeout(r, 10))
  s.changeIdentity()
  release()
  assert.equal((await pending).ok, false)
  await assert.rejects(lstat(s.dir))
  const other = await setup(t)
  ok(await other.service.localAction(other.workspace, other.asset, other.version, "enable"))
  const unrelated = join(other.root, "personal.md")
  await writeFile(unrelated, "keep")
  other.removeTeam()
  for (let n = 0; n < 60; n++) {
    try {
      await lstat(other.dir)
    } catch {
      break
    }
    await new Promise((r) => setTimeout(r, 5))
  }
  await assert.rejects(lstat(other.dir))
  assert.equal(await readFile(unrelated, "utf8"), "keep")
})
test("缓存父目录链接不能把本卡写入导向外部", async (t) => {
  const s = await setup(t),
    outside = join(s.root, "outside")
  await mkdir(outside)
  await symlink(outside, join(s.root, "workbench"))
  assert.equal((await s.service.localAction(s.workspace, s.asset, s.version, "enable")).ok, false)
  assert.deepEqual(await readdir(outside), [])
})

test("stdio确认只接受同名原生入口且不向页面回传路径，脚本不能冒充程序", async (t) => {
  const c = candidate("valid-http-slots")
  c.declaredHosts = []
  c.mcp = {
    transport: "stdio",
    url: null,
    executableLabel: "company-tools",
    args: ["--safe"],
    env: [],
    headers: [],
    secretSlots: [],
  }
  const s = await setup(t, c),
    program = join(s.root, "company-tools")
  ok(await s.service.localAction(s.workspace, s.asset, s.version, "enable"))
  s.setChoose(program)
  await writeFile(program, "#!/bin/sh\nexit 0\n")
  await chmod(program, 0o700)
  assert.equal(
    (await s.service.localAction(s.workspace, s.asset, s.version, "choose_program")).ok,
    false,
  )
  // 仅造一个格式头以验证入口确认边界；不会启动此文件，不能据此声称stdio连接成功。
  await writeFile(program, Buffer.from("cffaedfe00000000", "hex"))
  const status = ok(await s.service.localAction(s.workspace, s.asset, s.version, "choose_program"))
  assert.equal(status!.programConfirmed, true)
  assert.ok(!JSON.stringify(status).includes(program))
  await writeFile(program, "changed")
  assert.equal(ok(await s.service.localStatus(s.workspace))[0].state, "configuration_required")
})
