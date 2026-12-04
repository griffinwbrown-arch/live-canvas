const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('crop', {
  commit: (rect) => ipcRenderer.send('crop-commit', rect),
  cancel: () => ipcRenderer.send('crop-cancel'),
  onPicture: (handler) => {
    ipcRenderer.on('crop-picture', (_, picture) => handler(picture))
  },
})
