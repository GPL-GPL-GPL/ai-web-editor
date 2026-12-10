// Runs in the renderer's isolated world. Exposes a single `window.app`
// bridge to the shell renderer.

import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC,
  type AgentEvent,
  type AgentStatus,
  type AppState,
  type AppWarning,
  type DevServerLog,
  type EditRecord,
  type ProjectInfo,
  type SetupProgress,
} from '../types';

contextBridge.exposeInMainWorld('app', {
  // request/response
  listProjects: (): Promise<ProjectInfo[]> => ipcRenderer.invoke(IPC.app.listProjects),
  launchProject: (p: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.app.launchProject, { path: p }),
  stopProject: (): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.app.stopProject),
  getState: (): Promise<AppState> => ipcRenderer.invoke(IPC.app.getState),
  cancelEdit: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.app.cancelEdit),
  setPickMode: (on: boolean): void => {
    ipcRenderer.send(IPC.pickMode.set, { on });
  },
  listHistory: (): Promise<EditRecord[]> => ipcRenderer.invoke(IPC.history.list),
  reopenHistory: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.history.reopen, { id }),

  // event subscriptions
  onSetupProgress: (cb: (p: SetupProgress) => void): void => {
    ipcRenderer.on(IPC.setup.progress, (_e, p: SetupProgress) => cb(p));
  },
  onDevServerLog: (cb: (l: DevServerLog) => void): void => {
    ipcRenderer.on(IPC.devServer.log, (_e, l: DevServerLog) => cb(l));
  },
  onAgentEvent: (cb: (e: AgentEvent) => void): void => {
    ipcRenderer.on(IPC.agent.event, (_e, evt: AgentEvent) => cb(evt));
  },
  onAgentStatus: (cb: (s: AgentStatus) => void): void => {
    ipcRenderer.on(IPC.agent.status, (_e, s: AgentStatus) => cb(s));
  },
  onHistoryUpdated: (cb: (list: EditRecord[]) => void): void => {
    ipcRenderer.on(IPC.history.updated, (_e, list: EditRecord[]) => cb(list));
  },
  onPickModeChanged: (cb: (on: boolean) => void): void => {
    ipcRenderer.on(IPC.pickMode.changed, (_e, payload: { on: boolean }) => cb(payload.on));
  },
  onAppWarning: (cb: (w: AppWarning) => void): void => {
    ipcRenderer.on(IPC.app.warning, (_e, w: AppWarning) => cb(w));
  },
});
