const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('crop', {
  commit: (rect) => ipcRenderer.send('crop-commit', rect),
  cancel: () => ipcRenderer.send('crop-cancel'),
})
