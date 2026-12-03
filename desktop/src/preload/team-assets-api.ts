/** 团队资产固定桥：仅转发安全业务结果，原生选择路径/个人秘密没有回传端口。 */
import type { IpcRenderer } from "electron"
import { teamAssetChannels as c, type TeamAssetsHost } from "../shared/team-assets-host.js"
export function createTeamAssetsHost(ipc: IpcRenderer): TeamAssetsHost {
  return {
    chooseSkill: (w, h) => ipc.invoke(c.chooseSkill, w, h),
    saveProposal: (w, r) => ipc.invoke(c.saveProposal, w, r),
    list: (w, q) => ipc.invoke(c.list, w, q),
    read: (w, a) => ipc.invoke(c.read, w, a),
    versions: (w, a, p) => ipc.invoke(c.versions, w, a, p),
    readVersion: (w, a, v) => ipc.invoke(c.readVersion, w, a, v),
    proposals: (w, v, s, p) => ipc.invoke(c.proposals, w, v, s, p),
    readProposal: (w, p, a) => ipc.invoke(c.readProposal, w, p, a),
    submit: (w, p, r) => ipc.invoke(c.submit, w, p, r),
    withdrawProposal: (w, p, r) => ipc.invoke(c.withdrawProposal, w, p, r),
    review: (w, p, r) => ipc.invoke(c.review, w, p, r),
    withdraw: (w, a, r) => ipc.invoke(c.withdraw, w, a, r),
    localStatus: (w) => ipc.invoke(c.localStatus, w),
    localAction: (w, a, v, x) => ipc.invoke(c.localAction, w, a, v, x),
  }
}
