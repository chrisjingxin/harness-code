/**
 * 【功能定义】Web 个人工作台账号认证与模型凭据适配服务：
 * - 实现 `PersonalAuthPort`（前端登录面板与状态机）、`LocalIdentityProvider`（后端作用域鉴权）与 `ModelAuthProvider`（按账号注入 Harness 模型环境）；
 * - 支持两种认证源：连接企业协作后端（`serviceOrigin` 代理登录 Cookie/CSRF）或独立企业开发账号文件模式。
 */
import { createHash } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  localError,
  localOk,
  type LocalIdentityProvider,
  type LocalIdentitySnapshot,
  type LocalResult,
  type ModelAuthProvider,
  type PersonalAccountProfile,
  type PersonalAuthPort,
  type PersonalAuthState,
} from "@workbench/local-core/contracts"

const BUILTIN_ENTERPRISE_USERS: readonly PersonalAccountProfile[] = [
  {
    id: "11111111111111111111111111111111",
    userNo: "dev01",
    userName: "研发工程师 01",
    photo: "",
    orgId: "00000000000000000000000000000001",
    orgNo: "rd-core",
    orgName: "核心研发组",
    orgPathName: "企业研发 / 核心研发组",
  },
  {
    id: "22222222222222222222222222222222",
    userNo: "dev02",
    userName: "架构师 02",
    photo: "",
    orgId: "00000000000000000000000000000001",
    orgNo: "rd-core",
    orgName: "核心研发组",
    orgPathName: "企业研发 / 核心研发组",
  },
]

const USER_NO_PATTERN = /^[A-Za-z0-9._-]{2,64}$/
const MODEL_ENV_PREFIXES = ["HARNESS_", "OPENAI_", "ANTHROPIC_", "WORKBENCH_MODEL_"] as const

type PersistedWebAuth = {
  version: 1
  activeUser: PersonalAccountProfile | null
}

function deterministicAccountId(userNo: string): string {
  return createHash("sha256").update(`workbench-web:${userNo}`).digest("hex").slice(0, 32)
}

/** 未配置企业后端 `WORKBENCH_SERVICE_ORIGIN` 时自动生效的纯本地默认用户（满足 32 位十六进制账号存储约束）。 */
export const DEFAULT_LOCAL_WEB_USER: PersonalAccountProfile = {
  id: deterministicAccountId("local"),
  userNo: "local",
  userName: "本机用户",
  photo: "",
}

function normalizeProfile(raw: Record<string, unknown>): PersonalAccountProfile | null {
  const id = typeof raw.id === "string" ? raw.id : null
  const userNo = typeof raw.userNo === "string" ? raw.userNo : null
  const userName = typeof raw.userName === "string" ? raw.userName : userNo
  if (!id || !userNo || !userName) return null
  return {
    id,
    userNo,
    userName,
    photo: typeof raw.photo === "string" ? raw.photo : "",
    ...(typeof raw.orgId === "string" ? { orgId: raw.orgId } : {}),
    ...(typeof raw.orgNo === "string" ? { orgNo: raw.orgNo } : {}),
    ...(typeof raw.orgName === "string" ? { orgName: raw.orgName } : {}),
    ...(typeof raw.orgPathName === "string" ? { orgPathName: raw.orgPathName } : {}),
  }
}

export type WebPersonalAuthOptions = {
  readonly dataDir: string
  readonly serviceOrigin?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export class WebPersonalAuthService implements PersonalAuthPort, LocalIdentityProvider, ModelAuthProvider {
  readonly #authFilePath: string
  readonly #serviceOrigin: string | null
  readonly #env: Readonly<Record<string, string | undefined>>
  readonly #authListeners = new Set<(state: PersonalAuthState) => void>()
  readonly #identityListeners = new Set<() => void>()
  readonly #remoteCookies = new Map<string, string>()

  #state: PersonalAuthState = { status: "signedOut" }
  #generation = 0
  #ready = false

  constructor(options: WebPersonalAuthOptions) {
    this.#authFilePath = join(options.dataDir, "web-auth.json")
    this.#serviceOrigin = options.serviceOrigin?.trim().replace(/\/+$/, "") || null
    this.#env = options.env ?? process.env
  }

  async init(): Promise<void> {
    if (this.#ready) return
    this.#ready = true
    if (this.#serviceOrigin) {
      await this.refreshIdentity().catch(() => {})
      return
    }
    let resolvedUser: PersonalAccountProfile = DEFAULT_LOCAL_WEB_USER
    try {
      const raw = await readFile(this.#authFilePath, "utf8")
      const parsed = JSON.parse(raw) as Partial<PersistedWebAuth>
      const profile = parsed.activeUser && typeof parsed.activeUser === "object"
        ? normalizeProfile(parsed.activeUser as unknown as Record<string, unknown>)
        : null
      if (profile && /^[0-9a-f]{32}$/.test(profile.id)) {
        resolvedUser = profile
      }
    } catch {
      // 纯本地单机模式首次启动无需人工登录，直接使用固定本机默认身份进入工作台。
    }
    this.#setState({ status: "signedIn", user: resolvedUser, standaloneLocal: true }, true)
  }

  personalIdentity(): LocalIdentitySnapshot | null {
    if (this.#state.status !== "signedIn") return null
    return {
      generation: this.#generation,
      accountId: this.#state.user.id,
      workspaces: [],
      offline: false,
    }
  }

  onStateChanged(listener: ((state: PersonalAuthState) => void) | (() => void)): () => void {
    const wrapped = listener as (state: PersonalAuthState) => void
    const idleListener = listener as () => void
    this.#authListeners.add(wrapped)
    this.#identityListeners.add(idleListener)
    return () => {
      this.#authListeners.delete(wrapped)
      this.#identityListeners.delete(idleListener)
    }
  }

  async getState(): Promise<LocalResult<PersonalAuthState>> {
    await this.init()
    return localOk(this.#state)
  }

  async refreshIdentity(): Promise<LocalResult<PersonalAccountProfile>> {
    if (this.#serviceOrigin) {
      const res = await this.#remoteFetch<{ user?: Record<string, unknown> }>("GET", "/api/v1/auth/me")
      if (!res.ok) {
        if (res.error.code === "AUTHENTICATION_REQUIRED") {
          this.#setState({ status: "signedOut", reason: "expired" }, true)
        }
        return res
      }
      const user = res.value.user ? normalizeProfile(res.value.user) : null
      if (!user) {
        this.#setState({ status: "signedOut" }, true)
        return localError("AUTHENTICATION_REQUIRED", "登录会话无效，请重新登录。")
      }
      this.#setState({ status: "signedIn", user }, this.#state.status !== "signedIn" || this.#state.user.id !== user.id)
      return localOk(user)
    }

    await this.init()
    if (this.#state.status !== "signedIn") {
      return localError("AUTHENTICATION_REQUIRED", "当前未登录企业个人账号。")
    }
    return localOk(this.#state.user)
  }

  async listDemoUsers(): Promise<LocalResult<{ readonly users: readonly PersonalAccountProfile[] }>> {
    if (this.#serviceOrigin) {
      const res = await this.#remoteFetch<{ users?: readonly Record<string, unknown>[] }>("GET", "/api/v1/auth/demo-users")
      if (!res.ok) return res
      const users = (res.value.users ?? [])
        .map(item => normalizeProfile(item))
        .filter((item): item is PersonalAccountProfile => item !== null)
      return localOk({ users })
    }
    return localOk({ users: BUILTIN_ENTERPRISE_USERS })
  }

  async signIn(userNo: string): Promise<LocalResult<PersonalAccountProfile>> {
    const trimmed = userNo.trim()
    if (!USER_NO_PATTERN.test(trimmed)) {
      return localError("INVALID_REQUEST", "账号工号格式无效（需 2~64 位字母、数字或 ._-）。")
    }

    if (this.#serviceOrigin) {
      const csrf = await this.#remoteFetch<{ csrfToken?: string }>("GET", "/api/v1/auth/csrf")
      if (!csrf.ok) return csrf
      const login = await this.#remoteFetch<{ user?: Record<string, unknown> }>(
        "POST",
        "/api/v1/auth/demo-login",
        { userNo: trimmed },
        csrf.value.csrfToken,
      )
      if (!login.ok) return login
      const user = login.value.user ? normalizeProfile(login.value.user) : null
      if (!user) return localError("INTERNAL_ERROR", "服务端未返回有效用户信息。")
      this.#setState({ status: "signedIn", user }, true)
      return localOk(user)
    }

    const matched = BUILTIN_ENTERPRISE_USERS.find(item => item.userNo === trimmed)
    const user: PersonalAccountProfile = trimmed === DEFAULT_LOCAL_WEB_USER.userNo
      ? DEFAULT_LOCAL_WEB_USER
      : matched ?? {
          id: deterministicAccountId(trimmed),
          userNo: trimmed,
          userName: trimmed,
          photo: "",
          orgId: "00000000000000000000000000000001",
          orgNo: "enterprise",
          orgName: "企业个人工作台",
        }
    this.#setState({ status: "signedIn", user, standaloneLocal: true }, true)
    await this.#persistStandaloneUser(user)
    return localOk(user)
  }

  async signOut(): Promise<LocalResult<null>> {
    if (this.#serviceOrigin) {
      const csrf = await this.#remoteFetch<{ csrfToken?: string }>("GET", "/api/v1/auth/csrf").catch(() => null)
      await this.#remoteFetch("POST", "/api/v1/auth/logout", {}, csrf && csrf.ok ? csrf.value.csrfToken : undefined).catch(() => {})
      this.#remoteCookies.clear()
      this.#setState({ status: "signedOut" }, true)
      return localOk(null)
    }

    await this.#persistStandaloneUser(null)
    this.#setState({ status: "signedIn", user: DEFAULT_LOCAL_WEB_USER, standaloneLocal: true }, true)
    return localOk(null)
  }

  resolveAgentEnv(accountId: string): Readonly<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const [key, val] of Object.entries(this.#env)) {
      if (typeof val !== "string" || !val) continue
      if (MODEL_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) {
        out[key] = val
      }
    }
    if (this.#state.status === "signedIn" && this.#state.user.id === accountId) {
      out.WORKBENCH_ACCOUNT_ID = this.#state.user.id
      out.WORKBENCH_USER_NO = this.#state.user.userNo
      if (this.#serviceOrigin) {
        out.WORKBENCH_SERVICE_ORIGIN = this.#serviceOrigin
      }
    }
    return out
  }

  #setState(next: PersonalAuthState, bumpGeneration: boolean): void {
    this.#state = next
    if (bumpGeneration) {
      this.#generation += 1
    }
    for (const listener of [...this.#authListeners]) {
      try { listener(next) } catch { /* ignore listener failure */ }
    }
    if (bumpGeneration) {
      for (const listener of [...this.#identityListeners]) {
        try { listener() } catch { /* ignore listener failure */ }
      }
    }
  }

  async #persistStandaloneUser(user: PersonalAccountProfile | null): Promise<void> {
    const dir = dirname(this.#authFilePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.#authFilePath}.${process.pid}.tmp`
    try {
      const payload: PersistedWebAuth = { version: 1, activeUser: user }
      await writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx", flush: true })
      await rename(tmp, this.#authFilePath)
    } finally {
      await rm(tmp, { force: true }).catch(() => {})
    }
  }

  async #remoteFetch<T>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    csrfToken?: string,
  ): Promise<LocalResult<T>> {
    const origin = this.#serviceOrigin
    if (!origin) return localError("SERVICE_UNAVAILABLE", "未配置企业服务端地址。")
    const cookieHeader = [...this.#remoteCookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
    try {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          ...(cookieHeader ? { cookie: cookieHeader } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
          ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      const setCookies = response.headers.getSetCookie?.() ?? []
      for (const line of setCookies) {
        const pair = line.split(";")[0]?.trim()
        if (!pair) continue
        const eq = pair.indexOf("=")
        if (eq > 0) {
          this.#remoteCookies.set(pair.slice(0, eq), pair.slice(eq + 1))
        }
      }
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null
      if (!response.ok) {
        const msg = typeof payload?.message === "string" ? payload.message : `认证服务返回状态 ${response.status}`
        if (response.status === 401) return localError("AUTHENTICATION_REQUIRED", msg)
        if (response.status === 403) return localError("DEMO_LOGIN_REJECTED", msg)
        return localError("SERVICE_UNAVAILABLE", msg)
      }
      return localOk((payload ?? {}) as T)
    } catch (error) {
      const msg = error instanceof Error ? error.message : "无法连接到企业认证服务。"
      return localError("SERVICE_UNAVAILABLE", msg)
    }
  }
}
