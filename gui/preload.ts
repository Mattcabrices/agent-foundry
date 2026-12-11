/** Bridge between the window and the main process: one call function and a few event channels. */
import { contextBridge, ipcRenderer, webUtils } from 'electron';

const CHANNELS = ['foundry:notify', 'foundry:ops', 'foundry:task-created', 'foundry:lead', 'foundry:lead-partial', 'foundry:find'] as const;

contextBridge.exposeInMainWorld('foundry', {
  call: async (name: string, payload?: unknown) => {
    const r = await ipcRenderer.invoke('foundry:api', name, payload);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  },
  /** The disk path of a dropped file (empty for pasted data). */
  pathForFile: (f: File) => webUtils.getPathForFile(f),
  on: (channel: (typeof CHANNELS)[number], cb: (payload: any) => void) => {
    if (!CHANNELS.includes(channel)) throw new Error(`Unknown channel ${channel}`);
    const listener = (_e: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
