const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('desktop', {
  sources: (includePreviews) => ipcRenderer.invoke('sources', includePreviews === true),
  selectSource: (id, offer) => ipcRenderer.invoke('select-source', id, offer),
  setControl: (id) => ipcRenderer.invoke('set-control', id),
  pointerInput: (event) => ipcRenderer.invoke('pointer-input', event),
  displays: () => ipcRenderer.invoke('displays'),
  moveTo: (id) => ipcRenderer.invoke('move-to', id),
  windowState: () => ipcRenderer.invoke('window-state'),
  windowAction: (action) => ipcRenderer.invoke('window-action', action),
  onWindowState: (handler) => {
    const listener = (_, value) => handler(value)
    ipcRenderer.on('window-state', listener)
    return () => ipcRenderer.removeListener('window-state', listener)
  },
  cropScreen: () => ipcRenderer.invoke('crop-screen'),
  snipScreen: () => ipcRenderer.invoke('snip-screen'),
  captureReady: () => ipcRenderer.invoke('capture-ready'),
  prepareCopy: (data) => ipcRenderer.invoke('prepare-copy-image', data),
  copy: (data) => ipcRenderer.invoke('copy-image', data),
  beginSave: () => ipcRenderer.invoke('begin-save'),
  save: (token, data) => ipcRenderer.invoke('save-image', token, data),
  clipboardImage: () => ipcRenderer.invoke('clipboard-image'),
  onCapture: (handler) => {
    const listener = (_, value) => handler(value)
    ipcRenderer.on('capture', listener)
    return () => ipcRenderer.removeListener('capture', listener)
  },
  onCommand: (handler) => {
    const listener = (_, value) => handler(value)
    ipcRenderer.on('command', listener)
    return () => ipcRenderer.removeListener('command', listener)
  },
})
