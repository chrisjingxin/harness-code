/** 固定附件端口桥；只转发安全结果，不向页面传递Electron事件或IPC对象。 */
import type { IpcRenderer } from "electron"
import { attachmentChannels as channels, type AttachmentHost, type AttachmentTransferNotice } from "../shared/attachments-host.js"

export function createAttachmentHost(ipc: IpcRenderer): AttachmentHost {
  return {
    chooseFiles: (w, p, source) => ipc.invoke(channels.choose, w, p, source),
    upload: (w, p, selection, operation) => ipc.invoke(channels.upload, w, p, selection, operation),
    cancel: async operation => { await ipc.invoke(channels.cancel, operation) },
    list: (w, p, query) => ipc.invoke(channels.list, w, p, query),
    read: (w, p, id) => ipc.invoke(channels.read, w, p, id),
    preview: (w, p, id) => ipc.invoke(channels.preview, w, p, id),
    save: (w, p, id) => ipc.invoke(channels.save, w, p, id),
    remove: (w, p, id) => ipc.invoke(channels.remove, w, p, id),
    onNotice: listener => {
      const receive = (_event: unknown, notice: AttachmentTransferNotice) => listener(notice)
      ipc.on(channels.notice, receive)
      return () => { ipc.removeListener(channels.notice, receive) }
    },
  }
}
