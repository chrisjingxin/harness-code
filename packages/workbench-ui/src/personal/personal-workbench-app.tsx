/**
 * 【功能定义】开箱即用的个人工作台主容器：组合认证门禁、个人目录侧栏、新会话/进行中会话舞台、
 *           右侧目录/Git 面板、Web 目录选择弹窗与可选扩展插槽。
 * 【协作边界】同时被 `web/src/client` 直接挂载以及 `desktop/src/renderer` 个人模式复用。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ReactElement } from "react"
import { IconHome, IconSettings } from "@tabler/icons-react"
import type {
  LocalConversationRecord,
  LocalExecutionScope,
  PersonalAccountProfile,
  PersonalPlatformHost,
  PersonalThemeMode,
  PersonalThemeState,
} from "@workbench/local-core/contracts"
import { BrandMark, directoryBasename, formatShortTime } from "../common/index.js"
import type { WorkbenchSessionFeatures } from "../contracts/index.js"
import {
  AccountPopover,
  WorkbenchLayout,
  WorkbenchRail,
  type RailNavItem,
} from "../layout/index.js"
import {
  AgentSessionPage,
  NEW_SESSION_DRAFT_ID,
  NewSessionPage,
  type AgentSessionPort,
} from "../session/index.js"
import { SessionDirectorySidebar, type SessionDirectoryGroup, type SessionSidebarEntry } from "../sidebar/index.js"
import type { PersonalWorkbenchExtensions, PersonalWorkbenchPorts } from "./contracts.js"
import { DirectoryPickerModal, type DirectoryPickerMode } from "./directory-picker-modal.js"
import { PersonalAuthPanel } from "./personal-auth-panel.js"
import { PersonalPersistence } from "./personal-persistence.js"
import { PersonalSettingsDialog } from "./personal-settings-dialog.js"
import { usePersonalAuth } from "./use-personal-auth.js"
import { usePersonalSessions } from "./use-personal-sessions.js"

export interface PersonalWorkbenchAppProps {
  readonly ports: PersonalWorkbenchPorts
  readonly platform: PersonalPlatformHost
  readonly extensions?: PersonalWorkbenchExtensions
  readonly features?: WorkbenchSessionFeatures
  readonly standaloneLocal?: boolean | "auto"
  readonly brandTitle?: string
  readonly titleBarClassName?: string
}

type PickerRequest = {
  readonly mode: DirectoryPickerMode
  readonly initialPath?: string | null
  readonly resolve: (paths: readonly string[]) => void
}

function toSidebarEntry(record: LocalConversationRecord): SessionSidebarEntry {
  const statusLabel = record.status === "running"
    ? "运行中"
    : record.status === "waiting_approval"
      ? "待审批"
      : record.status === "error"
        ? "异常"
        : undefined
  return {
    conversationId: record.conversationId,
    title: record.title || "新会话",
    timeLabel: formatShortTime(record.updatedAtMs),
    status: record.status,
    ...(statusLabel ? { statusLabel } : {}),
    pinned: record.pinnedAtMs !== undefined,
    archived: record.archivedAtMs !== undefined,
    directoryLabel: record.directoryPath ? directoryBasename(record.directoryPath) : undefined,
    hasDirectory: Boolean(record.directoryPath),
    ...(record.shareStatus === "stopped"
      ? { badge: { text: "已停止同步", tone: "warn" as const } }
      : {}),
  }
}

export function PersonalWorkbenchApp({
  ports,
  platform,
  extensions,
  features,
  standaloneLocal,
  brandTitle = "Harness Workbench",
  titleBarClassName,
}: PersonalWorkbenchAppProps): ReactElement {
  const authControls = usePersonalAuth(ports.auth)
  const [themeState, setThemeState] = useState<PersonalThemeState>({ themeMode: "system", colorScheme: "light" })

  useEffect(() => {
    let active = true
    void platform.getThemeState?.().then(state => {
      if (active) setThemeState(state)
    }).catch(() => {})
    const stop = platform.onThemeStateChanged?.(next => {
      if (active) setThemeState(next)
    })
    return () => {
      active = false
      stop?.()
    }
  }, [platform])

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = themeState.colorScheme
    }
  }, [themeState.colorScheme])

  const handleSetThemeMode = useCallback((mode: PersonalThemeMode) => {
    void platform.setThemeMode?.(mode).then(next => {
      setThemeState(next)
    }).catch(() => {})
  }, [platform])

  const handleToggleTheme = useCallback(() => {
    handleSetThemeMode(themeState.colorScheme === "dark" ? "light" : "dark")
  }, [handleSetThemeMode, themeState.colorScheme])

  const isStandaloneLocal = standaloneLocal === true || Boolean(authControls.state.standaloneLocal)

  if (authControls.state.status !== "signedIn") {
    const suppressLoginFlash =
      (standaloneLocal === "auto" || standaloneLocal === true)
      && authControls.state.status === "loading"
      && !authControls.action
    return (
      <main className="wb-personal-auth-screen">
        <div className="wb-personal-auth-shell">
          <div className="wb-personal-auth-brand">
            <BrandMark />
            <h1>{brandTitle}</h1>
          </div>
          {suppressLoginFlash ? (
            <section className="wb-personal-auth-panel" role="status" aria-live="polite">
              <p>正在进入本机工作台…</p>
            </section>
          ) : (
            <PersonalAuthPanel auth={ports.auth} controls={authControls} />
          )}
        </div>
      </main>
    )
  }

  return (
    <PersonalWorkbenchSignedInShell
      key={authControls.state.user.id}
      ports={ports}
      platform={platform}
      user={authControls.state.user}
      standaloneLocal={isStandaloneLocal}
      features={features}
      authControls={authControls}
      themeState={themeState}
      onSetThemeMode={handleSetThemeMode}
      onToggleTheme={handleToggleTheme}
      extensions={extensions}
      brandTitle={brandTitle}
      titleBarClassName={titleBarClassName}
    />
  )
}

function PersonalWorkbenchSignedInShell({
  ports,
  platform,
  user,
  standaloneLocal,
  features,
  authControls,
  themeState,
  onSetThemeMode,
  onToggleTheme,
  extensions,
  brandTitle,
  titleBarClassName,
}: {
  readonly ports: PersonalWorkbenchPorts
  readonly platform: PersonalPlatformHost
  readonly user: PersonalAccountProfile
  readonly standaloneLocal: boolean
  readonly features?: WorkbenchSessionFeatures
  readonly authControls: ReturnType<typeof usePersonalAuth>
  readonly themeState: PersonalThemeState
  readonly onSetThemeMode: (mode: PersonalThemeMode) => void
  readonly onToggleTheme: () => void
  readonly extensions?: PersonalWorkbenchExtensions
  readonly brandTitle: string
  readonly titleBarClassName?: string
}) {
  const [personalError, setPersonalError] = useState("")
  const [toast, setToast] = useState("")
  const [leftOpen, setLeftOpen] = useState(true)
  const [leftWidthPx, setLeftWidthPx] = useState(304)
  const [rightOpen, setRightOpen] = useState(true)
  const [rightWidthPx, setRightWidthPx] = useState(340)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [accountMenuOpen, setAccountMenuOpen] = useState(false)
  const accountBtnRef = useRef<HTMLButtonElement | null>(null)
  const [search, setSearch] = useState("")
  const [includeArchived, setIncludeArchived] = useState(false)
  const [pickerRequest, setPickerRequest] = useState<PickerRequest | null>(null)
  const pendingPickerRef = useRef<PickerRequest | null>(null)

  const persistence = useMemo(
    () => new PersonalPersistence(ports.personal, setPersonalError),
    [ports.personal, user.id],
  )
  useEffect(() => {
    setPersonalError("")
    return ports.personal.onCloseRequested(() => persistence.flush())
  }, [ports.personal, persistence])

  useEffect(() => {
    return () => {
      pendingPickerRef.current?.resolve([])
      pendingPickerRef.current = null
    }
  }, [])

  const openPicker = useCallback((mode: DirectoryPickerMode, initialPath?: string | null) => {
    pendingPickerRef.current?.resolve([])
    return new Promise<readonly string[]>(resolve => {
      const next: PickerRequest = { mode, initialPath, resolve }
      pendingPickerRef.current = next
      setPickerRequest(next)
    })
  }, [])

  const resolvedPlatform = useMemo<PersonalPlatformHost>(() => {
    const fsBrowser = ports.fsBrowser
    if (!fsBrowser) return platform
    return {
      ...platform,
      chooseDirectory: async () => {
        const picked = await openPicker("directory")
        const chosen = picked[0]
        if (!chosen) return null
        if (ports.localExecution.authorizeDirectory) {
          const authRes = await ports.localExecution.authorizeDirectory(chosen)
          if (!authRes.ok) {
            setToast(authRes.error.message)
            return null
          }
          return authRes.value
        }
        return chosen
      },
      chooseFiles: async () => {
        const picked = await openPicker("files")
        if (!picked.length) return []
        if (ports.localExecution.authorizeAttachments) {
          const authRes = await ports.localExecution.authorizeAttachments("file", picked)
          if (!authRes.ok) {
            setToast(authRes.error.message)
            return []
          }
          return authRes.value
        }
        return picked
      },
      chooseContextDirectories: async () => {
        const picked = await openPicker("directories")
        if (!picked.length) return []
        if (ports.localExecution.authorizeAttachments) {
          const authRes = await ports.localExecution.authorizeAttachments("directory", picked)
          if (!authRes.ok) {
            setToast(authRes.error.message)
            return []
          }
          return authRes.value
        }
        return picked
      },
    }
  }, [platform, ports.fsBrowser, ports.localExecution, openPicker])

  const sessions = usePersonalSessions({
    host: resolvedPlatform,
    localConversations: ports.localConversations,
    localDirectory: ports.localDirectory,
    localExecution: ports.localExecution,
    trace: ports.trace,
    features,
    persistence,
    user,
    onOpenRightPanel: () => setRightOpen(true),
    onNotify: setToast,
  })

  const sidebarGroups = useMemo<readonly SessionDirectoryGroup[]>(() => {
    return sessions.personalPartition.groups.map(group => ({
      directoryKey: group.directoryKey,
      directoryPath: group.directoryPath,
      label: group.label,
      records: group.records.map(toSidebarEntry),
    }))
  }, [sessions.personalPartition.groups])

  const pinnedEntries = useMemo(
    () => sessions.personalPartition.pinned.map(toSidebarEntry),
    [sessions.personalPartition.pinned],
  )
  const archivedEntries = useMemo(
    () => sessions.personalPartition.archived.map(toSidebarEntry),
    [sessions.personalPartition.archived],
  )

  const railItems: RailNavItem[] = [
    {
      id: "personal",
      label: "个人工作台",
      icon: <IconHome size={18} />,
      active: true,
      onSelect: () => {
        setSettingsOpen(false)
        setLeftOpen(true)
      },
    },
  ]

  const utilityItems: RailNavItem[] = [
    {
      id: "settings",
      label: "设置",
      icon: <IconSettings size={18} />,
      active: settingsOpen,
      onSelect: () => setSettingsOpen(true),
    },
  ]

  const selectedRecord = sessions.selectedRecord
  const executionPort = sessions.localExecutionPort
  const executionScope = sessions.selectedExecutionScope
  const runtimeInspectionScope = useMemo<LocalExecutionScope | null>(
    () => (selectedRecord && executionScope
      ? {
          accountId: executionScope.accountId,
          workspaceId: executionScope.workspaceId,
          projectId: executionScope.projectId,
          conversationId: selectedRecord.conversationId,
        }
      : null),
    [selectedRecord, executionScope],
  )
  const agentExecutionPort = useMemo<AgentSessionPort | undefined>(() => {
    if (!executionPort || !executionScope) return undefined
    const { send, cancel, getAvailability, ...rest } = executionPort
    return {
      ...rest,
      getAvailability: conversationId => {
        const { available, reason, directoryStatus } = getAvailability(conversationId)
        return { available, reason, directoryStatus }
      },
      send: send ? input => send({ ...input, scope: executionScope }) : undefined,
      cancel: cancel ? conversationId => cancel(executionScope, conversationId) : undefined,
    }
  }, [executionPort, executionScope])
  const selectedAvailability = selectedRecord && executionPort
    ? executionPort.getAvailability(selectedRecord.conversationId)
    : undefined
  const customSessionExtensions = selectedRecord && executionPort && extensions?.sessionExtensions
    ? extensions.sessionExtensions({
        record: selectedRecord,
        visible: true,
        available: Boolean(selectedAvailability?.available),
        entries: sessions.selectedEntries,
        execution: executionPort,
      })
    : undefined

  const centerContent = selectedRecord && executionScope && agentExecutionPort ? (
    <AgentSessionPage
      scope={{
        namespace: executionScope.namespace,
        ownerId: user.id,
        contextId: selectedRecord.workspaceId ?? "__solo__",
        conversationId: selectedRecord.conversationId,
      }}
      revealTarget={sessions.searchRevealTarget}
      visible
      title={sessions.selectedSummary?.title ?? selectedRecord.title}
      fileTarget={selectedRecord.directoryPath ? { targetId: selectedRecord.conversationId, rootId: user.id } : null}
      directoryPath={selectedRecord.directoryPath}
      recentDirectories={sessions.recentDirectories}
      gitSummary={sessions.selectedGitSummary}
      entries={sessions.selectedEntries}
      contentRevision={sessions.selectedContentRevision}
      viewState={sessions.selectedPersonalState}
      execution={agentExecutionPort}
      rendering={sessions.rendering}
      extensions={customSessionExtensions}
      centralFiles={sessions.getCentralFiles()}
      features={features}
      trace={sessions.selectedTrace}
      forkBusy={sessions.forkBusy}
      onForkTurn={turnId => sessions.forkConversationFromTurn(selectedRecord.conversationId, turnId)}
      onViewChange={sessions.onViewChange}
      onChooseDirectory={() => sessions.chooseSessionDirectory(selectedRecord.conversationId)}
      onSelectDirectory={dir => sessions.selectSessionDirectory(selectedRecord.conversationId, dir)}
      onChooseLocalFiles={() => sessions.chooseLocalFiles(selectedRecord.conversationId)}
      onChooseLocalDirectories={() => sessions.chooseLocalDirectories(selectedRecord.conversationId)}
      onOpenChangesPanel={() => sessions.openChangesPanel(selectedRecord.conversationId)}
      onRefreshGitStatus={() => sessions.refreshGitStatus(selectedRecord.conversationId)}
      onRequestFileCandidates={sessions.requestFileCandidates}
      onOpenFile={sessions.openFile}
    />
  ) : (
    <NewSessionPage
      scope={{ conversationId: NEW_SESSION_DRAFT_ID }}
      visible
      draft={sessions.newDraft}
      busy={sessions.createBusy}
      providers={sessions.preflightProviders?.providers}
      selectedProviderId={sessions.newDraft.providerId ?? sessions.preflightProviders?.defaultProviderId ?? undefined}
      recentDirectories={sessions.recentDirectories}
      rendering={sessions.rendering}
      errorMessage={sessions.createError}
      preflight={sessions.preflightProviders !== undefined ? {
        mode: "banner",
        providers: sessions.preflightProviders.providers,
        checking: sessions.checkingProviders,
        onRefresh: () => { void sessions.refreshProviders() },
        onOpenSettings: () => setSettingsOpen(true),
      } : undefined}
      onChooseDirectory={sessions.chooseNewDirectory}
      onSelectDirectory={sessions.selectNewDirectory}
      onSelectProvider={sessions.selectNewProvider}
      onDraftChange={sessions.updateNewDraftText}
      onStartSession={() => { void sessions.startNewPersonalSession() }}
    />
  )

  return (
    <>
      <WorkbenchLayout
        titleBarClassName={titleBarClassName}
        context={{
          title: selectedRecord ? (sessions.selectedSummary?.title ?? selectedRecord.title) : "新建个人会话",
          subtitle: selectedRecord?.directoryPath ?? brandTitle,
        }}
        colorScheme={themeState.colorScheme}
        onToggleTheme={onToggleTheme}
        rail={(
          <WorkbenchRail
            brand={<div className="rail-brand"><BrandMark /></div>}
            items={railItems}
            utilityItems={utilityItems}
            footer={(
              <button
                ref={accountBtnRef}
                type="button"
                className="rail-btn"
                title={standaloneLocal ? "外观主题" : user.userName}
                aria-label={standaloneLocal ? "外观主题" : "账号与主题"}
                onClick={() => setAccountMenuOpen(open => !open)}
              >
                <span>{(user.userName || user.userNo).slice(0, 1).toUpperCase()}</span>
              </button>
            )}
          />
        )}
        navigation={(
          <div className="wb-personal-sidebar">
            <div className="wb-personal-sidebar-head">
              <span className="wb-personal-sidebar-title">个人会话</span>
            </div>
            {(personalError || toast) && (
              <div className="wb-personal-banner" role="status">
                {personalError || toast}
              </div>
            )}
            <SessionDirectorySidebar
              groups={sidebarGroups}
              pinnedEntries={pinnedEntries}
              archivedEntries={archivedEntries}
              selectedSessionId={sessions.selectedConversationId}
              newSessionActive={sessions.selectedConversationId === null}
              search={search}
              includeArchived={includeArchived}
              actions={{
                createSession: () => sessions.startNewDraft(),
                selectSession: id => sessions.selectConversation(id),
                renameSession: sessions.renameConversation,
                pinSession: sessions.pinConversation,
                archiveSession: sessions.archiveConversation,
                restoreSession: sessions.restoreConversation,
                deleteSession: sessions.deleteConversation,
                copySessionMarkdown: sessions.copyConversationMarkdown,
                copyDirectoryPath: sessions.copyDirectoryPath,
                revealDirectory: sessions.revealDirectory,
                archiveGroup: sessions.archiveConversations,
                deleteGroup: sessions.deleteConversations,
                newSessionInDirectory: directoryPath => sessions.startNewDraft({ directoryPath }),
                setIncludeArchived,
                setSearch,
              }}
            />
          </div>
        )}
        center={centerContent}
        right={sessions.renderRight}
        leftOpen={leftOpen}
        leftWidthPx={leftWidthPx}
        rightOpen={rightOpen && Boolean(selectedRecord)}
        rightWidthPx={rightWidthPx}
        setPanelOpen={(side, open) => {
          if (side === "left") setLeftOpen(open)
          else setRightOpen(open)
        }}
        setPanelWidth={(side, widthPx) => {
          if (side === "left") setLeftWidthPx(widthPx)
          else setRightWidthPx(widthPx)
        }}
        settingsOpen={settingsOpen}
        closeSettings={() => setSettingsOpen(false)}
        settings={(
          <PersonalSettingsDialog
            open={settingsOpen}
            standaloneLocal={standaloneLocal}
            auth={ports.auth}
            authControls={authControls}
            localExecution={ports.localExecution}
            executionScope={runtimeInspectionScope}
            preflightProviders={sessions.preflightProviders?.providers}
            checkingProviders={sessions.checkingProviders}
            onRefreshProviders={() => { void sessions.refreshProviders() }}
            onClose={() => setSettingsOpen(false)}
          />
        )}
        overlays={(
          <>
            <AccountPopover
              open={accountMenuOpen}
              anchorEl={accountBtnRef.current}
              displayName={user.userName}
              avatarUrl={user.photo}
              statusText={standaloneLocal ? "本机免登录模式" : (user.orgName ? `${user.userNo} · ${user.orgName}` : user.userNo)}
              themeMode={themeState.themeMode}
              onSetThemeMode={onSetThemeMode}
              actions={standaloneLocal ? [] : [
                {
                  id: "sign-out",
                  label: "退出登录",
                  danger: true,
                  onSelect: () => {
                    setAccountMenuOpen(false)
                    void authControls.signOut()
                  },
                },
              ]}
              onClose={() => setAccountMenuOpen(false)}
            />
            {ports.fsBrowser && pickerRequest && (
              <DirectoryPickerModal
                open
                mode={pickerRequest.mode}
                fsBrowser={ports.fsBrowser}
                initialPath={pickerRequest.initialPath}
                onConfirm={paths => {
                  pendingPickerRef.current = null
                  pickerRequest.resolve(paths)
                  setPickerRequest(null)
                }}
                onCancel={() => {
                  pendingPickerRef.current = null
                  pickerRequest.resolve([])
                  setPickerRequest(null)
                }}
              />
            )}
          </>
        )}
      />
    </>
  )
}
