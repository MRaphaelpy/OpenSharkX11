import { contextBridge, ipcRenderer } from 'electron'

const api = {
  // janela
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close'),

  // dispositivo
  connect: (mode?: 'wireless' | 'wired' | 'bluetooth'): Promise<{ok:boolean,mode?:string,error?:string}> => ipcRenderer.invoke('device:connect', mode),
  disconnect: () => ipcRenderer.invoke('device:disconnect'),
  battery: (): Promise<number|null> => ipcRenderer.invoke('device:battery'),

  // [BUG-6] listeners retornam função de cleanup para evitar acúmulo em HMR
  onBattery: (cb: (pct: number) => void) => {
    const h = (_: unknown, pct: number) => cb(pct)
    ipcRenderer.on('mouse:battery', h)
    return () => ipcRenderer.off('mouse:battery', h)
  },
  onDpiStage: (cb: (stage: number) => void) => {
    const h = (_: unknown, stage: number) => cb(stage)
    ipcRenderer.on('mouse:dpiStage', h)
    return () => ipcRenderer.off('mouse:dpiStage', h)
  },
  onDisconnected: (cb: () => void) => {
    const h = () => cb()
    ipcRenderer.on('mouse:disconnected', h)
    return () => ipcRenderer.off('mouse:disconnected', h)
  },
  onTraySearch: (cb: () => void) => {
    const h = () => cb()
    ipcRenderer.on('tray:search', h)
    return () => ipcRenderer.off('tray:search', h)
  },

  // config
  getConfig: () => ipcRenderer.invoke('config:get'),
  applyConfig: (patch: object) => ipcRenderer.invoke('config:apply', patch),
  resetConfig: () => ipcRenderer.invoke('config:reset'),

  // perfis
  profilesList: (): Promise<string[]> => ipcRenderer.invoke('profiles:list'),
  profilesSave: (name: string, cfg?: object): Promise<string[]> => ipcRenderer.invoke('profiles:save', name, cfg),
  profilesLoad: (name: string) => ipcRenderer.invoke('profiles:load', name),
  profilesDelete: (name: string): Promise<string[]> => ipcRenderer.invoke('profiles:delete', name),

  // ── BLE (Windows Bluetooth via Web Bluetooth API) ──
  // Main → Renderer: request BLE GATT connection
  onBleConnect: (cb: () => void) => {
    const h = () => cb()
    ipcRenderer.on('ble:connect', h)
    return () => ipcRenderer.off('ble:connect', h)
  },
  // Main → Renderer: write data to GATT fee3
  onBleWrite: (cb: (data: number[]) => void) => {
    const h = (_: unknown, data: number[]) => cb(data)
    ipcRenderer.on('ble:write', h)
    return () => ipcRenderer.off('ble:write', h)
  },
  // Main → Renderer: disconnect BLE
  onBleDisconnect: (cb: () => void) => {
    const h = () => cb()
    ipcRenderer.on('ble:disconnect', h)
    return () => ipcRenderer.off('ble:disconnect', h)
  },
  // Renderer → Main: report BLE events
  bleReady: () => ipcRenderer.send('ble:ready'),
  bleFailed: (error: string) => ipcRenderer.send('ble:failed', error),
  bleWriteDone: () => ipcRenderer.send('ble:write-done'),
  bleWriteError: (error: string) => ipcRenderer.send('ble:write-error', error),
  bleBattery: (pct: number) => ipcRenderer.send('ble:battery', pct),
  bleDpiStage: (stage: number) => ipcRenderer.send('ble:dpi-stage', stage),
  bleDisconnected: () => ipcRenderer.send('ble:disconnected'),
  bleLog: (msg: string) => ipcRenderer.send('ble:log', msg),
}

try {
  contextBridge.exposeInMainWorld('api', api)
  console.log('[preload] window.api exposto com sucesso')
} catch (e) {
  console.error('[preload] FALHA ao expor window.api:', e)
}
