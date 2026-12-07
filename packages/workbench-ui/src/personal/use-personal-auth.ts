/**
 * 【功能定义】个人工作台认证控制器 Hook：订阅 `PersonalAuthPort` 并统一登录、刷新与退出代次防护。
 */
import { useCallback, useEffect, useRef, useState } from "react"
import type { PersonalAuthPort, PersonalAuthState } from "@workbench/local-core/contracts"

export function usePersonalAuth(auth: PersonalAuthPort) {
  const [state, setState] = useState<PersonalAuthState>({ status: "loading" })
  const [action, setAction] = useState<"signIn" | "signOut" | null>(null)
  const [notice, setNotice] = useState("")
  const revision = useRef(0)
  const operation = useRef(0)
  const pending = useRef<typeof action>(null)

  const refresh = useCallback(async () => {
    const version = revision.current
    try {
      const result = await auth.getState()
      if (version !== revision.current) return
      if (result.ok) {
        setState(result.value)
        setNotice("")
      } else {
        setNotice(result.error.message)
      }
    } catch {
      if (version === revision.current) setNotice("无法确认认证服务连接，请重试。")
    }
  }, [auth])

  useEffect(() => {
    const unsubscribe = auth.onStateChanged(next => {
      revision.current++
      setState(next)
    })
    void refresh()
    return () => {
      revision.current++
      operation.current++
      pending.current = null
      unsubscribe()
    }
  }, [auth, refresh])

  async function perform(kind: "signIn" | "signOut", userNo = "") {
    if (pending.current === "signOut" || (kind === "signIn" && pending.current)) return
    const request = ++operation.current
    const version = ++revision.current
    pending.current = kind
    setAction(kind)
    setState({ status: "loading" })
    setNotice("")
    try {
      const result = kind === "signIn" ? await auth.signIn(userNo) : await auth.signOut()
      if (request !== operation.current) return
      if (version === revision.current) await refresh()
      if (request === operation.current && !result.ok) setNotice(result.error.message)
    } catch {
      if (request !== operation.current) return
      if (version === revision.current) setState(kind === "signOut" ? { status: "signedOut" } : state)
      setNotice(kind === "signOut" ? "本机已退出，服务端退出未确认" : "身份操作未完成，请重试连接。")
    } finally {
      if (request === operation.current) {
        pending.current = null
        setAction(null)
      }
    }
  }

  return {
    state,
    action,
    notice,
    refresh,
    signIn: (userNo: string) => perform("signIn", userNo),
    signOut: () => perform("signOut"),
  }
}

export type PersonalAuthControls = ReturnType<typeof usePersonalAuth>
