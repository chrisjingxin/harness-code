/**
 * 【功能定义】双端共用的个人企业认证面板，仅消费窄 `PersonalAuthPort`。
 */
import { useEffect, useId, useState } from "react"
import type { PersonalAccountProfile, PersonalAuthPort } from "@workbench/local-core/contracts"
import { usePersonalAuth, type PersonalAuthControls } from "./use-personal-auth.js"

export type PersonalAuthPanelProps = {
  readonly auth: PersonalAuthPort
  readonly controls?: PersonalAuthControls
  readonly subtitle?: string
}

function userDetail(user: PersonalAccountProfile): string {
  return user.orgName ? `${user.userNo} · ${user.orgName}` : user.userNo
}

export function PersonalAuthPanel({ auth, controls, subtitle = "个人工作台 · 登录后自动绑定模型与本机空间" }: PersonalAuthPanelProps) {
  const internal = usePersonalAuth(auth)
  const resolved = controls ?? internal
  const { state, action, notice, refresh, signIn, signOut } = resolved
  const headingId = useId()
  const [users, setUsers] = useState<readonly PersonalAccountProfile[]>([])
  const [userNo, setUserNo] = useState("")
  const [fetching, setFetching] = useState(false)
  const [userNotice, setUserNotice] = useState("")
  const [reload, setReload] = useState(0)

  const signedOut = state.status === "signedOut"
  const retryAnonymous = state.status === "connectionError" && !state.lastKnownUser

  useEffect(() => {
    if ((!signedOut && !(retryAnonymous && reload)) || !auth.listDemoUsers) {
      setFetching(false)
      return
    }
    let active = true
    setFetching(true)
    setUserNotice("")
    void auth.listDemoUsers().then(result => {
      if (!active) return
      if (result.ok) {
        setUsers(result.value.users)
        setUserNo(old => (result.value.users.some(user => user.userNo === old) ? old : result.value.users[0]?.userNo ?? ""))
      } else {
        setUsers([])
        setUserNotice(result.error.message)
      }
    }).catch(() => {
      if (active) {
        setUsers([])
        setUserNotice("无法读取可用账号列表，请重试。")
      }
    }).finally(() => {
      if (active) setFetching(false)
    })
    return () => { active = false }
  }, [auth, signedOut, retryAnonymous, reload])

  return (
    <section className="wb-personal-auth-panel" aria-labelledby={headingId}>
      <div className="wb-personal-auth-head">
        <h2 id={headingId}>账号登录</h2>
        <span>{subtitle}</span>
      </div>
      {state.status === "loading" ? (
        <div className="wb-personal-auth-actions">
          <p role="status">正在处理身份…</p>
          {action && (
            <button
              type="button"
              className="wb-button wb-button-secondary"
              disabled={action === "signOut"}
              onClick={() => { void signOut() }}
            >
              取消并退出本机账号
            </button>
          )}
          {!action && notice && (
            <button type="button" className="wb-button wb-button-secondary" onClick={() => { void refresh() }}>
              重试连接
            </button>
          )}
        </div>
      ) : state.status === "connectionError" ? (
        <>
          <p className="wb-personal-auth-error" role="alert">{state.error.message}</p>
          {state.lastKnownUser && (
            <p>上次身份：<strong>{state.lastKnownUser.userName}</strong>（{userDetail(state.lastKnownUser)}）。连接确认前暂停在线服务读取。</p>
          )}
          <div className="wb-personal-auth-actions">
            <button
              type="button"
              className="wb-button wb-button-secondary"
              disabled={fetching && retryAnonymous}
              onClick={() => {
                if (retryAnonymous) setReload(value => value + 1)
                else void refresh()
              }}
            >
              重试连接
            </button>
            {state.lastKnownUser && (
              <button type="button" className="wb-button wb-button-secondary" onClick={() => { void signOut() }}>
                退出本机账号
              </button>
            )}
          </div>
        </>
      ) : state.status === "signedIn" ? (
        <div className="wb-personal-auth-actions">
          <p>当前用户：<strong>{state.user.userName}</strong>（{userDetail(state.user)}）</p>
          <button type="button" className="wb-button wb-button-secondary" onClick={() => { void signOut() }}>
            退出 / 切换账号
          </button>
        </div>
      ) : (
        <div className="wb-personal-auth-actions">
          {users.length > 0 || fetching ? (
            <label>
              <span>账号</span>
              <select
                aria-label="登录账号"
                value={userNo}
                disabled={fetching || action !== null}
                onChange={event => setUserNo(event.target.value)}
              >
                {users.length === 0 && <option value="">正在读取…</option>}
                {users.map(user => (
                  <option key={user.id} value={user.userNo}>
                    {user.userName}（{userDetail(user)}）
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label>
              <span>工号 / 账号</span>
              <input
                aria-label="工号或账号"
                value={userNo}
                placeholder="输入企业账号"
                disabled={action !== null}
                onChange={event => setUserNo(event.target.value)}
                onKeyDown={event => {
                  if (event.key === "Enter" && userNo.trim()) {
                    void signIn(userNo.trim())
                  }
                }}
              />
            </label>
          )}
          <button
            type="button"
            className="wb-button wb-button-primary"
            disabled={!userNo.trim() || fetching || action !== null}
            onClick={() => { void signIn(userNo.trim()) }}
          >
            登录
          </button>
          {auth.listDemoUsers && (
            <button
              type="button"
              className="wb-button wb-button-secondary"
              disabled={fetching}
              onClick={() => setReload(value => value + 1)}
            >
              刷新账号
            </button>
          )}
        </div>
      )}
      {(notice || (signedOut && userNotice)) && (
        <p className="wb-personal-auth-error" role="alert">{notice || userNotice}</p>
      )}
    </section>
  )
}
