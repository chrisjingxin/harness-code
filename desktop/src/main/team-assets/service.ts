/**
 * 团队资产本机服务：当前身份 → 固定原生选择/已审版本 → 隔离物化/订阅 → 安全本机配置。
 * renderer只有具名标识和准备状态；Skill文件由native选择固定，个人秘密只加密留main，不声称Agent已加载。
 */
import type { TeamAssetActivation } from "./activation.js"
import type { TeamAssetUseState } from "../../shared/team-assets-host.js"
import { randomUUID } from "node:crypto"
import { access, lstat, readdir, rename, rm } from "node:fs/promises"
import { constants } from "node:fs"
import { join, basename, isAbsolute } from "node:path"
import {
  identityError,
  assetSha256,
  isTeamAssetCandidate,
  scanTeamAsset,
  teamAssetRuleSetVersion,
  type CollaborationState,
  type CollaborationClient,
} from "@workbench/collaboration-client"
import type * as A from "@workbench/collaboration-client/types"
import type {
  TeamAssetsHost,
  SkillSelection,
  AssetProposalInput,
  LocalAssetStatus,
  AssetLocalAction,
} from "../../shared/team-assets-host.js"
import {
  assetDirectory,
  checkAssetDirectory,
  atomicAssetFile,
  AssetFileError,
  decodeAssetText,
  readAssetFile,
  snapshotSkill,
} from "./files.js"

type Login = NonNullable<ReturnType<CollaborationState["personalIdentity"]>>
type Selection = {
  login: Login
  workspace: string
  candidate: A.TeamAssetCandidate
  created: number
}
type Program = { path: string; dev: number; ino: number; size: number; mtimeMs: number }
type Subscription = {
  assetId: string
  versionId: string
  enabled: boolean
  revision: number
  configuredSlots: string[]
  program: Program | null
}
type Settings = { items: Subscription[] }
export interface TeamAssetsOptions {
  identity: CollaborationState
  userData: string
  origin: string
  chooseDirectory(): Promise<string | null>
  chooseFile(kind: "credentials" | "program"): Promise<string | null>
  confirmProgram(path: string, template: A.TeamMcpTemplate): Promise<boolean>
  secure: { isAvailable(): boolean; encrypt(text: string): Buffer; decrypt(bytes: Buffer): string }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const record = (x: unknown): x is Record<string, unknown> =>
  Boolean(x && typeof x === "object" && !Array.isArray(x))
const safeError = (error: unknown) =>
  identityError(
    "INVALID_REQUEST",
    error instanceof AssetFileError ? error.message : "团队资产操作未完成，请重试。",
  )
/** 个人槽值只在main短期解析；同一校验用于导入和密文读回，不把不可解密文件称为已准备。 */
function credentials(text: string, keys: string[]): Record<string, string> {
  const raw: unknown = JSON.parse(text)
  if (
    !record(raw) ||
    Object.keys(raw).length !== keys.length ||
    !keys.every(
      (k) =>
        typeof raw[k] === "string" &&
        (raw[k] as string).length > 0 &&
        (raw[k] as string).length <= 8192 &&
        !/[\r\n\0]/.test(raw[k] as string),
    ) ||
    Object.keys(raw).some((k) => !keys.includes(k))
  )
    throw new AssetFileError("凭据 JSON 须只包含已声明的槽，且每个值为非空单行字符串。")
  return raw as Record<string, string>
}
/** 窗口持有此对象，注销清选择句柄，退出团队清本卡目录；窗口销毁后禁止任何迟到写入。 */
export class TeamAssetsService implements TeamAssetsHost {
  readonly #originKey: string
  #selections = new Map<string, Selection>()
  #tails = new Map<string, Promise<unknown>>()
  #disposed = false
  #unsubscribe: () => void
  constructor(private readonly options: TeamAssetsOptions) {
    this.#originKey = assetSha256(new URL(options.origin).origin)
    this.#unsubscribe = options.identity.onStateChanged((state) => {
      for (const [id, s] of this.#selections)
        if (!this.#live(s.login, s.workspace)) this.#selections.delete(id)
      if (state.status === "signedIn")
        void this.#cleanupRemoved(
          state.user.id,
          state.workspaces.map((w) => w.id),
        ).catch(() => {})
    })
  }
  #live(login: Login, workspace: string) {
    const now = this.options.identity.personalIdentity()
    return (
      !this.#disposed &&
      now?.accountId === login.accountId &&
      now.generation === login.generation &&
      !now.offline &&
      now.workspaces.includes(workspace)
    )
  }
  #current(login: Login, workspace: string) {
    if (!this.#live(login, workspace))
      throw new AssetFileError("账号或团队资格已变化，请重新打开资产页。")
  }
  async #guard<T>(
    workspace: string,
    action: (login: Login) => Promise<A.CollaborationResult<T>>,
    refresh = false,
  ): Promise<A.CollaborationResult<T>> {
    try {
      if (!uuid.test(workspace)) return identityError("INVALID_REQUEST", "团队标识无效。")
      const login = this.options.identity.personalIdentity()
      if (!login || !this.#live(login, workspace))
        return identityError("WORKSPACE_MEMBER_REQUIRED", "请在已登录的有效团队中操作。")
      if (refresh) {
        const fresh = await this.options.identity.refreshIdentity()
        if (!fresh.ok) return fresh
        this.#current(login, workspace)
      }
      const result = await action(login)
      this.#current(login, workspace)
      return result
    } catch (error) {
      return safeError(error)
    }
  }
  async #queue<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(action)
    this.#tails.set(key, next)
    try {
      return await next
    } finally {
      if (this.#tails.get(key) === next) this.#tails.delete(key)
    }
  }
  async #serial<T>(login: Login, workspace: string, action: () => Promise<T>): Promise<T> {
    return this.#queue(login.accountId + ":" + workspace, () => {
      this.#current(login, workspace)
      return action()
    })
  }
  async #accountDirectory(account: string) {
    return assetDirectory(this.options.userData, [
      "workbench",
      "team-assets",
      this.#originKey,
      account,
    ])
  }
  async #cloud<T>(
    workspace: string,
    fn: (client: CollaborationClient) => Promise<A.CollaborationResult<T>>,
  ) {
    return this.options.identity.applicationWorkspace(workspace, fn)
  }
  async #cleanupRemoved(account: string, active: string[]) {
    if (!/^[a-f0-9]{32}$/.test(account) || this.#disposed) return
    const login = this.options.identity.personalIdentity()
    if (!login || login.accountId !== account || login.offline) return
    const current = () => {
      const now = this.options.identity.personalIdentity()
      if (this.#disposed || now?.accountId !== account || now.generation !== login.generation)
        throw new AssetFileError("身份已变化。")
    }
    const parent = await this.#accountDirectory(account)
    current()
    for (const name of await readdir(parent))
      if (uuid.test(name) && !active.includes(name)) {
        // 清理排在同团队写入之后，晚到写入先校验失败，再移除本卡数据；重加入也须重读资格。
        await this.#queue(account + ":" + name, async () => {
          current()
          if (this.options.identity.personalIdentity()?.workspaces.includes(name)) return
          const marker = join(parent, "revoked-" + name)
          await atomicAssetFile(marker, Buffer.from("revoked"), current)
          current()
          await rm(join(parent, name), { recursive: true, force: true })
          current()
          await rm(marker, { force: true })
        })
      }
  }
  async #directory(login: Login, workspace: string) {
    const parent = await this.#accountDirectory(login.accountId)
    this.#current(login, workspace)
    const marker = join(parent, "revoked-" + workspace)
    try {
      await lstat(marker)
      await rm(join(parent, workspace), { recursive: true, force: true })
      await rm(marker, { force: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
    return assetDirectory(parent, [workspace])
  }
  async #settings(login: Login, workspace: string): Promise<{ dir: string; data: Settings }> {
    const dir = await this.#directory(login, workspace)
    let data: Settings = { items: [] }
    try {
      const raw: unknown = JSON.parse(
        decodeAssetText(await readAssetFile(join(dir, "subscriptions.json"), 64 * 1024)),
      )
      if (!record(raw) || !Array.isArray(raw.items) || raw.items.length > 16)
        throw new AssetFileError("本机资产记录无效，未覆盖原件。")
      for (const item of raw.items) {
        if (
          !record(item) ||
          typeof item.assetId !== "string" ||
          !uuid.test(item.assetId) ||
          typeof item.versionId !== "string" ||
          !uuid.test(item.versionId) ||
          typeof item.enabled !== "boolean" ||
          !Number.isSafeInteger(item.revision) ||
          !Array.isArray(item.configuredSlots) ||
          !item.configuredSlots.every(
            (x) => typeof x === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(x),
          ) ||
          !(
            item.program === null ||
            (record(item.program) &&
              typeof item.program.path === "string" &&
              isAbsolute(item.program.path) &&
              ["dev", "ino", "size", "mtimeMs"].every(
                (k) => typeof (item.program as Record<string, unknown>)[k] === "number",
              ))
          )
        )
          throw new AssetFileError("本机资产记录无效，未覆盖原件。")
      }
      data = raw as unknown as Settings
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
    return { dir, data }
  }
  async #save(login: Login, workspace: string, dir: string, data: Settings) {
    await atomicAssetFile(join(dir, "subscriptions.json"), Buffer.from(JSON.stringify(data)), () =>
      this.#current(login, workspace),
    )
  }
  async #cache(login: Login, workspace: string, dir: string, version: A.TeamAssetVersion) {
    if (!isTeamAssetCandidate(version.candidate)) throw new AssetFileError("资产候选结构无效。")
    const report = scanTeamAsset(version.candidate)
    if (
      report.verdict !== "pass" ||
      report.contentDigest !== version.contentDigest ||
      version.scanReport.ruleSetVersion !== teamAssetRuleSetVersion
    )
      throw new AssetFileError("资产校验未通过或规则版本不一致，未启用。")
    const parent = await assetDirectory(dir, ["versions", version.assetId])
    const final = join(parent, version.versionId)
    try {
      const prior = await this.#version(dir, {
        assetId: version.assetId,
        versionId: version.versionId,
      } as Subscription)
      if (prior.contentDigest !== version.contentDigest)
        throw new AssetFileError("固定版缓存已变化，未复用。")
      return
    } catch (e) {
      if (
        !(
          e instanceof AssetFileError ||
          e instanceof SyntaxError ||
          (e as NodeJS.ErrnoException).code === "ENOENT"
        )
      )
        throw e
      this.#current(login, workspace)
      await rm(final, { recursive: true, force: true })
    }
    const stage = await assetDirectory(parent, ["stage-" + randomUUID()])
    try {
      const bundle = await assetDirectory(stage, ["bundle"])
      for (const file of version.candidate.skill?.files ?? []) {
        const parts = file.path.split("/")
        const target = await assetDirectory(bundle, parts.slice(0, -1))
        await atomicAssetFile(join(target, parts.at(-1)!), Buffer.from(file.text), () =>
          this.#current(login, workspace),
        )
      }
      await atomicAssetFile(join(stage, "version.json"), Buffer.from(JSON.stringify(version)), () =>
        this.#current(login, workspace),
      )
      this.#current(login, workspace)
      await rename(stage, final)
    } finally {
      await rm(stage, { force: true, recursive: true })
    }
  }
  async #version(dir: string, item: Subscription): Promise<A.TeamAssetVersion> {
    await checkAssetDirectory(dir, ["versions", item.assetId, item.versionId])
    const raw: unknown = JSON.parse(
      decodeAssetText(
        await readAssetFile(
          join(dir, "versions", item.assetId, item.versionId, "version.json"),
          4 * 1024 * 1024,
        ),
      ),
    )
    if (
      !record(raw) ||
      raw.assetId !== item.assetId ||
      raw.versionId !== item.versionId ||
      !isTeamAssetCandidate(raw.candidate)
    )
      throw new AssetFileError("本机固定版缓存校验失败。")
    const report = scanTeamAsset(raw.candidate)
    if (
      report.verdict !== "pass" ||
      report.ruleSetVersion !== teamAssetRuleSetVersion ||
      report.contentDigest !== raw.contentDigest
    )
      throw new AssetFileError("本机固定版缓存或当前规则校验失败。")
    for (const file of raw.candidate.skill?.files ?? []) {
      const parts = file.path.split("/")
      const parent = await checkAssetDirectory(dir, [
        "versions",
        item.assetId,
        item.versionId,
        "bundle",
        ...parts.slice(0, -1),
      ])
      const text = decodeAssetText(await readAssetFile(join(parent, parts.at(-1)!), 128 * 1024))
      if (assetSha256(text) !== file.sha256 || text !== file.text)
        throw new AssetFileError("本机技能文件已变化，未继续使用。")
    }
    return raw as unknown as A.TeamAssetVersion
  }
  async chooseSkill(workspace: string, declaredHosts: string[]) {
    return this.#guard<SkillSelection | null>(
      workspace,
      async (login) => {
        const path = await this.options.chooseDirectory()
        this.#current(login, workspace)
        if (!path) return { ok: true, value: null }
        const skill = await snapshotSkill(path),
          main = skill.files.find((f) => f.path === "SKILL.md")?.text ?? ""
        const get = (name: string) =>
          new RegExp("^" + name + ":\\s*(.+)$", "m")
            .exec(main)?.[1]
            ?.replace(/^(["'])(.*)\1$/, "$2") ?? ""
        const candidate: A.TeamAssetCandidate = {
          kind: "skill",
          key: get("name"),
          title: get("name"),
          description: get("description"),
          scope: { kind: "workspace", repositoryIds: [] },
          declaredHosts,
          skill,
          mcp: null,
        }
        if (!isTeamAssetCandidate(candidate))
          throw new AssetFileError(
            "SKILL.md 需有规范 name、description 与非空正文；请选择合规文本技能目录。",
          )
        const report = scanTeamAsset(candidate)
        if (report.verdict !== "pass")
          return {
            ok: false,
            error: {
              ...identityError("ASSET_SCAN_BLOCKED", "所选技能包未通过检查。").error,
              scanReport: report,
            },
          }
        this.#current(login, workspace)
        for (const [id, s] of this.#selections)
          if (Date.now() - s.created > 3600000) this.#selections.delete(id)
        while (this.#selections.size >= 8)
          this.#selections.delete(this.#selections.keys().next().value!)
        const id = randomUUID()
        this.#selections.set(id, { login, workspace, candidate, created: Date.now() })
        return {
          ok: true,
          value: {
            selectionId: id,
            key: candidate.key,
            description: candidate.description,
            files: skill.files,
            sizeBytes: skill.files.reduce((n, f) => n + Buffer.byteLength(f.text), 0),
            scanReport: report,
          },
        }
      },
      true,
    )
  }
  async saveProposal(workspace: string, input: AssetProposalInput) {
    return this.#guard<A.TeamAssetProposalDetail>(workspace, async (login) => {
      if (!record(input) || JSON.stringify(input).length > 128 * 1024)
        throw new AssetFileError("提议参数无效或过大。")
      let candidate: A.TeamAssetCandidate
      if (input.kind === "skill") {
        let fixed: A.TeamAssetCandidate
        if (input.selectionId) {
          const selection = this.#selections.get(input.selectionId)
          if (
            !selection ||
            selection.workspace !== workspace ||
            !this.#live(selection.login, workspace) ||
            Date.now() - selection.created > 3600000
          )
            throw new AssetFileError("技能选择已失效，请重新选择。")
          fixed = selection.candidate
        } else if (input.proposalId) {
          const saved = await this.#cloud(workspace, (c) =>
            c.readTeamAssetProposal(workspace, input.proposalId!, null),
          )
          if (!saved.ok) return saved
          fixed = saved.value.proposal.content.candidate
        } else if (input.targetAssetId && input.baseVersionId) {
          const saved = await this.#cloud(workspace, (c) =>
            c.readTeamAssetVersion(workspace, input.targetAssetId!, input.baseVersionId!),
          )
          if (!saved.ok) return saved
          fixed = saved.value.candidate
        } else throw new AssetFileError("请先选择本机技能目录。")
        if (fixed.kind !== "skill") throw new AssetFileError("固定素材不是技能包。")
        candidate = {
          ...fixed,
          title: input.title,
          description: input.description,
          scope: input.scope,
          declaredHosts: input.declaredHosts,
        }
      } else
        candidate = {
          kind: "mcp",
          key: input.key,
          title: input.title,
          description: input.description,
          scope: input.scope,
          declaredHosts: input.declaredHosts,
          skill: null,
          mcp: input.mcp,
        }
      if (!isTeamAssetCandidate(candidate))
        throw new AssetFileError("资产字段不符合当前格式，请检查说明与配置。")
      const report = scanTeamAsset(candidate)
      if (report.verdict !== "pass")
        return {
          ok: false,
          error: {
            ...identityError("ASSET_SCAN_BLOCKED", "提议未通过静态检查。").error,
            scanReport: report,
          },
        }
      const content: A.TeamAssetProposalContent = {
        intent: input.intent,
        targetAssetId: input.targetAssetId,
        baseVersionId: input.baseVersionId,
        expectedAssetRevision: input.expectedAssetRevision,
        candidate,
      }
      const result = input.proposalId
        ? await this.#cloud(workspace, (c) =>
            c.editTeamAssetProposal(workspace, input.proposalId!, {
              content,
              expectedRevision: input.expectedRevision!,
              requestId: input.requestId,
            }),
          )
        : await this.#cloud(workspace, (c) =>
            c.createTeamAssetProposal(workspace, {
              content,
              submit: input.submit,
              requestId: input.requestId,
            }),
          )
      this.#current(login, workspace)
      return result
    })
  }
  list = (w: string, q: A.TeamAssetQuery) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.listTeamAssets(w, q)))
  read = (w: string, a: string) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.readTeamAsset(w, a)))
  versions = (w: string, a: string, after: string | null) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.listTeamAssetVersions(w, a, after)))
  readVersion = (w: string, a: string, v: string) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.readTeamAssetVersion(w, a, v)))
  proposals = (
    w: string,
    view: "mine" | "review",
    status: A.TeamAssetProposal["status"] | null,
    after: string | null,
  ) => this.#guard(w, () => this.#cloud(w, (c) => c.listTeamAssetProposals(w, view, status, after)))
  readProposal = (w: string, p: string, after: string | null) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.readTeamAssetProposal(w, p, after)))
  submit = (w: string, p: string, r: A.TeamAssetProposalActionRequest) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.submitTeamAssetProposal(w, p, r)))
  withdrawProposal = (w: string, p: string, r: A.TeamAssetProposalActionRequest) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.withdrawTeamAssetProposal(w, p, r)))
  review = (w: string, p: string, r: A.TeamAssetProposalReviewRequest) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.reviewTeamAssetProposal(w, p, r)))
  withdraw = (w: string, a: string, r: A.TeamAssetWithdrawRequest) =>
    this.#guard(w, () => this.#cloud(w, (c) => c.withdrawTeamAsset(w, a, r)))
  /** 返回本机准备事实；每次重读现态资格/下架，绝不以缓存存在证明Agent加载。 */
  async localStatus(workspace: string) {
    return this.#guard<LocalAssetStatus[]>(
      workspace,
      async (login) => {
        const { dir, data } = await this.#serial(login, workspace, () =>
          this.#settings(login, workspace),
        )
        if (!data.items.length) return { ok: true, value: [] }
        const resolved = await this.#cloud(workspace, (c) =>
          c.resolveTeamAssets(workspace, {
            selections: data.items.map((s) => ({ assetId: s.assetId, versionId: s.versionId })),
            repositoryIds: [],
            ruleSetVersion: teamAssetRuleSetVersion,
          }),
        )
        const statuses: LocalAssetStatus[] = []
        for (const item of data.items) {
          let v: A.TeamAssetVersion
          try {
            v = await this.#version(dir, item)
          } catch {
            statuses.push({
              ...this.#status(item, null),
              state: "unavailable",
              message: "本机固定版不可读，请重新启用。",
            })
            continue
          }
          const match = resolved.ok
            ? resolved.value.items.find(
                (x) => x.assetId === item.assetId && x.versionId === item.versionId,
              )
            : undefined
          const status = this.#status(item, v)
          if (v.candidate.mcp?.secretSlots.length && item.configuredSlots.length) {
            try {
              if (!this.options.secure.isAvailable()) throw new Error()
              const encrypted = await readAssetFile(
                join(dir, "credentials", item.assetId, item.versionId + ".bin"),
                32 * 1024,
              )
              credentials(
                this.options.secure.decrypt(encrypted),
                v.candidate.mcp.secretSlots.map((s) => s.key),
              )
            } catch {
              status.configuredSlots = []
              status.missingSlots = v.candidate.mcp.secretSlots.map((s) => s.key)
              if (item.enabled) {
                status.state = "configuration_required"
                status.message = "本机凭据文件或安全存储不可用，请重新导入。"
              }
            }
          }
          if (
            !resolved.ok ||
            !match ||
            ["withdrawn", "version_unavailable", "scan_blocked"].includes(match.status)
          ) {
            status.state = match?.status === "withdrawn" ? "withdrawn" : "unavailable"
            status.message =
              match?.status === "withdrawn"
                ? "管理员已下架，后续不再使用。"
                : "暂时无法确认版本资格，本机保留选择。"
          }
          status.hasUpdate = Boolean(
            match?.currentVersionId && match.currentVersionId !== item.versionId,
          )
          if (item.program && !["withdrawn", "unavailable", "disabled"].includes(status.state)) {
            try {
              const info = await lstat(item.program.path)
              if (
                info.isSymbolicLink() ||
                !info.isFile() ||
                info.dev !== item.program.dev ||
                info.ino !== item.program.ino ||
                info.size !== item.program.size ||
                info.mtimeMs !== item.program.mtimeMs
              )
                throw new Error()
              await access(item.program.path, constants.X_OK)
            } catch {
              status.programConfirmed = false
              status.state = "configuration_required"
              status.message = "本机程序已变化，请重新选择并确认。"
            }
          }
          statuses.push(status)
        }
        return { ok: true, value: statuses }
      },
      true,
    )
  }
  #status(item: Subscription, v: A.TeamAssetVersion | null): LocalAssetStatus {
    const missing =
      v?.candidate.mcp?.secretSlots
        .filter((s) => !item.configuredSlots.includes(s.key))
        .map((s) => s.key) ?? []
    const needsProgram = v?.candidate.mcp?.transport === "stdio" && !item.program
    return {
      assetId: item.assetId,
      versionId: item.versionId,
      enabled: item.enabled,
      revision: item.revision,
      state: !item.enabled
        ? "disabled"
        : missing.length || needsProgram
          ? "configuration_required"
          : "prepared",
      message: !item.enabled
        ? "本机已停用。"
        : missing.length || needsProgram
          ? "请完成本机凭据或程序配置。"
          : "本机已准备，下次发送时按会话能力使用。",
      configuredSlots: item.configuredSlots,
      missingSlots: missing,
      programConfirmed: Boolean(item.program),
      hasUpdate: false,
    }
  }
  /** 只有显式启用/更新才下载固定版；配置动作的秘密与真实路径永不返回页面。 */
  async localAction(workspace: string, asset: string, versionId: string, action: AssetLocalAction) {
    return this.#guard<LocalAssetStatus | null>(
      workspace,
      async (login) => {
        if (!uuid.test(asset) || !uuid.test(versionId)) throw new AssetFileError("资产标识无效。")
        if (action === "enable") {
          const result = await this.#cloud(workspace, (c) =>
            c.readTeamAssetVersion(workspace, asset, versionId),
          )
          if (!result.ok) return result
          const resolved = await this.#cloud(workspace, (c) =>
            c.resolveTeamAssets(workspace, {
              selections: [{ assetId: asset, versionId }],
              repositoryIds: result.value.candidate.scope.repositoryIds,
              ruleSetVersion: teamAssetRuleSetVersion,
            }),
          )
          if (!resolved.ok) return resolved
          if (resolved.value.items[0]?.status !== "ready")
            throw new AssetFileError("资产已下架、规则不一致或当前不可启用。")
          return this.#serial(login, workspace, async () => {
            const { dir, data } = await this.#settings(login, workspace)
            if (data.items.length >= 16 && !data.items.some((x) => x.assetId === asset))
              throw new AssetFileError("每个团队最多订阅16个资产。")
            await this.#cache(login, workspace, dir, result.value)
            const old = data.items.find((x) => x.assetId === asset),
              same = old?.versionId === versionId
            const item: Subscription = {
              assetId: asset,
              versionId,
              enabled: true,
              revision: (old?.revision ?? 0) + 1,
              configuredSlots: same ? old.configuredSlots : [],
              program: same ? old.program : null,
            }
            data.items = data.items.filter((x) => x.assetId !== asset)
            data.items.push(item)
            await this.#save(login, workspace, dir, data)
            return { ok: true as const, value: this.#status(item, result.value) }
          })
        }
        let chosen: string | null = null
        if (action === "import_credentials" || action === "choose_program") {
          chosen = await this.options.chooseFile(
            action === "import_credentials" ? "credentials" : "program",
          )
          this.#current(login, workspace)
          if (!chosen) return { ok: true, value: null }
        }
        return this.#serial(login, workspace, async () => {
          const { dir, data } = await this.#settings(login, workspace),
            item = data.items.find((x) => x.assetId === asset && x.versionId === versionId)
          if (!item) throw new AssetFileError("请先启用当前固定版本。")
          const v = await this.#version(dir, item),
            template = v.candidate.mcp
          if (action === "disable") item.enabled = false
          else if (action === "choose_program") {
            if (template?.transport !== "stdio" || !chosen)
              throw new AssetFileError("当前资产无需本机程序配置。")
            const info = await lstat(chosen),
              name = basename(chosen).replace(/\.exe$/i, "")
            if (
              !isAbsolute(chosen) ||
              !info.isFile() ||
              info.isSymbolicLink() ||
              info.nlink !== 1 ||
              /\.(cmd|bat|ps1)$/i.test(chosen) ||
              name.toLowerCase() !== template.executableLabel?.replace(/\.exe$/i, "").toLowerCase()
            )
              throw new AssetFileError(
                "请选择模板指定的预装程序直接入口，不能使用链接、脚本或其他程序。",
              )
            await access(chosen, constants.X_OK)
            // 预装入口须是系统可执行文件；同名shebang脚本仍会启动解释器，不能借文件名绕过限制。
            const { open } = await import("node:fs/promises"),
              handle = await open(chosen, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
            try {
              const header = Buffer.alloc(4)
              await handle.read(header, 0, 4, 0)
              if (
                ![
                  "cffaedfe",
                  "cefaedfe",
                  "feedface",
                  "feedfacf",
                  "cafebabe",
                  "bebafeca",
                  "7f454c46",
                ].includes(header.toString("hex")) &&
                header.subarray(0, 2).toString() !== "MZ"
              )
                throw new AssetFileError("不支持脚本或解释器入口，请选择已安装的原生程序。")
            } finally {
              await handle.close()
            }
            if (!(await this.options.confirmProgram(chosen, template)))
              return { ok: true as const, value: null }
            const after = await lstat(chosen)
            if (
              after.dev !== info.dev ||
              after.ino !== info.ino ||
              after.size !== info.size ||
              after.mtimeMs !== info.mtimeMs ||
              after.isSymbolicLink()
            )
              throw new AssetFileError("确认期间程序已变化。")
            item.program = {
              path: chosen,
              dev: info.dev,
              ino: info.ino,
              size: info.size,
              mtimeMs: info.mtimeMs,
            }
          } else {
            const secrets = await assetDirectory(dir, ["credentials", asset])
            const target = join(secrets, versionId + ".bin")
            if (action === "clear_credentials") {
              this.#current(login, workspace)
              await rm(target, { force: true })
              item.configuredSlots = []
            } else if (action === "import_credentials") {
              if (!template || !chosen || !template.secretSlots.length)
                throw new AssetFileError("当前模板没有需要填写的凭据槽。")
              if (!this.options.secure.isAvailable())
                throw new AssetFileError("本机安全存储不可用，未保存；不会以明文代替。")
              const bytes = await readAssetFile(chosen, 16 * 1024)
              try {
                const keys = template.secretSlots.map((s) => s.key),
                  raw = credentials(decodeAssetText(bytes), keys)
                const encrypted = this.options.secure.encrypt(JSON.stringify(raw))
                await atomicAssetFile(target, encrypted, () => this.#current(login, workspace))
                item.configuredSlots = keys
              } finally {
                bytes.fill(0)
              }
            } else throw new AssetFileError("不支持的本机资产操作。")
          }
          item.revision++
          await this.#save(login, workspace, dir, data)
          return { ok: true as const, value: this.#status(item, v) }
        })
      },
      true,
    )
  }
  /**
   * 共同发送前固定本轮：本机订阅 → 实际cwd仓库匹配 → 服务现态 → 当前规则/密文/入口复核。
   * 没有启用项直接返回，不发额外云请求；失败返回空团队集合，不能继续沿用旧MCP。
   */
  async activate(
    workspace: string,
    repositories: () => Promise<string[]>,
  ): Promise<TeamAssetActivation> {
    const empty = (): TeamAssetActivation => ({
      selected: false,
      skills: [],
      servers: [],
      states: [],
      repositoryIds: [],
    })
    const result = await this.#guard(workspace, async (login) =>
      this.#serial(login, workspace, async () => {
        const { dir, data } = await this.#settings(login, workspace),
          items = data.items.filter((i) => i.enabled)
        if (!items.length) return { ok: true as const, value: empty() }
        const output = empty()
        output.selected = true
        const versions = new Map<string, A.TeamAssetVersion>()
        for (const item of items) {
          try {
            versions.set(item.assetId, await this.#version(dir, item))
          } catch {
            output.states.push({
              assetId: item.assetId,
              versionId: item.versionId,
              title: "团队资产",
              kind: "skill",
              stage: "unavailable",
              message: "本机固定版校验失败，本轮未启用。",
            })
          }
        }
        const unavailable = (v: A.TeamAssetVersion, message: string): TeamAssetUseState => ({
          assetId: v.assetId,
          versionId: v.versionId,
          title: v.candidate.title,
          kind: v.candidate.kind,
          stage: "unavailable",
          message,
        })
        try {
          const fresh = await this.options.identity.refreshIdentity()
          if (!fresh.ok) throw new Error()
          this.#current(login, workspace)
          output.repositoryIds = await repositories()
          this.#current(login, workspace)
          const resolved = await this.#cloud(workspace, (c) =>
            c.resolveTeamAssets(workspace, {
              selections: items.map((i) => ({ assetId: i.assetId, versionId: i.versionId })),
              repositoryIds: output.repositoryIds,
              ruleSetVersion: teamAssetRuleSetVersion,
            }),
          )
          if (!resolved.ok) throw new Error()
          for (const item of items) {
            const v = versions.get(item.assetId)
            if (!v) continue
            const status = resolved.value.items.find(
              (r) => r.assetId === item.assetId && r.versionId === item.versionId,
            )?.status
            if (status !== "ready") {
              output.states.push(
                unavailable(
                  v,
                  status === "withdrawn"
                    ? "已下架，本轮停止使用。"
                    : status === "not_applicable"
                      ? "不适用于当前实际工作目录。"
                      : "无法确认固定版本资格，本轮未启用。",
                ),
              )
              continue
            }
            if (v.candidate.kind === "skill") {
              output.skills.push(v)
              continue
            }
            const template = v.candidate.mcp!
            try {
              let values: Record<string, string> = {}
              if (template.secretSlots.length) {
                if (!this.options.secure.isAvailable()) throw new Error()
                values = credentials(
                  this.options.secure.decrypt(
                    await readAssetFile(
                      join(dir, "credentials", item.assetId, item.versionId + ".bin"),
                      32 * 1024,
                    ),
                  ),
                  template.secretSlots.map((s) => s.key),
                )
              }
              const named = (rows: A.AssetNamedValue[]) =>
                rows.map((x) => ({
                  name: x.name,
                  value: x.binding.kind === "literal" ? x.binding.value : values[x.binding.value],
                }))
              const name = "team-" + item.assetId
              if (template.transport === "http")
                output.servers = [
                  ...output.servers,
                  { name, type: "http", url: template.url!, headers: named(template.headers) },
                ]
              else {
                const program = item.program
                if (!program) throw new Error()
                const info = await lstat(program.path)
                if (
                  info.isSymbolicLink() ||
                  !info.isFile() ||
                  info.nlink !== 1 ||
                  info.dev !== program.dev ||
                  info.ino !== program.ino ||
                  info.size !== program.size ||
                  info.mtimeMs !== program.mtimeMs
                )
                  throw new Error()
                await access(program.path, constants.X_OK)
                output.servers = [
                  ...output.servers,
                  {
                    name,
                    command: program.path,
                    args: [...template.args],
                    env: named(template.env),
                  },
                ]
              }
              output.states.push({
                ...unavailable(v, "配置正在准备，连接尚未确认。"),
                stage: "configuration_delivered",
              })
            } catch {
              output.states.push(unavailable(v, "本机凭据或预装入口不可用，本轮未启用。"))
            }
          }
        } catch {
          for (const v of versions.values())
            output.states.push(unavailable(v, "团队资格、服务或实际仓库暂不可确认，本轮未启用。"))
          output.skills = []
          output.servers = []
        }
        this.#current(login, workspace)
        return { ok: true as const, value: output }
      }),
    )
    if (!result.ok) throw new AssetFileError("无法确认团队资产；未发送，请重试或检查团队资格。")
    return result.value
  }
  /** 活动轮次仅读其固定快照；当前发布现态每次复核，下架后拒绝新的正文读取。 */
  async readableSkills(
    workspace: string,
    versions: A.TeamAssetVersion[],
    repositoryIds: string[],
  ): Promise<A.TeamAssetVersion[]> {
    if (!versions.length) return []
    const result = await this.#guard(workspace, async (login) => {
      const resolved = await this.#cloud(workspace, (c) =>
        c.resolveTeamAssets(workspace, {
          selections: versions.map((v) => ({ assetId: v.assetId, versionId: v.versionId })),
          repositoryIds,
          ruleSetVersion: teamAssetRuleSetVersion,
        }),
      )
      if (!resolved.ok) return resolved
      const dir = await this.#directory(login, workspace),
        ready: A.TeamAssetVersion[] = []
      for (const v of versions)
        if (
          resolved.value.items.some(
            (r) => r.assetId === v.assetId && r.versionId === v.versionId && r.status === "ready",
          )
        )
          ready.push(
            await this.#version(dir, {
              assetId: v.assetId,
              versionId: v.versionId,
            } as Subscription),
          )
      return { ok: true as const, value: ready }
    })
    if (!result.ok) throw new AssetFileError("无法确认当前技能资格。")
    return result.value
  }
  dispose() {
    this.#disposed = true
    this.#selections.clear()
    this.#unsubscribe()
  }
}
