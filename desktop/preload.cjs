// The only doors between her page and the desktop window: where the cursor is, whether she
// catches the mouse or takes keyboard focus, and a one-shot screenshot for "Look at screen".
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hagemiDesktop', {
  setInteractive: value => ipcRenderer.send('hagemi:interactive', !!value),
  setFocus: value => ipcRenderer.send('hagemi:focus', !!value),
  setLabels: labels => ipcRenderer.send('hagemi:labels', labels && typeof labels === 'object' ? labels : {}),
  capture: () => ipcRenderer.invoke('hagemi:capture'),
  shortcut: () => ipcRenderer.invoke('hagemi:shortcut'),
  onCursor: callback => ipcRenderer.on('hagemi:cursor', (_event, point) => callback(point)),
  onCommand: callback => ipcRenderer.on('hagemi:command', (_event, name) => callback(name)),
  onDisplay: callback => ipcRenderer.on('hagemi:display', (_event, id) => callback(id)),
});
