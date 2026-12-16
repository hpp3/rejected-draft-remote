// Sandbox only: exposes Electron's renderer zoom (what the real game's preload uses) under a
// private name, so tests can zoom the page like the game's UI Zoom setting does.
const { contextBridge, webFrame, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('__sbZoom', f => webFrame.setZoomFactor(f));

// With --sandbox-saves (see main.js), the game finds save slots and runs as its Steam version.
// It also zooms through Electron then, as the real game does.
if (ipcRenderer.sendSync('sb:saves-enabled')) {
  const call = (...a) => ipcRenderer.invoke('sb:saves', ...a);
  contextBridge.exposeInMainWorld('electron', {
    saves: {
      listSlots: (profile, max) => call('list', profile, max),
      readSave: (profile, slot) => call('read', profile, slot),
      writeSave: (profile, slot, data) => call('write', profile, slot, data),
      deleteSave: (profile, slot) => call('delete', profile, slot),
      writeSlotName: (profile, slot, name) => call('name', profile, slot, name),
      readLastSlot: profile => call('readLast', profile),
      writeLastSlot: (profile, slot) => call('writeLast', profile, slot),
    },
    setZoomFactor: f => webFrame.setZoomFactor(f),
  });
}
