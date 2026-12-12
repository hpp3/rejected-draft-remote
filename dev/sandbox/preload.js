// Sandbox only: exposes Electron's renderer zoom (what the real game's preload uses) under a
// private name, so tests can zoom the page like the game's UI Zoom setting does.
const { contextBridge, webFrame } = require('electron');
contextBridge.exposeInMainWorld('__sbZoom', f => webFrame.setZoomFactor(f));
