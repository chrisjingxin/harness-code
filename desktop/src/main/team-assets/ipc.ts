/** 资产IPC只登记具名方法；来源/参数数目统一核验，路径与秘密从原生选择器获取。 */
import type { BrowserWindow } from "electron"
import { teamAssetChannels as channels } from "../../shared/team-assets-host.js"
import type { TeamAssetsHost } from "../../shared/team-assets-host.js"
import type { TeamAssetsService } from "./service.js"
import {
  createCollaborationIpcRegistrar,
  formatIpcError,
  isUuid,
  isPlainObject,
  isNullableUuid,
} from "../ipc-guard.js"

export function bindTeamAssetsIpc(
  window: BrowserWindow,
  trustedUrl: string,
  service: TeamAssetsService,
): () => void {
  const ipc = createCollaborationIpcRegistrar({
    window,
    trustedUrl,
    messages: {
      sourceRejected: "不允许的团队资产请求来源。",
      invalidRequest: "资产参数无效。",
      internalError: "资产操作暂时不可用。",
    },
  })
  const counts: Record<keyof TeamAssetsHost, number> = {
    chooseSkill: 2,
    saveProposal: 2,
    list: 2,
    read: 2,
    versions: 3,
    readVersion: 3,
    proposals: 4,
    readProposal: 3,
    submit: 3,
    withdrawProposal: 3,
    review: 3,
    withdraw: 3,
    localStatus: 1,
    localAction: 4,
  }
  for (const key of Object.keys(channels) as Array<keyof TeamAssetsHost>) {
    ipc.handle(channels[key], counts[key], (...args: unknown[]) => {
      if (!isUuid(args[0])) return formatIpcError("INVALID_REQUEST", "团队标识无效。")
      const invalid = () => formatIpcError("INVALID_REQUEST", "资产参数无效。")
      if (
        key === "chooseSkill" &&
        (!Array.isArray(args[1]) ||
          args[1].length > 16 ||
          !args[1].every((x) => typeof x === "string" && x.length <= 253))
      )
        return invalid()
      if (
        [
          "read",
          "versions",
          "readVersion",
          "readProposal",
          "submit",
          "withdrawProposal",
          "review",
          "withdraw",
          "localAction",
        ].includes(key) &&
        !isUuid(args[1])
      )
        return invalid()
      if (key === "readVersion" && !isUuid(args[2])) return invalid()
      if (
        ["versions", "readProposal"].includes(key) &&
        !(key === "versions"
          ? isNullableUuid(args[2])
          : args[2] === null || (typeof args[2] === "string" && /^[0-9]{1,19}$/.test(args[2])))
      )
        return invalid()
      if (["saveProposal", "list"].includes(key) && !isPlainObject(args[1])) return invalid()
      if (
        ["submit", "withdrawProposal", "review", "withdraw"].includes(key) &&
        !isPlainObject(args[2])
      )
        return invalid()
      if (
        key === "proposals" &&
        (!["mine", "review"].includes(args[1] as string) ||
          (args[2] !== null &&
            !["draft", "submitted", "returned", "published", "withdrawn"].includes(
              args[2] as string,
            )) ||
          !isNullableUuid(args[3]))
      )
        return invalid()
      if (
        key === "localAction" &&
        (!isUuid(args[2]) ||
          ![
            "enable",
            "disable",
            "import_credentials",
            "clear_credentials",
            "choose_program",
          ].includes(args[3] as string))
      )
        return invalid()
      // 方法清单固定，业务参数继续由同源client契约或本机服务检查；页面不能指定任意方法或通道。
      return Reflect.apply(service[key], service, args)
    })
  }
  return () => {
    ipc.dispose()
    service.dispose()
  }
}
