// Sandbox stub: loads the game's real UI from its install with the real game's window settings,
// but with no Steam, no IPC and no access to your real saves (a separate userData folder). Its
// preload only exposes the page zoom, for testing the game's UI Zoom setting. See dev/README.md.
//   RDSandbox.exe --remote-debugging-port=39223 [--sandbox-userdata=<folder>] [--game=<index.html>]
const { app, BrowserWindow } = require('electron');
const path = require('path');

const arg = name => {
  const a = process.argv.find(s => s.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
app.setPath('userData', arg('sandbox-userdata') || path.join(__dirname, 'userdata'));
const GAME = arg('game') ||
  'C:/Program Files (x86)/Steam/steamapps/common/Rejected Draft/resources/app.asar/dist/index.html';

// Keep rendering while the window is in the background, as the real game effectively does.
['disable-renderer-backgrounding', 'disable-background-timer-throttling',
  'disable-backgrounding-occluded-windows'].forEach(s => app.commandLine.appendSwitch(s));
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// What steamworks.js electronEnableSteamOverlay() adds in the real game:
app.commandLine.appendSwitch('in-process-gpu');
app.commandLine.appendSwitch('disable-direct-composition');
app.commandLine.appendSwitch('ui-disable-partial-swap');
// The Steam overlay keeps the real game repainting; do the same so screenshots stay fresh.
app.on('browser-window-created', (_, bw) => {
  const t = setInterval(() => {
    if (bw.isDestroyed()) clearInterval(t);
    else if (!bw.webContents.isPainting()) bw.webContents.invalidate();
  }, 1000 / 60);
});

app.whenReady().then(() => {
  const w = new BrowserWindow({
    width: 1728, height: 972, minWidth: 800, minHeight: 600, title: 'RD Sandbox',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), devTools: false,
      nodeIntegration: false, contextIsolation: true, backgroundThrottling: false,
    },
  });
  w.setMenu(null);
  w.loadFile(GAME);
});
app.on('window-all-closed', () => app.quit());
