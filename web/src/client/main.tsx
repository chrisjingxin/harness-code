/**
 * 【功能定义】Web 个人工作台 SPA 入口：加载共享样式并挂载 `<PersonalWorkbenchApp />`。
 */
import { StrictMode, useMemo } from "react"
import { createRoot } from "react-dom/client"
import "@workbench/workbench-ui/styles.css"
import "./web-app.css"
import { PersonalWorkbenchApp, createPersonalRpcPorts, type WorkbenchSessionFeatures } from "@workbench/workbench-ui/personal"
import { createWebPlatformHost } from "./web-platform.js"
import { createWebRpcTransport } from "./web-transport.js"

const WEB_WORKBENCH_FEATURES: WorkbenchSessionFeatures = {
  git: false,
  checkpoints: false,
  trace: true,
  fork: true,
}

function RootApp() {
  const ports = useMemo(() => createPersonalRpcPorts(createWebRpcTransport()), [])
  const platform = useMemo(() => createWebPlatformHost(), [])
  return (
    <PersonalWorkbenchApp
      ports={ports}
      platform={platform}
      features={WEB_WORKBENCH_FEATURES}
      standaloneLocal="auto"
      brandTitle="Harness Personal Workbench"
    />
  )
}

const container = document.getElementById("root")
if (container) {
  createRoot(container).render(
    <StrictMode>
      <RootApp />
    </StrictMode>,
  )
}
