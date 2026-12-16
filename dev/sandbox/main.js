// Sandbox stub: loads the game's real UI from its install with the real game's window settings,
// but with no Steam, no IPC and no access to your real saves (a separate userData folder). Its
// preload only exposes the page zoom, for testing the game's UI Zoom setting, and save slots if
// asked for (--sandbox-saves). See dev/README.md.
//   RDSandbox.exe --remote-debugging-port=39223 [--sandbox-userdata=<folder>] [--sandbox-saves=<folder>]
//                 [--game=<index.html>]
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');

const arg = name => {
  const a = process.argv.find(s => s.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
app.setPath('userData', arg('sandbox-userdata') || path.join(__dirname, 'userdata'));

// --sandbox-saves=<folder>: run as the Steam version, with its save slots kept as files in that
// folder (<folder>\steam\slot-1.json and so on, laid out like the real game's saves folder). Put
// a COPY of a real slot file there to test with your own progress; the sandbox only ever writes
// inside this folder. Without it the game runs as its web version, with a save in userData.
const SAVES = arg('sandbox-saves');
ipcMain.on('sb:saves-enabled', e => { e.returnValue = !!SAVES; });
if (SAVES) {
  const file = (profile, name) => {
    if (!/^[a-z-]+$/.test(profile)) throw new Error(`bad profile ${profile}`);
    const dir = path.join(SAVES, profile);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, name);
  };
  const slot = s => {
    if (!Number.isInteger(s) || s < 1 || s > 9) throw new Error(`bad slot ${s}`);
    return `slot-${s}`;
  };
  const read = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
  // What the slot picker shows about a slot, from the file (base64 JSON: {state, version, meta}).
  const summary = (profile, s) => {
    const info = { slot: s, name: read(file(profile, `${slot(s)}.name.txt`)) || null, exists: false,
      compatible: false, profile: null, gameVersion: null, savedAt: null, language: null, gameMode: null,
      hasStandardArtistDefeat: null, totalReincarnations: null, uniqueArtistsDefeated: null,
      totalUniverseClears: null, totalQuintessenceGained: null, glossaryRarityCounts: null };
    const raw = read(file(profile, `${slot(s)}.json`));
    if (raw == null) return info;
    info.exists = true;
    try {
      const { state = {}, meta = {} } = JSON.parse(Buffer.from(raw.trim(), 'base64').toString('utf8'));
      const p = meta.profile ?? state.saveProfile ?? null;
      Object.assign(info, { profile: p, compatible: p === profile, gameVersion: meta.gameVersion ?? null,
        savedAt: meta.savedAt ?? null, language: state.language ?? null, gameMode: state.gameMode ?? null,
        hasStandardArtistDefeat: state.hasStandardArtistDefeat ?? null });
    } catch { info.corrupted = true; }
    return info;
  };
  ipcMain.handle('sb:saves', (_, op, profile, s, data) => {
    switch (op) {
      case 'list': return Array.from({ length: Math.min(9, s) }, (_, i) => summary(profile, i + 1));
      case 'read': return read(file(profile, `${slot(s)}.json`));
      case 'write': fs.writeFileSync(file(profile, `${slot(s)}.json`), String(data)); return true;
      case 'delete': fs.rmSync(file(profile, `${slot(s)}.json`), { force: true }); return true;
      case 'name': fs.writeFileSync(file(profile, `${slot(s)}.name.txt`), String(data ?? '')); return true;
      case 'readLast': { const n = Number(read(file(profile, 'last-slot.txt'))); return Number.isInteger(n) && n > 0 ? n : null; }
      case 'writeLast': fs.writeFileSync(file(profile, 'last-slot.txt'), String(slot(s).slice(5))); return true;
      default: throw new Error(`unknown op ${op}`);
    }
  });
}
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
