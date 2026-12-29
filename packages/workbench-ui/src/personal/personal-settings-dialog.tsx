/**
 * 【功能定义】个人工作台居中设置弹窗：
 * 提供左侧分类导航与 5 个只读运行态面板（模型 Models、MCP、Skills、Agents、运行状态 Status），
 * 保留 `AgentPreflightCard` 预检卡片，支持刷新按钮、搜索过滤与 Esc 关闭；非纯本地免登模式下附加「账号」分类。
 * 【协作边界】仅通过 `LocalExecutionHost.inspectRuntime` 只读拉取脱敏快照，不支持运行时未提供的伪只写控件。
 */
import {
  IconActivity,
  IconAlertTriangle,
  IconBox,
  IconCpu,
  IconPlugConnected,
  IconRefresh,
  IconRobot,
  IconSearch,
  IconSparkles,
  IconUser,
} from "@tabler/icons-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import type { KeyboardEvent, ReactElement } from "react"
import type { AcpAgentInfo } from "@workbench/acp-runtime/types"
import type {
  LocalExecutionHost,
  LocalExecutionScope,
  PersonalAuthPort,
  RuntimeInspectionSnapshot,
} from "@workbench/local-core/contracts"
import { AgentPreflightCard } from "../session/index.js"
import { PersonalAuthPanel } from "./personal-auth-panel.js"
import type { usePersonalAuth } from "./use-personal-auth.js"

export type SettingsTabId = "models" | "mcp" | "skills" | "agents" | "status" | "account"

export interface PersonalSettingsDialogProps {
  readonly open: boolean
  readonly standaloneLocal: boolean
  readonly auth: PersonalAuthPort
  readonly authControls: ReturnType<typeof usePersonalAuth>
  readonly localExecution: LocalExecutionHost
  readonly executionScope: LocalExecutionScope | null
  readonly preflightProviders?: readonly AcpAgentInfo[]
  readonly checkingProviders: boolean
  readonly onRefreshProviders: () => void
  readonly onClose: () => void
}

interface NavItem {
  readonly id: SettingsTabId
  readonly label: string
  readonly badge?: string | number
  readonly icon: ReactElement
}

function formatContextWindow(tokens: number | null | undefined): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
  return String(tokens)
}

export function PersonalSettingsDialog({
  open,
  standaloneLocal,
  auth,
  authControls,
  localExecution,
  executionScope,
  preflightProviders,
  checkingProviders,
  onRefreshProviders,
  onClose,
}: PersonalSettingsDialogProps): ReactElement {
  const [activeTab, setActiveTab] = useState<SettingsTabId>("models")
  const [query, setQuery] = useState("")
  const [loading, setLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<RuntimeInspectionSnapshot | null>(null)

  useEffect(() => {
    if (standaloneLocal && activeTab === "account") {
      setActiveTab("models")
    }
  }, [standaloneLocal, activeTab])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [open, onClose])

  const loadSnapshot = useCallback(async () => {
    if (!localExecution.inspectRuntime) {
      setSnapshot(null)
      setErrorMessage(null)
      return
    }
    setLoading(true)
    setErrorMessage(null)
    try {
      const res = await localExecution.inspectRuntime(executionScope)
      if (!res.ok) {
        setErrorMessage(res.error.message)
        return
      }
      setSnapshot(res.value)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "读取运行态快照失败。")
    } finally {
      setLoading(false)
    }
  }, [localExecution, executionScope])

  useEffect(() => {
    if (!open) return
    void loadSnapshot()
  }, [open, loadSnapshot])

  const handleRefresh = useCallback(() => {
    onRefreshProviders()
    void loadSnapshot()
  }, [onRefreshProviders, loadSnapshot])

  const navItems = useMemo<readonly NavItem[]>(() => {
    const items: NavItem[] = [
      {
        id: "models",
        label: "模型",
        badge: snapshot ? snapshot.models.profiles.length : undefined,
        icon: <IconCpu size={16} aria-hidden="true" />,
      },
      {
        id: "mcp",
        label: "MCP",
        badge: snapshot ? snapshot.mcp.servers.length : undefined,
        icon: <IconPlugConnected size={16} aria-hidden="true" />,
      },
      {
        id: "skills",
        label: "Skills",
        badge: snapshot ? snapshot.skills.skills.length : undefined,
        icon: <IconSparkles size={16} aria-hidden="true" />,
      },
      {
        id: "agents",
        label: "Agents",
        badge: snapshot ? snapshot.agents.agents.length : undefined,
        icon: <IconRobot size={16} aria-hidden="true" />,
      },
      {
        id: "status",
        label: "运行状态",
        icon: <IconActivity size={16} aria-hidden="true" />,
      },
    ]
    if (!standaloneLocal) {
      items.push({
        id: "account",
        label: "账号",
        icon: <IconUser size={16} aria-hidden="true" />,
      })
    }
    return items
  }, [snapshot, standaloneLocal])

  const onNavKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return
    event.preventDefault()
    const idx = navItems.findIndex(item => item.id === activeTab)
    if (idx < 0) return
    const nextIdx =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? navItems.length - 1
          : (idx + (event.key === "ArrowDown" ? 1 : -1) + navItems.length) % navItems.length
    const next = navItems[nextIdx]
    if (next) {
      setActiveTab(next.id)
      setQuery("")
    }
  }

  const normalizedQuery = query.trim().toLowerCase()
  const showSearch = activeTab === "models" || activeTab === "mcp" || activeTab === "skills" || activeTab === "agents"

  const filteredModels = useMemo(() => {
    const list = snapshot?.models.profiles ?? []
    if (!normalizedQuery) return list
    return list.filter(p =>
      `${p.id} ${p.label} ${p.provider} ${p.model}`.toLowerCase().includes(normalizedQuery),
    )
  }, [snapshot?.models.profiles, normalizedQuery])

  const filteredMcp = useMemo(() => {
    const list = snapshot?.mcp.servers ?? []
    if (!normalizedQuery) return list
    return list.filter(s =>
      `${s.name} ${s.transport ?? ""} ${s.status} ${s.toolNames.join(" ")}`.toLowerCase().includes(normalizedQuery),
    )
  }, [snapshot?.mcp.servers, normalizedQuery])

  const filteredSkills = useMemo(() => {
    const list = snapshot?.skills.skills ?? []
    if (!normalizedQuery) return list
    return list.filter(s =>
      `${s.id} ${s.name} ${s.description} ${s.source}`.toLowerCase().includes(normalizedQuery),
    )
  }, [snapshot?.skills.skills, normalizedQuery])

  const filteredAgents = useMemo(() => {
    const list = snapshot?.agents.agents ?? []
    if (!normalizedQuery) return list
    return list.filter(a =>
      `${a.id} ${a.name} ${a.description} ${a.source} ${a.modelProfileId ?? ""}`.toLowerCase().includes(normalizedQuery),
    )
  }, [snapshot?.agents.agents, normalizedQuery])

  const activeNav = navItems.find(item => item.id === activeTab) ?? navItems[0]!

  return (
    <div className="wb-runtime-settings">
      <nav
        className="wb-runtime-settings-nav"
        role="tablist"
        aria-orientation="vertical"
        aria-label="设置分类"
        onKeyDown={onNavKeyDown}
      >
        <div className="wb-runtime-settings-nav-title">工作台设置</div>
        {navItems.map(item => {
          const selected = item.id === activeTab
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`wb-settings-tab-${item.id}`}
              aria-controls={`wb-settings-panel-${item.id}`}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className={`wb-runtime-settings-tab${selected ? " is-active" : ""}`}
              onClick={() => {
                setActiveTab(item.id)
                setQuery("")
              }}
            >
              <span className="wb-runtime-settings-tab-icon">{item.icon}</span>
              <span className="wb-runtime-settings-tab-label">{item.label}</span>
              {item.badge !== undefined ? (
                <span className="wb-runtime-settings-tab-badge">{item.badge}</span>
              ) : null}
            </button>
          )
        })}
      </nav>

      <div
        id={`wb-settings-panel-${activeNav.id}`}
        role="tabpanel"
        aria-labelledby={`wb-settings-tab-${activeNav.id}`}
        className="wb-runtime-settings-main"
      >
        <header className="wb-runtime-settings-head">
          <div>
            <h3>{activeNav.label}</h3>
            <span className="wb-runtime-settings-sub">只读运行态快照</span>
          </div>
          {activeTab !== "account" ? (
            <button
              type="button"
              className="wb-runtime-settings-refresh"
              disabled={loading || checkingProviders}
              onClick={handleRefresh}
              aria-label="刷新运行态信息"
            >
              <IconRefresh size={14} aria-hidden="true" />
              <span>{loading || checkingProviders ? "刷新中…" : "刷新"}</span>
            </button>
          ) : null}
        </header>

        {showSearch ? (
          <div className="wb-runtime-settings-search">
            <IconSearch size={14} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={`筛选${activeNav.label}…`}
              aria-label={`筛选${activeNav.label}`}
            />
          </div>
        ) : null}

        <div className="wb-runtime-settings-body">
          {errorMessage && activeTab !== "account" ? (
            <div className="wb-runtime-settings-alert is-error" role="alert">
              <IconAlertTriangle size={15} aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
          ) : null}

          {snapshot?.degradedReason && activeTab !== "account" ? (
            <div className="wb-runtime-settings-alert" role="status">
              <IconAlertTriangle size={15} aria-hidden="true" />
              <span>{snapshot.degradedReason}</span>
            </div>
          ) : null}

          {activeTab === "models" ? (
            <section className="wb-runtime-panel-section">
              {snapshot?.models.threadBindingLabel || snapshot?.models.defaultProfileId ? (
                <div className="wb-runtime-summary-strip">
                  {snapshot.models.selectedProfileId ? (
                    <span>当前选中：<strong>{snapshot.models.selectedProfileId}</strong></span>
                  ) : null}
                  {snapshot.models.defaultProfileId ? (
                    <span>默认 Profile：<code>{snapshot.models.defaultProfileId}</code></span>
                  ) : null}
                  {snapshot.models.threadBindingLabel ? (
                    <span>最近运行绑定：<code>{snapshot.models.threadBindingLabel}</code></span>
                  ) : null}
                </div>
              ) : null}
              {!snapshot && loading ? (
                <p className="wb-runtime-empty">正在读取模型配置目录…</p>
              ) : filteredModels.length === 0 ? (
                <p className="wb-runtime-empty">
                  {snapshot?.models.reason
                    ? `模型目录暂不可用：${snapshot.models.reason}`
                    : normalizedQuery
                      ? "没有匹配当前筛选条件的模型 Profile。"
                      : "尚未检索到已配置的模型 Profile。"}
                </p>
              ) : (
                <div className="wb-runtime-card-list">
                  {filteredModels.map(profile => {
                    const ctx = formatContextWindow(profile.contextWindowTokens)
                    const isSelected = snapshot?.models.selectedProfileId === profile.id
                    return (
                      <article key={profile.id} className="wb-runtime-card">
                        <div className="wb-runtime-card-top">
                          <strong>{profile.id}</strong>
                          <div className="wb-runtime-tags">
                            {isSelected ? <span className="wb-runtime-tag is-accent">当前使用</span> : null}
                            {profile.isDefault ? <span className="wb-runtime-tag">默认</span> : null}
                            {ctx ? <span className="wb-runtime-tag">{ctx} 上下文</span> : null}
                            {profile.available === false ? (
                              <span className="wb-runtime-tag is-warn">不可用</span>
                            ) : (
                              <span className="wb-runtime-tag is-ok">就绪</span>
                            )}
                          </div>
                        </div>
                        <div className="wb-runtime-card-meta">
                          <span>提供方：{profile.provider}</span>
                          <span>模型：<code>{profile.model}</code></span>
                        </div>
                        {profile.capabilities?.length ? (
                          <div className="wb-runtime-chip-row">
                            {profile.capabilities.map(cap => (
                              <span key={cap} className="wb-runtime-chip">{cap}</span>
                            ))}
                          </div>
                        ) : null}
                        {profile.unavailableReason ? (
                          <p className="wb-runtime-card-error">{profile.unavailableReason}</p>
                        ) : null}
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          ) : null}

          {activeTab === "mcp" ? (
            <section className="wb-runtime-panel-section">
              <div className="wb-runtime-summary-strip">
                <span>服务总数：<strong>{snapshot?.mcp.servers.length ?? 0}</strong></span>
                <span>已暴露工具：<strong>{snapshot?.mcp.totalTools ?? 0}</strong></span>
              </div>
              {!snapshot && loading ? (
                <p className="wb-runtime-empty">正在读取 MCP 连接状态…</p>
              ) : filteredMcp.length === 0 ? (
                <p className="wb-runtime-empty">
                  {normalizedQuery ? "没有匹配筛选条件的 MCP 服务。" : "当前未配置任何 MCP 服务器。"}
                </p>
              ) : (
                <div className="wb-runtime-card-list">
                  {filteredMcp.map(server => {
                    const connected = server.status === "connected"
                    return (
                      <article key={server.name} className="wb-runtime-card">
                        <div className="wb-runtime-card-top">
                          <strong>{server.name}</strong>
                          <div className="wb-runtime-tags">
                            {server.transport ? <span className="wb-runtime-tag">{server.transport}</span> : null}
                            {server.source ? <span className="wb-runtime-tag">{server.source}</span> : null}
                            <span className={`wb-runtime-tag ${connected ? "is-ok" : "is-warn"}`}>
                              {connected ? "已连接" : server.status}
                            </span>
                            <span className="wb-runtime-tag">{server.toolCount} 工具</span>
                          </div>
                        </div>
                        {server.toolNames.length > 0 ? (
                          <div className="wb-runtime-chip-row">
                            {server.toolNames.map(tool => (
                              <span key={tool} className="wb-runtime-chip">{tool}</span>
                            ))}
                          </div>
                        ) : null}
                        {server.error ? (
                          <p className="wb-runtime-card-error">{server.error}</p>
                        ) : null}
                      </article>
                    )
                  })}
                </div>
              )}
              {snapshot?.mcp.diagnostics.length ? (
                <div className="wb-runtime-diag-box">
                  <h4>MCP 诊断</h4>
                  <ul>
                    {snapshot.mcp.diagnostics.map((diag, idx) => (
                      <li key={idx}>{diag}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          {activeTab === "skills" ? (
            <section className="wb-runtime-panel-section">
              <div className="wb-runtime-summary-strip">
                <span>已加载技能：<strong>{snapshot?.skills.count ?? 0}</strong></span>
                {snapshot?.skills.snapshotId ? (
                  <span>快照：<code>{snapshot.skills.snapshotId.slice(0, 12)}</code></span>
                ) : null}
              </div>
              {!snapshot && loading ? (
                <p className="wb-runtime-empty">正在读取 Skills 目录…</p>
              ) : filteredSkills.length === 0 ? (
                <p className="wb-runtime-empty">
                  {normalizedQuery ? "没有匹配筛选条件的 Skill。" : "当前未发现任何已注册的 Skill。"}
                </p>
              ) : (
                <div className="wb-runtime-card-list">
                  {filteredSkills.map(skill => (
                    <article key={skill.id} className="wb-runtime-card">
                      <div className="wb-runtime-card-top">
                        <strong>{skill.name}</strong>
                        <div className="wb-runtime-tags">
                          <span className="wb-runtime-tag">{skill.source}</span>
                          {skill.userInvocable ? <span className="wb-runtime-tag is-accent">/{skill.name}</span> : null}
                          <span className={`wb-runtime-tag ${skill.enabled ? "is-ok" : "is-warn"}`}>
                            {skill.enabled ? "启用" : "已停用"}
                          </span>
                        </div>
                      </div>
                      {skill.description ? <p className="wb-runtime-card-desc">{skill.description}</p> : null}
                      {skill.argumentHint ? (
                        <div className="wb-runtime-card-meta">
                          <span>参数提示：<code>{skill.argumentHint}</code></span>
                        </div>
                      ) : null}
                    </article>
                  ))}
                </div>
              )}
              {snapshot?.skills.diagnostics.length ? (
                <div className="wb-runtime-diag-box">
                  <h4>Skills 诊断</h4>
                  <ul>
                    {snapshot.skills.diagnostics.map((diag, idx) => (
                      <li key={idx}>{diag}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          {activeTab === "agents" ? (
            <section className="wb-runtime-panel-section">
              <div className="wb-runtime-summary-strip">
                <span>可用子代理（Subagents）：<strong>{snapshot?.agents.agents.length ?? 0}</strong></span>
                {snapshot?.agents.snapshotId ? (
                  <span>目录快照：<code>{snapshot.agents.snapshotId.slice(0, 12)}</code></span>
                ) : null}
              </div>
              {!snapshot && loading ? (
                <p className="wb-runtime-empty">正在读取 Subagents 目录…</p>
              ) : filteredAgents.length === 0 ? (
                <p className="wb-runtime-empty">
                  {normalizedQuery ? "没有匹配筛选条件的 Agent。" : "当前未检索到可派发的 Subagents。"}
                </p>
              ) : (
                <div className="wb-runtime-card-list">
                  {filteredAgents.map(agent => (
                    <article key={agent.id} className="wb-runtime-card">
                      <div className="wb-runtime-card-top">
                        <strong>{agent.name}</strong>
                        <div className="wb-runtime-tags">
                          <span className="wb-runtime-tag">{agent.source}</span>
                          {agent.readonly ? <span className="wb-runtime-tag">只读</span> : null}
                          {agent.approvalMode ? (
                            <span className="wb-runtime-tag">审批上限 {agent.approvalMode}</span>
                          ) : null}
                          {agent.modelProfileId ? (
                            <span className="wb-runtime-tag is-accent">模型 {agent.modelProfileId}</span>
                          ) : null}
                        </div>
                      </div>
                      {agent.description ? <p className="wb-runtime-card-desc">{agent.description}</p> : null}
                      {agent.tools?.length ? (
                        <div className="wb-runtime-chip-row">
                          {agent.tools.map(tool => (
                            <span key={tool} className="wb-runtime-chip">{tool}</span>
                          ))}
                        </div>
                      ) : null}
                    </article>
                  ))}
                </div>
              )}
              {snapshot?.agents.diagnostics.length ? (
                <div className="wb-runtime-diag-box">
                  <h4>Agents 诊断</h4>
                  <ul>
                    {snapshot.agents.diagnostics.map((diag, idx) => (
                      <li key={idx}>{diag}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          {activeTab === "status" ? (
            <section className="wb-runtime-panel-section">
              <AgentPreflightCard
                mode="panel"
                providers={preflightProviders}
                checking={checkingProviders}
                onRefresh={handleRefresh}
              />
              {snapshot ? (
                <div className="wb-runtime-status-card">
                  <div className="wb-runtime-card-top">
                    <strong>
                      <IconBox size={14} aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 6 }} />
                      宿主与连接状态
                    </strong>
                    <span className={`wb-runtime-tag ${snapshot.status.connected ? "is-ok" : "is-warn"}`}>
                      {snapshot.status.connected ? "已连接" : "未建立会话"}
                    </span>
                  </div>
                  <dl className="wb-runtime-status-dl">
                    <div>
                      <dt>Agent 提供方</dt>
                      <dd>{snapshot.status.providerLabel} ({snapshot.status.providerId})</dd>
                    </div>
                    <div>
                      <dt>Agent 版本</dt>
                      <dd>{snapshot.status.agentVersion || "—"}</dd>
                    </div>
                    <div>
                      <dt>审批模式</dt>
                      <dd>{snapshot.status.approvalMode || snapshot.status.defaultApprovalMode || "default"}</dd>
                    </div>
                    <div>
                      <dt>工作流 / 繁忙态</dt>
                      <dd>
                        {snapshot.status.workflow || "build"} · {snapshot.status.sessionBusy ? "运行中" : "空闲"}
                      </dd>
                    </div>
                    <div>
                      <dt>诊断日志级别</dt>
                      <dd>{snapshot.status.diagnosticsLevel || "info"}</dd>
                    </div>
                    <div>
                      <dt>原生会话 ID</dt>
                      <dd><code>{snapshot.status.nativeSessionId || "尚未打开"}</code></dd>
                    </div>
                    <div className="is-full">
                      <dt>工作区路径</dt>
                      <dd><code>{snapshot.status.workspace || "尚未绑定工作目录"}</code></dd>
                    </div>
                    {snapshot.status.configPaths.length > 0 ? (
                      <div className="is-full">
                        <dt>已加载配置文件</dt>
                        <dd>
                          <ul className="wb-runtime-path-list">
                            {snapshot.status.configPaths.map(p => (
                              <li key={p}><code>{p}</code></li>
                            ))}
                          </ul>
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                  {snapshot.status.startupError ? (
                    <p className="wb-runtime-card-error">启动诊断：{snapshot.status.startupError}</p>
                  ) : null}
                </div>
              ) : null}
            </section>
          ) : null}

          {activeTab === "account" && !standaloneLocal ? (
            <section className="wb-runtime-panel-section">
              <PersonalAuthPanel auth={auth} controls={authControls} />
            </section>
          ) : null}
        </div>
      </div>
    </div>
  )
}
