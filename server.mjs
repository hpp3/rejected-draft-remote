// Rejected Draft Remote: a bridge between the game's Chrome DevTools Protocol port (localhost only)
// and a phone browser. The phone reports its viewport; the bridge makes the game lay out its own
// mobile layout at exactly that size (device emulation). Then, in one of two display modes:
//
//  * native (default): a recorder (rrweb) injected into the running page streams the game's HTML
//    and every change to it; the phone rebuilds and draws that HTML itself, loading the game's
//    images and fonts from this bridge. Scrolling happens on the phone; taps go back pinned to
//    the element that was touched.
//  * picture: WebP screenshots at the phone's resolution, with touches replayed by position.
//
// Nothing in the game's code or files is changed: the recorder lives only in the running page.
//
//   node server.mjs [--host 127.0.0.1] [--port 8787] [--cdp-port 39222]
//
// The game must be started with --remote-debugging-port=39222 (Steam launch options). The port is
// deliberately not Chrome's usual 9222, which adb forwarding and other browsers tend to claim.

import http from 'node:http';
import net from 'node:net';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const RRWEB = path.join(ROOT, 'node_modules', '@rrweb');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const DEFAULTS = { host: '127.0.0.1', port: 8787, cdpPort: 39222, steamAppId: '4574820', gameExe: 'Rejected Draft.exe' };

// ---------------------------------------------------------------- config

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) continue;
    const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    out[key] = m[2] ?? argv[++i];
  }
  return out;
}

function loadConfig() {
  // config.json holds the token plus any settings you add by hand; defaults stay in this file.
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { /* first run */ }
  if (!saved.token) {
    saved = { ...saved, token: crypto.randomBytes(18).toString('base64url') };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(saved, null, 2) + '\n');
  }
  const cfg = { ...DEFAULTS, ...saved, ...parseArgs(process.argv.slice(2)) };
  cfg.port = Number(cfg.port);
  cfg.cdpPort = Number(cfg.cdpPort);
  return cfg;
}

const cfg = loadConfig();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : lo));

// ---------------------------------------------------------------- CDP client (Node's built-in WebSocket)

class CdpSession {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = new Promise(resolve => {
      this.ws.addEventListener('close', () => {
        for (const p of this.pending.values()) p.reject(new Error('CDP connection closed'));
        this.pending.clear();
        resolve();
      });
    });
    this.ws.addEventListener('message', e => {
      const m = JSON.parse(e.data);
      if (m.id) {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
      } else if (m.method) {
        this.handlers.get(m.method)?.(m.params);
      }
    });
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('CDP connect failed')), { once: true });
    });
  }
  send(method, params = {}) {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP not open'));
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`${method} timed out`)); }, 10000);
    });
  }
  on(method, fn) { this.handlers.set(method, fn); }
  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

// ---------------------------------------------------------------- game link

const game = {
  cdp: null,
  zoom: 1,               // the game's UI zoom, which touches are adjusted for (see unzoom)
  state: 'starting',     // starting | not-running | no-debug | connected
  emu: null,             // the emulation currently applied: {w, h, dsf, quality}
  emuKey: null,
};

const STATUS_TEXT = {
  'starting': 'Looking for the game…',
  'not-running': "Rejected Draft isn't running on the PC.",
  'no-debug': 'Rejected Draft is running, but without the remote flag. Add --remote-debugging-port=' +
    cfg.cdpPort + ' to its Steam launch options, then restart the game.',
  'connected': 'Connected to Rejected Draft.',
};

// The phone page as this bridge serves it, with its version written in. A page whose version
// differs from the one the bridge reports reloads itself, so updates reach phones without anyone
// closing the page by hand. A phone can also bring back an old copy: Android reopens a page it had
// unloaded from Chrome's cache without asking the bridge. So the page is sent with no-store, which
// keeps it out of the cache, and copies from before pages knew their version are told to reload.
const PAGE_FILE = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const PAGE_VERSION = crypto.createHash('sha256').update(PAGE_FILE).digest('hex').slice(0, 12);
const PAGE_HTML = Buffer.from(PAGE_FILE.split('__RDR_PAGE_VERSION__').join(PAGE_VERSION));

function statusMsg() {
  return { t: 'status', state: game.state, msg: STATUS_TEXT[game.state], page: PAGE_VERSION };
}

function setState(state) {
  if (game.state === state) return;
  game.state = state;
  log('game:', state);
  broadcast(statusMsg());
}

async function findTarget() {
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.cdpPort}/json/list`, { signal: AbortSignal.timeout(1500) });
    const list = await res.json();
    const pages = list.filter(t => t.type === 'page');
    return pages.find(t => /\/dist\/index\.html/.test(t.url)) ||
      pages.find(t => t.title === 'Rejected Draft') || null;
  } catch {
    return null;
  }
}

function isGameRunning() {
  return new Promise(resolve => {
    execFile('tasklist', ['/FI', `IMAGENAME eq ${cfg.gameExe}`, '/NH', '/FO', 'CSV'], { windowsHide: true },
      (err, stdout) => resolve(!err && stdout.toLowerCase().includes(cfg.gameExe.toLowerCase())));
  });
}

async function gameLoop() {
  for (;;) {
    const target = await findTarget();
    if (!target) {
      setState((await isGameRunning()) ? 'no-debug' : 'not-running');
      await sleep(2000);
      continue;
    }
    const cdp = new CdpSession(target.webSocketDebuggerUrl);
    try {
      await cdp.open();
    } catch (e) {
      log('could not attach:', e.message);
      await sleep(2000);
      continue;
    }
    game.cdp = cdp;
    game.emu = game.emuKey = null;
    latest = lastData = null;
    setGameFiles(target.url);
    try {
      await attachNative(cdp);
    } catch (e) {
      log('native view unavailable:', e.message);
    }
    setState('connected');
    refresh();
    applying = applying.then(() => repairViewSize(cdp)).catch(e => log('could not check the PC window size:', e.message));
    await cdp.closed;
    game.cdp = null;
    game.emu = game.emuKey = null;
    native.recording = false;
    clearTimeout(captureTimer);
    captureTimer = null;
    log('game connection closed');
    await sleep(1000);
  }
}

function launchGame() {
  if (game.state !== 'not-running') return;
  log('launching the game through Steam');
  // steam://rungameid uses the game's Steam launch options, so the remote flag is included.
  spawn('explorer.exe', [`steam://rungameid/${cfg.steamAppId}`], { detached: true, stdio: 'ignore' }).unref();
}

// ---------------------------------------------------------------- viewers (phones)

const viewers = new Set();
let controller = null;   // the viewer whose screen size the game is laid out for
let viewerSeq = 0;
let releaseTimer = null;

// res scales the rendering against the phone's own pixel density; webp is the encoder quality.
const QUALITY = {
  saver: { res: 0.5, webp: 55 },
  balanced: { res: 0.75, webp: 65 },
  sharp: { res: 1, webp: 75 },
};

function sanitizePrefs(p = {}) {
  return {
    // Pages from before the native view don't send a mode; they only understand pictures.
    mode: p.mode === 'native' ? 'native' : 'picture',
    scale: clamp(p.scale ?? 1, 0.5, 1.6),
    fps: clamp(p.fps ?? 10, 1, 20),          // right after a touch
    idleFps: clamp(p.idleFps ?? 2, 0.5, 10), // the rest of the time
    quality: QUALITY[p.quality] ? p.quality : 'balanced',
    marks: p.marks === true,                 // tap marks, native view only
  };
}

function send(v, msg) {
  if (v.ws.readyState === 1) v.ws.send(JSON.stringify(msg));
}

function broadcast(msg) {
  for (const v of viewers) send(v, msg);
}

function activeViewers() {
  return [...viewers].filter(v => !v.paused && v.vp);
}

function pickController() {
  if (controller && viewers.has(controller) && !controller.paused && controller.vp) return controller;
  const active = activeViewers();
  controller = active.length ? active[active.length - 1] : null;
  return controller;
}

function desiredEmulation(v) {
  const s = v.prefs.scale;                         // >1 = bigger UI, <1 = more content
  const w = Math.round(clamp(v.vp.w / s, 240, 2400));
  const h = Math.round(clamp(v.vp.h / s, 240, 2400));
  const q = QUALITY[v.prefs.quality];
  // In native mode the phone draws everything itself, so the PC needn't render sharp pixels.
  const dsf = v.prefs.mode === 'native' ? 1 : Math.round(clamp(v.vp.dpr * s * q.res, 1, 4) * 100) / 100;
  return { w, h, dsf, quality: q.webp, mode: v.prefs.mode };
}

const pictureMode = () => pickController()?.prefs.mode === 'picture';

let applying = Promise.resolve();
function refresh() {
  applying = applying.then(applyState).catch(e => log('apply failed:', e.message));
  return applying;
}

async function applyState() {
  const cdp = game.cdp;
  if (!cdp) return;
  const ctl = pickController();
  if (ctl) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
    const want = desiredEmulation(ctl);
    const key = JSON.stringify(want);
    if (key !== game.emuKey) {
      const before = game.emuKey ? null : await layoutRatio(cdp);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: want.w, height: want.h, deviceScaleFactor: want.dsf, mobile: true,
      });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      if (before) await measureZoom(cdp, before);
      if (!game.emuKey) {
        log(`emulating a ${want.w}x${want.h} phone screen (PC window shows the phone layout)`);
        await parkMouse(cdp);
      }
      game.emu = want;
      game.emuKey = key;
      lastData = null;
      broadcast({ t: 'viewport', w: want.w, h: want.h });
    }
    if (want.mode === 'picture') scheduleCapture(true);
    else { clearTimeout(captureTimer); captureTimer = null; }
  } else {
    clearTimeout(captureTimer);
    captureTimer = null;
    // Keep the phone layout for a while if a phone is only backgrounded, so coming back is instant.
    if (game.emuKey && !releaseTimer) {
      releaseTimer = setTimeout(() => { releaseTimer = null; refreshRelease(); }, viewers.size ? 60000 : 3000);
    }
  }
  await updateRecording(cdp);
}

function refreshRelease() {
  return applying = applying.then(async () => {
    const cdp = game.cdp;
    if (!cdp || !game.emuKey || pickController()) return;
    await waitForCapture();
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
    game.emu = game.emuKey = null;
    log('no phone watching: PC window back to its normal layout');
    await repairViewSize(cdp).catch(e => log('could not check the PC window size:', e.message));
  });
}

// After screenshots were taken under the phone layout, undoing it can leave the phone-sized view
// as the window's real size, with the game drawn in a narrow strip of its window until the window
// is resized. A screenshot still in flight makes it certain, so undoing waits for that; but it has
// also happened with none in flight (seen on the real game). So when the bridge connects (a bridge
// that was killed undid nothing) and whenever it undoes the phone layout, the page's size is
// compared with the game window's and reset if they differ.
async function waitForCapture() {
  while (captureDone) await captureDone;
}

function gameWindowSize() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const ps = `$ErrorActionPreference = 'Stop'
Add-Type -Namespace RDR -Name U -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool GetClientRect(System.IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern uint GetDpiForWindow(System.IntPtr h);
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct RECT { public int L, T, R, B; }
'@
[void][RDR.U]::SetProcessDPIAware()
$owner = (Get-NetTCPConnection -LocalPort ${cfg.cdpPort} -State Listen | Select-Object -First 1).OwningProcess
$h = (Get-Process -Id $owner).MainWindowHandle
$r = New-Object RDR.U+RECT
[void][RDR.U]::GetClientRect($h, [ref]$r)
"$($r.R - $r.L) $($r.B - $r.T) $([RDR.U]::GetDpiForWindow($h))"`;
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 20000, windowsHide: true }, (err, out) => {
        const [w, h, dpi] = String(out || '').trim().split(/\s+/).map(Number);
        if (err || !(w > 100 && h > 100 && dpi > 0)) return resolve(null);   // e.g. minimized
        const scale = dpi / 96;
        resolve({ w: w / scale, h: h / scale, scale });
      });
  });
}

async function repairViewSize(cdp) {
  if (game.cdp !== cdp || game.emuKey) return;
  const win = await gameWindowSize();
  if (!win || game.cdp !== cdp || game.emuKey) return;
  const pg = await evalPage(cdp, '({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })');
  if (!pg || game.emuKey) return;
  const zoom = pg.dpr / win.scale;                 // the game's own UI zoom
  if (Math.abs(pg.w * zoom - win.w) <= 4 && Math.abs(pg.h * zoom - win.h) <= 4) return;
  await cdp.send('Emulation.setVisibleSize', { width: Math.ceil(win.w - 0.01), height: Math.ceil(win.h - 0.01) });
  log(`PC window: the game was drawn at ${pg.w}x${pg.h} inside its window; restored its full-window layout`);
}

// ---------------------------------------------------------------- frames
// Chromium's screencast renders at the PC monitor's scale, which looks blurry on a phone, so
// frames are WebP screenshots at the phone's own density instead: quick for a few seconds after
// the phone touches something, slow the rest of the time, and never re-sent when nothing changed.

const ACTIVE_MS = 3000;
let latest = null;       // newest frame, with an 8-byte header
let latestSeq = 0;
let lastData = null;
let captureTimer = null;
let capturing = false;
let lastCaptureAt = 0;
let lastInputAt = 0;
const stats = {
  captures: 0, unchanged: 0, framesSent: 0, bytesSent: 0, captureMs: 0,
  nativeBatches: 0, nativeBytes: 0, nativeSnapshots: 0,
  flowGestures: 0,       // pans and pinches of a graph done on the phone (see 'mflow')
};

// When the phone's density differs from the PC screen's, Chromium briefly zooms the page during
// each screenshot, and a touch it handles in that moment lands in the wrong place (shrunk by the
// ratio of the two densities: 0.79x for a 1.58x phone on a 125% monitor). So injected touches
// and screenshots take turns: input waits for the screenshot in flight, and a screenshot waits
// until pending input, and the click a lifted finger produces, have been handled.
let captureDone = null;          // settles when the screenshot in flight finishes
let pointerBusy = 0, pointerQuietUntil = 0, pointerChain = Promise.resolve();
const POINTER_SETTLE_MS = 80;

// The game's UI zoom (Electron's page zoom; 1.15 for 115%). With the phone layout applied, the
// layout ignores it but Chromium still multiplies input positions by it: a touch sent to (200, 300)
// arrives at (230, 345). So every position sent is divided by it first. The page can't report it
// then, so it's measured as the phone layout goes on: device pixels per CSS pixel are screen
// scaling × zoom without the phone layout, and screen scaling alone with it.
async function layoutRatio(cdp) {
  const m = await cdp.send('Page.getLayoutMetrics').catch(() => null);
  const r = m && m.layoutViewport.clientWidth / m.cssLayoutViewport.clientWidth;
  return Number.isFinite(r) && r > 0 ? r : null;
}

async function measureZoom(cdp, before) {
  const after = await layoutRatio(cdp);
  const z = after && before / after;
  setZoom(Number.isFinite(z) && z > 0.25 && z < 5 ? z : 1, 'measured');
}

function setZoom(z, how) {
  z = Math.round(z * 1000) / 1000;
  if (Math.abs(z - 1) < 0.005) z = 1;
  if (z === game.zoom) return;
  game.zoom = z;
  log(`PC: the game's UI zoom is ${Math.round(z * 100)}% (${how}); touches are adjusted for it`);
}

function unzoom(params) {
  const z = game.zoom || 1;
  if (z === 1) return params;
  const out = { ...params };
  if (Number.isFinite(out.x)) out.x /= z;
  if (Number.isFinite(out.y)) out.y /= z;
  if (Array.isArray(out.touchPoints)) out.touchPoints = out.touchPoints.map(p => ({ ...p, x: p.x / z, y: p.y / z }));
  return out;
}

// A long press reaches the game as a right-click, which leaves the PC's mouse pointer resting on
// what was pressed. Chromium keeps hovering whatever is under a resting pointer, also as the page
// scrolls under it, so a card that shows its details on hover would pass that look on to each card
// scrolled into its place. Moving the pointer off the page once the finger lifts (and when a phone
// connects, in case it was left there before) stops that; touches don't count as a resting pointer.
// Not at once: the game's tooltips show while a finger or pointer is on their item and close when
// one leaves it, so a tooltip held open would close at the long press.
const PARK_MOUSE = { type: 'mouseMoved', x: -1, y: -1, button: 'none', buttons: 0 };
const parkMouse = cdp => cdp.send('Input.dispatchMouseEvent', PARK_MOUSE).catch(() => {});

function sendPointer(cdp, method, params, settles = false) {
  pointerBusy++;
  pointerChain = pointerChain.then(async () => {
    while (captureDone) await captureDone;
    try { await cdp.send(method, unzoom(params)); }
    catch (e) { if (method === 'Input.dispatchTouchEvent') log('touch failed:', e.message); }
    finally {
      pointerBusy--;
      if (settles) pointerQuietUntil = Date.now() + POINTER_SETTLE_MS;
    }
  });
}

function scheduleCapture(reschedule = false) {
  if (capturing) return;             // capture() schedules the next one when it finishes
  if (reschedule) { clearTimeout(captureTimer); captureTimer = null; }
  if (captureTimer) return;
  const ctl = pickController();
  if (!game.cdp || !game.emu || !ctl || ctl.prefs.mode !== 'picture') return;
  const active = Date.now() - lastInputAt < ACTIVE_MS;
  const interval = 1000 / (active ? ctl.prefs.fps : ctl.prefs.idleFps);
  captureTimer = setTimeout(capture, Math.max(0, lastCaptureAt + interval - Date.now()));
}

async function capture() {
  captureTimer = null;
  const cdp = game.cdp, emu = game.emu;
  if (!cdp || !emu || !pictureMode() || shuttingDown) return;
  const wait = pointerBusy ? 10 : pointerQuietUntil - Date.now();
  if (wait > 0) { captureTimer = setTimeout(capture, wait); return; }
  capturing = true;
  lastCaptureAt = Date.now();
  let release;
  captureDone = new Promise(r => { release = r; });
  try {
    const { data } = await cdp.send('Page.captureScreenshot', {
      format: 'webp', quality: emu.quality, optimizeForSpeed: true,
    });
    stats.captures++;
    stats.captureMs += Date.now() - lastCaptureAt;
    if (data === lastData) stats.unchanged++;
    if (data !== lastData && emu === game.emu) {
      lastData = data;
      // Header: uint16 css width, uint16 css height, uint8 format (1 = webp), 3 reserved bytes.
      const header = Buffer.alloc(8);
      header.writeUInt16LE(emu.w, 0);
      header.writeUInt16LE(emu.h, 2);
      header.writeUInt8(1, 4);
      latest = Buffer.concat([header, Buffer.from(data, 'base64')]);
      latestSeq++;
      pump();
    }
  } catch (e) {
    if (game.cdp === cdp) log('capture failed:', e.message);
  }
  captureDone = null;
  release();
  capturing = false;
  scheduleCapture();
}

function pump() {
  if (!latest) return;
  for (const v of viewers) {
    // Skip a phone whose connection is backed up: it gets the newest frame once it drains.
    if (v.paused || v.prefs.mode !== 'picture' || v.sentSeq === latestSeq || v.ws.bufferedAmount > 384 * 1024) continue;
    v.ws.send(latest, { binary: true, compress: false });
    v.sentSeq = latestSeq;
    stats.framesSent++;
    stats.bytesSent += latest.length;
  }
}

// One console line a minute while streaming, so data use is visible on the PC.
setInterval(() => {
  if (stats.captures) {
    log(`last minute: sent ${stats.framesSent} frames, ${Math.round(stats.bytesSent / 1024)} KB ` +
      `(${stats.captures} captures, ${stats.unchanged} unchanged, avg ${Math.round(stats.captureMs / stats.captures)} ms)`);
  }
  if (stats.nativeBatches) {
    log(`last minute: sent ${stats.nativeBatches} page updates, ${Math.round(stats.nativeBytes / 1024)} KB ` +
      `before compression (${stats.nativeSnapshots} full snapshots)` +
      (stats.flowGestures ? `; ${stats.flowGestures} graph pans/zooms done on the phone` : ''));
  }
  Object.keys(stats).forEach(k => { stats[k] = 0; });
  for (const v of viewers) logHealth(v);
}, 60000);

// What each phone reports about how hard its page is working (with its pings, every 3 s), summed
// over the minute. A page that has slowed down shows here, next to what was done before it did.
const healthOf = v => v.health || (v.health = { pings: 0, a: 0, l: 0, lm: 0, sf: 0, rtts: [], packets: 0, lost: 0 });
function addHealth(v, h) {
  const num = (x, max) => (Number.isFinite(+x) ? clamp(+x, 0, max) : 0);
  const s = healthOf(v);
  s.pings++;
  if (Array.isArray(h.r)) s.rtts.push(...h.r.slice(0, 20).map(x => num(x, 600000)));
  s.a += num(h.a, 3600000);
  s.l += num(h.l, 3600000);
  s.lm = Math.max(s.lm, num(h.lm, 3600000));
  s.sf += num(h.sf, 1e6);
  if (h.heap != null) s.heap = num(h.heap, 1e5);
  if (h.els != null) s.els = num(h.els, 1e7);
}
function logHealth(v) {
  const s = v.health;
  if (!s || !s.pings) return;
  const secs = s.pings * 3, pct = s.a / secs / 10;
  log(`phone #${v.id}, last ${secs} s: applying page updates took ${pct < 10 ? pct.toFixed(1) : Math.round(pct)}% of its time; ` +
    `long tasks ${Math.round(s.l)} ms in all (longest ${Math.round(s.lm)} ms), ${s.sf} slow frames` +
    (s.heap != null ? `; JS memory ${s.heap} MB` : '') + (s.els != null ? `; ${s.els} elements in its view` : '') +
    (s.rtts.length ? `; round trip ${Math.round(median(s.rtts))} ms typical, ${Math.round(Math.max(...s.rtts))} ms worst` : '') +
    (s.packets ? `; ${s.lost} of ${s.packets} packets lost` : ''));
  v.health = null;
}
const median = list => [...list].sort((a, b) => a - b)[list.length >> 1];

// Packet loss between this PC and a phone that's watching. Neither a web page nor this bridge sees
// it in their own connection: lost packets are sent again, so they only show up as delays. Tailscale
// can tell: its ping command sends one small packet a second and reports each that isn't answered.
// It runs in batches, so one left behind by a killed bridge soon ends by itself.
const TAILSCALE = ['tailscale'];        // on the PATH, or else where its installer puts it
if (process.platform === 'win32') TAILSCALE.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'));
if (process.platform === 'darwin') TAILSCALE.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
const LOSS_WINDOW = 30;                 // packets
// The phone's Tailscale address, if it has one. "tailscale serve" passes connections on from this
// PC itself and names the phone in a header.
function tailscaleAddress(req) {
  let a = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (a === '127.0.0.1' || a === '::1') a = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
  const v4 = /^100\.(\d+)\./.exec(a);
  return net.isIP(a) && (v4 ? +v4[1] >= 64 && +v4[1] <= 127 : /^fd7a:115c:a1e0:/i.test(a)) ? a : null;
}
function watchLoss(v) {
  if (v.lossProbe || !v.peer || !TAILSCALE.length) return;
  const exe = TAILSCALE[0];
  const p = v.lossProbe = spawn(exe, ['ping', '--c=20', '--until-direct=false', '--timeout=2s', v.peer],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let worked = false;
  const onLine = line => {
    const lost = /timed out/.test(line);
    if (v.lossProbe !== p || (!lost && !/^pong /.test(line))) return;
    worked = true;
    v.packets.push(lost ? 1 : 0);
    if (v.packets.length > LOSS_WINDOW) v.packets.shift();
    const s = healthOf(v);
    s.packets++;
    if (lost) s.lost++;
  };
  for (const input of [p.stdout, p.stderr]) readline.createInterface({ input }).on('line', onLine);
  p.on('error', () => {                 // not there: try the next place (with the phone's next ping)
    if (TAILSCALE[0] === exe) TAILSCALE.shift();
    if (v.lossProbe === p) v.lossProbe = null;
  });
  p.on('close', () => {
    if (v.lossProbe !== p) return;
    v.lossProbe = null;
    if (!worked) v.peer = null;         // it can't ping this phone: don't keep trying
  });
}
function stopWatchingLoss(v) {
  const p = v.lossProbe;
  v.lossProbe = null;
  v.packets = [];
  if (p) p.kill();
}
setInterval(pump, 50);

// ---------------------------------------------------------------- game files, for the native view
// The game page loads its CSS, images and fonts from file:// URLs inside its app.asar. The phone
// can't reach those, so the bridge rewrites them to /game/... and serves them read-only from the
// same place. Only the folder holding the game's index.html (its "dist") is served.

class AsarArchive {
  constructor(file) {
    this.file = file;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(16);
      fs.readSync(fd, head, 0, 16, 0);
      const headerSize = head.readUInt32LE(4);
      const jsonLen = head.readUInt32LE(12);
      const json = Buffer.alloc(jsonLen);
      fs.readSync(fd, json, 0, jsonLen, 16);
      this.header = JSON.parse(json.toString('utf8'));
      this.base = 8 + headerSize;
    } finally {
      fs.closeSync(fd);
    }
  }
  find(parts) {
    let node = this.header;
    for (const p of parts) {
      node = node.files && Object.hasOwn(node.files, p) ? node.files[p] : null;
      if (!node) return null;
    }
    return node.files || node.link ? null : node;
  }
  async read(parts) {
    const entry = this.find(parts);
    if (!entry) return null;
    if (entry.unpacked) return fs.promises.readFile(path.join(this.file + '.unpacked', ...parts));
    const size = Number(entry.size), buf = Buffer.alloc(size);
    const fh = await fs.promises.open(this.file, 'r');
    try {
      await fh.read(buf, 0, size, this.base + Number(entry.offset));
    } finally {
      await fh.close();
    }
    return buf;
  }
}

const GAME_PLACEHOLDER = '__RDR_GAME__/';
const gameFiles = { base: null, read: null };

function setGameFiles(pageUrl) {
  try {
    const base = pageUrl.replace(/[#?].*$/, '').replace(/[^/]*$/, '');
    if (!base.startsWith('file:///')) throw new Error('page is not a local file: ' + base);
    if (base === gameFiles.base) return;
    const dir = fileURLToPath(base);
    const m = /^(.*?\.asar)[\\/](.*)$/i.exec(dir);
    if (m) {
      const archive = new AsarArchive(m[1]);
      const inner = m[2].split(/[\\/]/).filter(Boolean);
      gameFiles.read = rel => archive.read([...inner, ...rel]);
    } else {
      gameFiles.read = rel => fs.promises.readFile(path.join(dir, ...rel)).catch(() => null);
    }
    gameFiles.base = base;
  } catch (e) {
    gameFiles.base = gameFiles.read = null;
    log('game files unavailable:', e.message);
  }
}

const MIME = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
};

// Pictures the game makes in memory (its card art: blob: URLs, which only exist inside the game's
// process). The page copy points them at /game/__blob/<id>; the bridge reads one out of the game
// page when a phone asks, and keeps recent ones (each id's content never changes).
const BLOB_URL = /blob:file:\/\/\/([0-9a-f-]{36})/g;
const BLOB_PREFIX = '__blob/';
const blobCache = new Map();             // id -> { type, data }, oldest first
let blobCacheBytes = 0;

async function serveBlob(res, id) {
  let hit = blobCache.get(id);
  if (!hit && game.cdp && /^[0-9a-f-]{36}$/.test(id)) {
    const r = await game.cdp.send('Runtime.evaluate', {
      expression: `fetch('blob:file:///${id}').then(r => r.blob()).then(b => new Promise((ok, no) => {
        const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = no; f.readAsDataURL(b); }))`,
      awaitPromise: true, returnByValue: true,
    }).catch(() => null);
    const m = r && !r.exceptionDetails && /^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/s.exec(r.result?.value || '');
    if (m) {
      hit = { type: m[1] || 'application/octet-stream', data: Buffer.from(m[2], 'base64') };
      blobCache.set(id, hit);
      blobCacheBytes += hit.data.length;
      for (const [k, b] of blobCache) {
        if (blobCacheBytes <= 64 * 1024 * 1024) break;
        blobCache.delete(k);
        blobCacheBytes -= b.data.length;
      }
    }
  }
  if (!hit) {                            // the game has let go of it (or the game isn't connected)
    res.writeHead(404);
    return res.end('Not found');
  }
  blobCache.delete(id);                  // most recently used goes last
  blobCache.set(id, hit);
  res.writeHead(200, { 'Content-Type': hit.type, 'Content-Length': hit.data.length, 'Cache-Control': 'private, max-age=86400' });
  res.end(hit.data);
}

async function serveGameFile(req, res, rel) {
  if (rel.startsWith(BLOB_PREFIX)) return serveBlob(res, rel.slice(BLOB_PREFIX.length));
  const parts = rel.split('/').map(s => { try { return decodeURIComponent(s); } catch { return ''; } });
  const bad = !parts.length || parts.some(p => !p || p === '.' || p === '..' || /[\\:\0]/.test(p));
  const type = MIME[path.extname(parts.at(-1) || '').toLowerCase()];
  const data = bad || !type || !gameFiles.read ? null : await gameFiles.read(parts).catch(() => null);
  if (!data) {
    res.writeHead(404);
    return res.end('Not found');
  }
  // The game's asset names carry content hashes, so phones may cache them for a day.
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'private, max-age=86400' });
  res.end(data);
}

// ---------------------------------------------------------------- native view (the page agent)
// pageAgent runs inside the game page (injected over CDP, never written to the game's files). It
// records the DOM with rrweb and hands batches of events to the bridge through a CDP binding,
// and lets the bridge find, scroll and fill in elements by the ids rrweb gave them.

function pageAgent(version) {
  const R = window.rrwebRecord;
  if (!R || window.__rdr) return;
  let stop = null, buf = [], queued = false;
  const flush = () => {
    queued = false;
    if (!buf.length) return;
    const out = JSON.stringify(buf);
    buf = [];
    // The binding disappears when the bridge's DevTools session ends; stop recording then, so the
    // game doesn't keep paying for it.
    if (typeof window.__rdrEmit !== 'function') { window.__rdr?.stop(); return; }
    try { window.__rdrEmit(out); } catch { window.__rdr?.stop(); }
  };
  // Scroll positions the phone just set here (see __rdr.scroll): rrweb records those scrolls like
  // any other, but they are the phone's own scroll coming back. Sent anyway, they could arrive
  // after the phone stopped ignoring its echoes and pull the list back under the user's finger.
  const phoneScrolls = new Map();   // rrweb id -> [{x, y, t}], the last 2 s
  const phoneScrolled = (id, x, y) => {
    const now = Date.now(), l = phoneScrolls.get(id) || [];
    l.push({ x, y, t: now });
    while (l.length > 64 || now - l[0].t > 2000) l.shift();
    phoneScrolls.set(id, l);
  };
  const isEcho = e => {
    if (e.type !== 3 || e.data.source !== 3) return false;
    const l = phoneScrolls.get(e.data.id);
    if (!l) return false;
    const now = Date.now();
    return l.some(p => now - p.t < 2000 && Math.abs(p.x - e.data.x) <= 1 && Math.abs(p.y - e.data.y) <= 1);
  };
  // A microtask rather than a timer: timers can be throttled when the PC window is hidden.
  const emit = e => {
    if (isEcho(e)) return;
    buf.push(e);
    if (!queued) { queued = true; queueMicrotask(flush); }
  };
  const options = {
    emit,
    inlineStylesheet: false,          // the phone loads the game's CSS files from the bridge instead
    recordCanvas: false,
    collectFonts: false,
    sampling: { mousemove: false, mouseInteraction: false, scroll: 100, media: 800, input: 'last' },
    slimDOMOptions: {
      script: true, comment: true, headFavicon: true, headWhitespace: true, headMetaSocial: true,
      headMetaRobots: true, headMetaHttpEquiv: true, headMetaAuthorship: true, headMetaVerification: true,
    },
  };
  const node = id => R.record.mirror.getNode(id) || null;
  // A short name for an element in the input trace, like button[Close].p-1 (the phone page
  // describes the elements it touched the same way).
  const describe = n => {
    if (!n || n.nodeType !== 1) return String(n && n.nodeName || 'nothing');
    const label = n.getAttribute('aria-label'), cls = (n.getAttribute('class') || '').trim().split(/\s+/)[0];
    return (n.tagName.toLowerCase() + (label ? `[${label}]` : '') + (cls ? '.' + cls : '')).slice(0, 60);
  };
  // Tap marks (a phone option, for checking where taps land): where the game page itself received
  // a touch (red ring) and a click (red dot). They're part of the page, so the phone's view shows
  // them exactly where the game thinks the tap was. They let touches through and go after 1.5 s.
  let marksOn = false;
  const drawMark = (x, y, click) => {
    const d = document.createElement('div'), s = click ? 14 : 60;
    d.setAttribute('data-rdr-mark', click ? 'click' : 'touch');
    d.style.cssText = `position:fixed;left:${x - s / 2}px;top:${y - s / 2}px;width:${s}px;height:${s}px;` +
      'border-radius:50%;box-sizing:border-box;pointer-events:none;z-index:2147483647;margin:0;' +
      (click ? 'background:#ff2d2d;border:2px solid #fff;' : 'border:3px solid #ff2d2d;background:transparent;');
    (document.body || document.documentElement).appendChild(d);
    setTimeout(() => d.remove(), 1500);
  };
  // A React Flow graph's store (zustand), found through React's internals from an element inside
  // the graph: the nearest context value whose state has the pan/zoom controller.
  const flowStores = new WeakMap();
  const flowStore = el => {
    if (flowStores.has(el)) return flowStores.get(el);
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    for (let f = key && el[key], i = 0; f && i < 80; f = f.return, i++) {
      const v = f.memoizedProps && f.memoizedProps.value;
      if (v && typeof v.getState === 'function') {
        const st = v.getState();
        if (st && st.panZoom && typeof st.panZoom.setViewport === 'function') { flowStores.set(el, v); return v; }
      }
    }
    return null;
  };
  // Where the last real touch arrived, so the bridge can check it against where it aimed.
  let lastDown = null;
  addEventListener('pointerdown', e => {
    if (!e.isTrusted) return;
    lastDown = { x: e.clientX, y: e.clientY, t: performance.now() };
    if (marksOn) drawMark(e.clientX, e.clientY, false);
  }, true);
  addEventListener('click', e => { if (marksOn && e.isTrusted) drawMark(e.clientX, e.clientY, true); }, true);
  const element = id => {
    let n = node(id);
    if (n && n.nodeType === 3) n = n.parentElement;
    return n && n.nodeType === 1 ? n : null;
  };
  const setters = [HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement]
    .map(C => [C, Object.getOwnPropertyDescriptor(C.prototype, 'value').set]);
  // Glossary cards flip on a tap only in the game's narrow layout: their click handler checks
  // innerWidth < 768. Wider (a phone held sideways) they show their details on mouse hover, which
  // a finger can't do, so a tap showed them only until the next tap. For a click made by a touch
  // on one, the page reads as narrow while that click is handled, so it flips and stays flipped
  // as on a phone. Mouse clicks on the PC are left alone.
  const ownWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  let narrowed = false;
  const unnarrow = () => {
    if (!narrowed) return;
    narrowed = false;
    if (ownWidth) Object.defineProperty(window, 'innerWidth', ownWidth);
    else delete window.innerWidth;
  };
  addEventListener('click', e => {
    if (narrowed || e.pointerType !== 'touch' || innerWidth < 768) return;
    const card = e.target instanceof Element && e.target.closest('.perspective-1000');
    if (!card || !card.querySelector(':scope > * > .glossary-card-front')) return;
    narrowed = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, enumerable: true, get: () => 767 });
    addEventListener('click', unnarrow, { once: true });   // after the game's own handlers
    setTimeout(unnarrow, 0);
  }, true);
  // In its wide layout the game shrinks a sidebar that isn't locked open to a thin rail, which opens
  // while the mouse is over it. A finger can't do that: a tap opens it, but Chromium then checks
  // what the PC's own mouse is over, finds it isn't the sidebar, and it closes again, with the lock
  // button inside. So a tap on a closed rail locks that sidebar open, and the Protocols sidebar is
  // kept locked open while a phone shows the wide layout. Unlocking it with its button still works,
  // until the phone is turned or connects again.
  let protocolsUnlocked = false;
  const lockButton = bar => bar.querySelector('.sidebar-lock-toggle');
  const isRail = bar => !bar.classList.contains('app-sidebar-drawer') && bar.dataset.pinned === 'false';
  const keepProtocolsLocked = () => {
    const bar = document.getElementById('protocol-sidebar-panel');
    if (!bar) return;
    if (bar.classList.contains('app-sidebar-drawer')) protocolsUnlocked = false;   // held upright
    else if (!protocolsUnlocked && isRail(bar)) lockButton(bar)?.click();
  };
  addEventListener('click', e => {
    if (!stop || !e.isTrusted || !(e.target instanceof Element)) return;
    const bar = e.target.closest('.app-sidebar');
    if (!bar) return;
    if (e.target.closest('.sidebar-lock-toggle')) {
      if (bar.id === 'protocol-sidebar-panel') protocolsUnlocked = bar.dataset.pinned === 'true';
    } else if (e.pointerType === 'touch' && isRail(bar) && !e.target.closest('.app-sidebar-content')) {
      lockButton(bar)?.click();
      if (bar.id === 'protocol-sidebar-panel') protocolsUnlocked = false;
    }
  }, true);
  // rrweb only replays canvas drawing with its sandbox off, so canvases are sent as small images
  // instead: twice a second, and only when one changed. The game rarely shows any.
  let canvasTimer = 0, sidebarTimer = 0, canvasSent = new WeakMap();
  const pollCanvases = () => {
    for (const c of document.querySelectorAll('canvas')) {
      const id = R.record.mirror.getId(c);
      if (id < 0 || !c.width || !c.height || !c.isConnected) continue;
      let url;
      try { url = c.toDataURL('image/webp', 0.7); } catch { continue; }
      if (canvasSent.get(c) === url) continue;
      canvasSent.set(c, url);
      R.record.addCustomEvent('rdr-canvas', { id, url });
    }
  };
  window.__rdr = {
    v: version,
    start() {
      canvasSent = new WeakMap();
      if (stop) { R.record.takeFullSnapshot(); return 'snapshot'; }
      stop = R.record(options) || null;
      clearInterval(canvasTimer);
      canvasTimer = setInterval(pollCanvases, 500);
      protocolsUnlocked = false;
      clearInterval(sidebarTimer);
      sidebarTimer = setInterval(keepProtocolsLocked, 300);
      return 'started';
    },
    stop() {
      if (stop) stop();
      stop = null;
      buf = [];
      clearInterval(canvasTimer);
      clearInterval(sidebarTimer);
      marksOn = false;
      return 'stopped';
    },
    marks(on) { marksOn = !!on; return marksOn; },
    // Pan/zoom a React Flow graph (the Masterpiece Archive) to where the phone has it: the phone
    // pans and zooms its own copy at once, and the game follows through React Flow's own API so
    // its state stays right. With no x it only reports the zoom limits.
    flow(id, x, y, zoom) {
      const el = element(id);
      const vp = el && (el.closest('.react-flow__viewport') || el.querySelector('.react-flow__viewport'));
      const store = vp && flowStore(vp);
      if (!store) return null;
      const st = store.getState();
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(zoom)) {
        st.panZoom.setViewport({ x, y, zoom: Math.min(st.maxZoom, Math.max(st.minZoom, zoom)) }, { duration: 0 });
      }
      return { min: st.minZoom, max: st.maxZoom };
    },
    lastDown() {
      const d = lastDown;
      lastDown = null;
      return d && performance.now() - d.t < 500 ? { x: d.x, y: d.y } : null;
    },
    on() { return !!stop; },
    snapshot() {
      canvasSent = new WeakMap();
      if (stop) R.record.takeFullSnapshot();
    },
    // Where to touch an element the phone touched at a fraction (fx, fy) of its box. (ax, ay) is
    // where the finger is on the phone, and scrolls the phone's scroll positions of the lists
    // around it ([id, x, y] each): the PC's lists are set to match first, so the element is where
    // the phone shows it even if a fling's end never reached the PC.
    point(id, fx, fy, ax, ay, scrolls) {
      const el = element(id);
      if (!el || !el.isConnected || el === document.documentElement || el === document.body) return null;
      let synced = 0, aligned = false;
      for (const [sid, sx, sy] of Array.isArray(scrolls) ? scrolls : []) {
        const n = node(sid);
        if (n && n.nodeType === 9) {
          if (Math.abs(scrollX - sx) > 1 || Math.abs(scrollY - sy) > 1) { scrollTo(sx, sy); synced++; }
        } else if (n && n.nodeType === 1 && n.contains(el)) {
          if (Math.abs(n.scrollLeft - sx) > 1 || Math.abs(n.scrollTop - sy) > 1) {
            n.scrollLeft = sx;
            n.scrollTop = sy;
            synced++;
          }
        }
      }
      const vw = innerWidth, vh = innerHeight;
      let r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) {
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        r = el.getBoundingClientRect();
      }
      const cx = x => Math.min(vw - 1, Math.max(0, x)), cy = y => Math.min(vh - 1, Math.max(0, y));
      const hits = (x, y) => {
        const h = document.elementFromPoint(x, y);
        return !!h && (h === el || el.contains(h) || h.contains(el));
      };
      let x = cx(r.left + fx * r.width), y = cy(r.top + fy * r.height);
      let ok = hits(x, y);
      // Still covered: the spot may be scrolled out of a list's visible part (under a header,
      // say) while still on screen. Scroll the lists around it so the spot is under the finger.
      if (!ok && Number.isFinite(ax) && Number.isFinite(ay)) {
        let dx = r.left + fx * r.width - ax, dy = r.top + fy * r.height - ay;
        const scrollsOn = (a, axis) => /(auto|scroll|overlay)/.test(getComputedStyle(a)[axis === 'y' ? 'overflowY' : 'overflowX']) &&
          (axis === 'y' ? a.scrollHeight > a.clientHeight : a.scrollWidth > a.clientWidth);
        for (let a = el.parentElement; a && a !== document.body && (Math.abs(dx) > 1 || Math.abs(dy) > 1); a = a.parentElement) {
          if (Math.abs(dy) > 1 && scrollsOn(a, 'y')) { const b = a.scrollTop; a.scrollTop = b + dy; dy -= a.scrollTop - b; }
          if (Math.abs(dx) > 1 && scrollsOn(a, 'x')) { const b = a.scrollLeft; a.scrollLeft = b + dx; dx -= a.scrollLeft - b; }
        }
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) scrollBy(dx, dy);
        const r2 = el.getBoundingClientRect();
        if (r2.top !== r.top || r2.left !== r.left) {
          r = r2;
          x = cx(r.left + fx * r.width);
          y = cy(r.top + fy * r.height);
          ok = hits(x, y);
          aligned = true;
        }
      }
      // Something covers that spot here: try the middle, but only of a small element (a button,
      // say). The middle of a big panel can be far from where the finger was.
      if (!ok && r.width * r.height <= 200 * 200) {
        const mx = cx(r.left + r.width / 2), my = cy(r.top + r.height / 2);
        if (hits(mx, my)) { x = mx; y = my; ok = true; }
      }
      return { x, y, ok, synced, aligned, el: describe(el), hit: describe(document.elementFromPoint(x, y)) };
    },
    hitAt(x, y) { return describe(document.elementFromPoint(x, y)); },
    scroll(id, x, y) {
      const n = node(id);
      if (n && n.nodeType === 9) window.scrollTo(x, y);
      else if (n && n.nodeType === 1) { n.scrollLeft = x; n.scrollTop = y; }
      else return;
      // Where the phone asked for, and where the list ended up (it can stop short at the end).
      phoneScrolled(id, x, y);
      if (n.nodeType === 9) phoneScrolled(id, scrollX, scrollY);
      else phoneScrolled(id, n.scrollLeft, n.scrollTop);
    },
    value(id, v) {
      const el = element(id);
      const s = el && setters.find(([C]) => el instanceof C);
      if (!s) return;
      s[1].call(el, String(v));
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
    change(id) {
      const el = element(id);
      el?.dispatchEvent(new Event('change', { bubbles: true }));
      return el && el.type === 'range' ? { d: describe(el), v: el.value } : null;
    },
    focus(id) {
      element(id)?.focus?.({ preventScroll: true });
    },
  };
}

// The rrweb bundle is UMD; hiding exports/module/define makes it attach to window. An agent left
// in the page by an older bridge is stopped and replaced.
let AGENT_VERSION = '';
const AGENT_SCRIPT = (() => {
  try {
    const bundle = fs.readFileSync(path.join(RRWEB, 'record', 'dist', 'record.umd.min.cjs'), 'utf8');
    const agent = String(pageAgent);
    AGENT_VERSION = crypto.createHash('sha256').update(bundle).update(agent).digest('hex').slice(0, 12);
    return `(function () { var V = '${AGENT_VERSION}';
  if (window.__rdr) { if (window.__rdr.v === V) return; try { window.__rdr.stop(); } catch (e) {} delete window.__rdr; }
  var exports, module, define;\n${bundle}\n;(${agent})(V); }).call(window);`;
  } catch (e) {
    log('rrweb is missing (run npm install); native view disabled:', e.message);
    return null;
  }
})();

const native = { recording: false };
const NATIVE_BACKLOG = 2 * 1024 * 1024;

async function evalPage(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}

async function attachNative(cdp) {
  if (!AGENT_SCRIPT) return;
  cdp.on('Runtime.bindingCalled', p => { if (p.name === '__rdrEmit') onNativeBatch(p.payload); });
  // A reload replaces the page (and the agent); the new one gets the agent before its own scripts.
  cdp.on('Page.loadEventFired', () => {
    if (game.cdp !== cdp) return;
    native.recording = false;
    for (const v of viewers) v.needSnap = true;
    refresh();
  });
  await cdp.send('Runtime.addBinding', { name: '__rdrEmit' });
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: AGENT_SCRIPT });
  await evalPage(cdp, AGENT_SCRIPT);
}

function nativeViewers() {
  return [...viewers].filter(v => !v.paused && v.vp && v.prefs.mode === 'native');
}

let lastSnapAt = 0;

async function updateRecording(cdp) {
  if (!AGENT_SCRIPT) return;
  const want = nativeViewers();
  if (want.length) {
    // Check what the page really has. Its binding doesn't survive a reload (DevTools only re-adds
    // bindings to new pages for sessions with the Runtime domain on), and without it the agent
    // stops itself; an agent from an older bridge is replaced.
    const st = await evalPage(cdp, `({ v: window.__rdr && window.__rdr.v, bound: typeof window.__rdrEmit === 'function',
      on: !!(window.__rdr && window.__rdr.on && window.__rdr.on()) })`) || {};
    if (!st.bound) await cdp.send('Runtime.addBinding', { name: '__rdrEmit' });
    if (st.v !== AGENT_VERSION) {
      await evalPage(cdp, AGENT_SCRIPT);
      native.recording = false;
    } else if (!st.on || !st.bound) {
      native.recording = false;
    }
    if (!native.recording) {
      await evalPage(cdp, '__rdr.start()');
      native.recording = true;
      native.marks = null;
      lastSnapAt = Date.now();
      log('native view: recording the game page');
    } else if (want.some(v => v.needSnap)) {
      await evalPage(cdp, '__rdr.snapshot()');
      lastSnapAt = Date.now();
    }
    const ctrl = pickController();
    const marks = !!(ctrl && ctrl.prefs && ctrl.prefs.marks);
    if (native.marks !== marks) {
      await evalPage(cdp, `__rdr.marks(${marks})`);
      native.marks = marks;
      log(`native view: tap marks ${marks ? 'on' : 'off'}`);
    }
  } else if (native.recording) {
    native.recording = false;
    native.marks = null;
    await evalPage(cdp, '__rdr.stop()').catch(() => {});
    log('native view: recording stopped');
  }
}

function onNativeBatch(payload) {
  let events;
  try { events = JSON.parse(payload); } catch { return; }
  if (!Array.isArray(events) || !events.length) return;
  const full = events.some(e => e.type === 2);   // EventType.FullSnapshot
  let body = gameFiles.base ? payload.split(gameFiles.base).join(GAME_PLACEHOLDER) : payload;
  body = body.replace(BLOB_URL, (_, id) => `${GAME_PLACEHOLDER}${BLOB_PREFIX}${id}`);
  const text = `{"t":"rr","ev":${body}}`;
  if (full) stats.nativeSnapshots++;
  for (const v of viewers) {
    if (v.paused || v.prefs.mode !== 'native') continue;
    if (v.needSnap && !full) continue;               // no base to apply changes to yet
    if (v.ws.bufferedAmount > NATIVE_BACKLOG) {      // too far behind: catch up with a snapshot
      v.needSnap = true;
      continue;
    }
    v.ws.send(text);
    if (full) v.needSnap = false;
    stats.nativeBatches++;
    stats.nativeBytes += text.length;
  }
}

// A phone that fell behind, or has waited long for its first picture, gets a fresh snapshot once
// its connection has drained (refresh() also restarts a recorder the page lost).
setInterval(() => {
  if (!game.cdp || Date.now() - lastSnapAt < 3000) return;
  if (nativeViewers().some(v => v.needSnap && v.ws.bufferedAmount < 64 * 1024)) refresh();
}, 1000);

// ---------------------------------------------------------------- input

const KEYS = {
  Escape: [27, 'Escape'], Enter: [13, 'Enter'], Backspace: [8, 'Backspace'], Tab: [9, 'Tab'],
  ' ': [32, 'Space'], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'],
  ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
};

function pressKey(cdp, key) {
  const k = KEYS[key];
  if (!k) return;
  const base = { key, code: k[1], windowsVirtualKeyCode: k[0], nativeVirtualKeyCode: k[0] };
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, text }).catch(() => {});
  cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }).catch(() => {});
}

const TOUCH_TYPES = { start: 'touchStart', move: 'touchMove', end: 'touchEnd', cancel: 'touchCancel' };

function handleInput(v, m) {
  const cdp = game.cdp;
  if (!cdp || !game.emu || v !== pickController()) return;
  const { w, h } = game.emu;
  lastInputAt = Date.now();
  scheduleCapture(true);
  switch (m.t) {
    case 'touch': {
      const type = TOUCH_TYPES[m.type];
      if (!type) return;
      const touchPoints = type === 'touchEnd' || type === 'touchCancel' ? [] :
        (Array.isArray(m.points) ? m.points : []).slice(0, 5).map(p => ({
          x: clamp(p.x, 0, w - 1), y: clamp(p.y, 0, h - 1), id: Math.round(clamp(p.id, 0, 9)),
          radiusX: 8, radiusY: 8, force: 1,
        }));
      if ((type === 'touchStart' || type === 'touchMove') && !touchPoints.length) return;
      const ends = type === 'touchEnd' || type === 'touchCancel';
      if (v.parkMouse && type === 'touchStart') {           // the lift after a long press never came
        v.parkMouse = false;
        sendPointer(cdp, 'Input.dispatchMouseEvent', PARK_MOUSE);
      }
      sendPointer(cdp, 'Input.dispatchTouchEvent', { type, touchPoints }, ends);
      if (v.parkMouse && ends) {                            // the lift after a long press
        v.parkMouse = false;
        sendPointer(cdp, 'Input.dispatchMouseEvent', PARK_MOUSE, true);
      }
      break;
    }
    case 'longpress': {
      // Chromium doesn't turn injected touches into long-press gestures, so the page detects the
      // hold and the bridge sends what a phone's long-press produces: a contextmenu event.
      const x = clamp(m.x, 0, w - 1), y = clamp(m.y, 0, h - 1);
      sendPointer(cdp, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', buttons: 2, clickCount: 1 });
      sendPointer(cdp, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'right', buttons: 0, clickCount: 1 }, true);
      v.parkMouse = true;                                   // when the finger lifts (see parkMouse)
      break;
    }
    case 'wheel':
      sendPointer(cdp, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: clamp(m.x, 0, w - 1), y: clamp(m.y, 0, h - 1),
        deltaX: clamp(m.dx ?? 0, -2000, 2000), deltaY: clamp(m.dy ?? 0, -2000, 2000),
      });
      break;
    case 'key':
      pressKey(cdp, m.key);
      break;
    case 'text':
      if (typeof m.text === 'string' && m.text.length) {
        cdp.send('Input.insertText', { text: m.text.slice(0, 500) }).catch(() => {});
      }
      break;
  }
}

// Native view input. The phone says which element (by rrweb id) a gesture started on and where in
// it; the bridge finds that element in the game page and fixes the offset between the phone's
// coordinates and the PC's for the rest of the gesture. That keeps taps on target even when the
// two layouts differ slightly (fonts, scroll position).

const nid = x => Math.round(clamp(x, -1, 1e9));
const frac = x => Math.round(clamp(x, 0, 1) * 1000) / 1000;

function queueNative(v, m) {
  if (!game.cdp || !game.emu || v !== pickController()) return;
  const q = v.queue || (v.queue = []);
  // Only the latest of a run of moves, scrolls or edits to the same element matters.
  const last = q.at(-1);
  // (A graph position, too; but not a request for a graph's zoom limits, which has no position.)
  if (last && last.t === m.t && ((m.t === 'mtouch' && m.type === 'move' && last.type === 'move') ||
      ((m.t === 'mscroll' || m.t === 'mvalue') && last.node === m.node) ||
      (m.t === 'mflow' && last.node === m.node && m.x != null && last.x != null))) q[q.length - 1] = m;
  else q.push(m);
  if (!v.draining) drainNative(v);
}

async function drainNative(v) {
  v.draining = true;
  while (v.queue.length) {
    const m = v.queue.shift();
    try {
      await nativeInput(v, m);
    } catch (e) {
      if (game.cdp) log('input failed:', e.message);
    }
  }
  v.draining = false;
}

// If the game's zoom changed while the phone layout was on (its settings have a UI zoom), touches
// land scaled. The game page notes where each real touch arrived; a plain scaling from where it
// was aimed gives the new zoom.
async function checkZoom(cdp, aim) {
  if (!aim) return;
  const seen = await evalPage(cdp, '__rdr.lastDown()').catch(() => null);
  if (!seen || !Number.isFinite(seen.x) || !Number.isFinite(seen.y)) return;
  const z = game.zoom || 1, sx = aim.x / z, sy = aim.y / z;
  if (sx < 60 || sy < 60 || Math.hypot(seen.x - aim.x, seen.y - aim.y) < 4) return;
  const zx = seen.x / sx, zy = seen.y / sy;
  if (Math.abs(zx - zy) > 0.03) return;            // moved by something other than a scaling
  setZoom((zx + zy) / 2, 'worked out from where a touch landed');
}

// Input trace: one line per gesture, saying what the phone touched and what the PC touched.
const traceText = s => String(s ?? '?').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 60);
async function traceTap(cdp, m, p, w, h) {
  const a = m.anchor;
  const phone = `${traceText(a.d)} #${nid(a.node)}`;
  const extra = (Array.isArray(m.points) && m.points.length > 1 ? `, ${m.points.length} fingers` : '') +
    (m.stale ? `, cleared ${nid(m.stale)} stuck finger(s) first` : '') +
    (a.g ? `; a touch on a graph, sent the slow way because: ${traceText(a.g)}` : '');
  if (p) {
    const lined = (p.synced ? `; first scrolled ${p.synced} list(s) on the PC to where the phone has them` : '') +
      (p.aligned ? '; first scrolled the PC so that spot is under the finger, as on the phone' : '');
    log(`tap: phone touched ${phone} → PC touched ${traceText(p.hit)} at ${Math.round(p.x)},${Math.round(p.y)}` +
      (p.ok ? '' : ` (not ${traceText(p.el)}, which is covered there)`) + lined + extra);
  } else {
    const x = clamp(a.x, 0, w - 1), y = clamp(a.y, 0, h - 1);
    const hit = await evalPage(cdp, `__rdr.hitAt(${x}, ${y})`).catch(() => null);
    log(`tap: phone touched ${phone}, which the PC page doesn't have → touched the same spot instead: ` +
      `${traceText(hit)} at ${Math.round(x)},${Math.round(y)}${extra}`);
  }
}

async function anchorPoint(cdp, a) {
  if (!a || !Number.isFinite(+a.node) || +a.node < 0) return null;
  const pos = x => Math.round(clamp(x, -1e5, 1e5));
  const scrolls = (Array.isArray(a.s) ? a.s : []).slice(0, 8)
    .filter(s => Array.isArray(s) && s.length === 3)
    .map(([id, x, y]) => [nid(id), Math.round(clamp(x, 0, 1e7)), Math.round(clamp(y, 0, 1e7))]);
  const p = await evalPage(cdp, `__rdr.point(${nid(a.node)}, ${frac(a.fx)}, ${frac(a.fy)}, ` +
    `${pos(a.x)}, ${pos(a.y)}, ${JSON.stringify(scrolls)})`).catch(() => null);
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
}

async function nativeInput(v, m) {
  const cdp = game.cdp, emu = game.emu;
  if (!cdp || !emu) return;
  const { w, h } = emu;
  switch (m.t) {
    case 'mtouch': {
      const type = TOUCH_TYPES[m.type];
      if (!type) return;
      if (m.anchor) {
        const p = await anchorPoint(cdp, m.anchor);
        v.offset = p ? { x: p.x - clamp(m.anchor.x, 0, w), y: p.y - clamp(m.anchor.y, 0, h) } : { x: 0, y: 0 };
        traceTap(cdp, m, p, w, h);
      } else if (type === 'touchStart') {
        log(`touch: another finger down (${Array.isArray(m.points) ? m.points.length : '?'} in all)`);
      }
      const off = v.offset || { x: 0, y: 0 };
      const touchPoints = type === 'touchEnd' || type === 'touchCancel' ? [] :
        (Array.isArray(m.points) ? m.points : []).slice(0, 5).map(p => ({
          x: clamp(p.x + off.x, 0, w - 1), y: clamp(p.y + off.y, 0, h - 1), id: Math.round(clamp(p.id, 0, 9)),
          radiusX: 8, radiusY: 8, force: 1,
        }));
      if ((type === 'touchStart' || type === 'touchMove') && !touchPoints.length) return;
      const ends = type === 'touchEnd' || type === 'touchCancel';
      if (v.parkMouse && type === 'touchStart') {           // the lift after a long press never came
        v.parkMouse = false;
        await parkMouse(cdp);
      }
      if (v.touching || type === 'touchStart') {            // else nothing is held down on the PC
        await cdp.send('Input.dispatchTouchEvent', unzoom({ type, touchPoints }));
        v.touching = !ends;
        if (ends) v.offset = null;
      }
      if (v.parkMouse && ends) {                            // the lift after a long press
        v.parkMouse = false;
        await parkMouse(cdp);
      }
      if (m.anchor && type === 'touchStart') await checkZoom(cdp, touchPoints[0]);
      break;
    }
    case 'mlong': {
      const p = await anchorPoint(cdp, m.anchor) ||
        { x: clamp(m.anchor?.x, 0, w - 1), y: clamp(m.anchor?.y, 0, h - 1) };
      await cdp.send('Input.dispatchMouseEvent', unzoom({ type: 'mousePressed', x: p.x, y: p.y, button: 'right', buttons: 2, clickCount: 1 }));
      await cdp.send('Input.dispatchMouseEvent', unzoom({ type: 'mouseReleased', x: p.x, y: p.y, button: 'right', buttons: 0, clickCount: 1 }));
      v.parkMouse = true;                                   // when the finger lifts (see parkMouse)
      break;
    }
    case 'mscroll':
      await evalPage(cdp, `__rdr.scroll(${nid(m.node)}, ${Math.round(clamp(m.x, 0, 1e6))}, ${Math.round(clamp(m.y, 0, 1e6))})`);
      break;
    case 'mflow': {
      // A pan/zoom of a graph, done on the phone (see __rdr.flow). Without a position it asks for
      // the graph's zoom limits, which go back to the phone.
      const num = (x, lo, hi) => Number.isFinite(+x) && x !== null ? clamp(+x, lo, hi) : null;
      const x = num(m.x, -1e7, 1e7), y = num(m.y, -1e7, 1e7), z = num(m.zoom, 0.01, 20);
      const r = await evalPage(cdp, `__rdr.flow(${nid(m.node)}, ${x}, ${y}, ${z})`);
      if (!r) {
        if (!v.flowWarned) log('graph pan/zoom: the game page has no graph controller to follow the phone');
        v.flowWarned = true;
      } else if (x === null) {
        send(v, { t: 'flowinfo', node: nid(m.node), min: r.min, max: r.max });
      }
      break;
    }
    case 'mvalue':
      await evalPage(cdp, `__rdr.value(${nid(m.node)}, ${JSON.stringify(String(m.value ?? '').slice(0, 2000))})`);
      break;
    case 'mchange': {
      const r = await evalPage(cdp, `__rdr.change(${nid(m.node)})`);
      if (r) log(`slider: phone set ${traceText(r.d)} to ${traceText(r.v)}`);
      break;
    }
    case 'mfocus':
      await evalPage(cdp, `__rdr.focus(${nid(m.node)})`);
      break;
    case 'key':
      pressKey(cdp, m.key);
      break;
  }
}

// Each ping carries the phone's screen size and the size its view of the game page is drawn at.
// A phone's screen that stays different from what the bridge has (a missed resize, say after
// turning the phone) is taken on; a view that stays drawn at a size other than the PC's layout
// gets a fresh copy of the page. Either way it's logged. "Stays" means two pings in a row, since
// a turn of the phone takes a moment to settle.
function checkSizes(v, m) {
  if (m.vp && v.vp) {
    const w = Math.round(clamp(m.vp.w, 200, 4000)), h = Math.round(clamp(m.vp.h, 200, 4000));
    const off = Math.abs(w - v.vp.w) > 1 || Math.abs(h - v.vp.h) > 1;
    v.vpOff = off ? (v.vpOff || 0) + 1 : 0;
    if (v.vpOff >= 2) {
      log(`phone #${v.id}: its screen is ${w}x${h}, not ${v.vp.w}x${v.vp.h} as last reported; using the new size`);
      v.vp = { w, h, dpr: clamp(m.vp.dpr, 1, 5) };
      v.vpOff = 0;
      refresh();
      return;
    }
  }
  const emu = game.emu;
  if (!Array.isArray(m.mirror) || !emu || v !== pickController() || v.prefs.mode !== 'native' ||
      v.paused || !native.recording) { v.mirrorOff = 0; return; }
  const [mw, mh] = m.mirror.map(Number);
  const off = Math.abs(mw - emu.w) > 2 || Math.abs(mh - emu.h) > 2;
  v.mirrorOff = off ? (v.mirrorOff || 0) + 1 : 0;
  if (v.mirrorOff >= 2 && Date.now() - (v.mirrorFixAt || 0) > 20000) {
    log(`phone #${v.id} draws the game page at ${Math.round(mw)}x${Math.round(mh)}, but the PC lays it out at ` +
      `${emu.w}x${emu.h}: sending it a fresh copy`);
    v.mirrorFixAt = Date.now();
    v.mirrorOff = 0;
    v.needSnap = true;
    refresh();
  }
}

function onMessage(v, m) {
  switch (m.t) {
    case 'hello':
    case 'resize': {
      const wasNative = v.prefs.mode === 'native';
      const old = v.vp;
      v.vp = { w: Math.round(clamp(m.w, 200, 4000)), h: Math.round(clamp(m.h, 200, 4000)), dpr: clamp(m.dpr, 1, 5) };
      v.vpOff = 0;
      if (!old || old.w !== v.vp.w || old.h !== v.vp.h) log(`phone #${v.id}: screen ${v.vp.w}x${v.vp.h}`);
      if (m.prefs) v.prefs = sanitizePrefs(m.prefs);
      if (m.t === 'hello') { v.paused = !!m.paused; v.needSnap = true; }
      if (m.t === 'hello' && m.ver !== PAGE_VERSION) {
        // An old copy of the phone page (see PAGE_VERSION). It was just told the current version,
        // which a page that knows its own reloads for. Older copies only reload when the version
        // they're told changes, so change it.
        const known = typeof m.ver === 'string';
        log(`phone #${v.id} runs an old copy of the phone page (${known ? `version ${m.ver.slice(0, 12)}` : 'from before 2026-12-10'}): reloading it`);
        if (!known) send(v, { ...statusMsg(), page: 'reload' });
      }
      else if (!wasNative && v.prefs.mode === 'native') v.needSnap = true;
      if (!v.paused) controller = v;
      refresh();
      break;
    }
    case 'prefs': {
      const wasNative = v.prefs.mode === 'native';
      v.prefs = sanitizePrefs(m.prefs);
      if (!wasNative && v.prefs.mode === 'native') v.needSnap = true;
      if (v.prefs.mode === 'picture') v.sentSeq = -1;
      refresh();
      break;
    }
    case 'snapshot':
      v.needSnap = true;
      refresh();
      break;
    case 'pause':
      v.paused = true;
      stopWatchingLoss(v);
      refresh();
      break;
    case 'release':
      // Disconnect in the phone's menu: put the PC back to normal now, not after the wait for a
      // phone that's only in the background, then close the connection (the page stays off).
      v.paused = true;
      stopWatchingLoss(v);
      if (controller === v) controller = null;
      log(`phone #${v.id} disconnected from its menu`);
      refresh()
        .then(() => {
          if (pickController()) return null;          // another phone is still watching
          clearTimeout(releaseTimer);
          releaseTimer = null;
          return refreshRelease();
        })
        .catch(e => log('release failed:', e.message))
        .finally(() => v.ws.close(1000, 'released'));
      break;
    case 'resume':
      v.paused = false;
      v.sentSeq = -1;
      v.needSnap = true;
      controller = v;
      refresh();
      break;
    case 'mtouch':
    case 'mlong':
    case 'mscroll':
    case 'mvalue':
    case 'mchange':
    case 'mfocus':
    case 'mflow':
      if (m.t === 'mflow' && m.end) stats.flowGestures++;
      queueNative(v, m);
      break;
    case 'key':
      if (v.prefs.mode === 'native') queueNative(v, m);
      else handleInput(v, m);
      break;
    case 'ping':
      if (!v.paused) watchLoss(v);
      send(v, { t: 'pong', ts: m.ts,
        loss: v.packets.length >= 10 ? [v.packets.reduce((a, b) => a + b, 0), v.packets.length] : undefined });
      checkSizes(v, m);
      if (m.h && typeof m.h === 'object') addHealth(v, m.h);
      break;
    case 'launch':
      launchGame();
      break;
    default:
      handleInput(v, m);
  }
}

// ---------------------------------------------------------------- HTTP + WebSocket server

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  // Browsers fetch manifests without cookies, so these two are public. They hold nothing private.
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json', true],
  '/icon.svg': ['icon.svg', 'image/svg+xml', true],
  // rrweb's player, which rebuilds the game's page on the phone.
  '/lib/replay.js': [path.join(RRWEB, 'replay', 'dist', 'replay.umd.min.cjs'), 'text/javascript; charset=utf-8'],
};

const LOCKED_PAGE = `<!doctype html><meta name="viewport" content="width=device-width">
<body style="background:#111;color:#ddd;font:16px system-ui;padding:24px">
<h3>Rejected Draft Remote</h3><p>This device isn't authorized yet. Open the link that includes
<code>?t=…</code> once (the bridge prints it on the PC when it starts).</p>`;

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

const authorized = req => safeEqual(cookie(req, 'rdr') ?? '', cfg.token);

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || host === req.headers['x-forwarded-host'];
  } catch {
    return false;
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('t');
  if (token !== null && safeEqual(token, cfg.token)) {
    res.writeHead(302, {
      'Set-Cookie': `rdr=${cfg.token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`,
      'Location': url.pathname,
    });
    return res.end();
  }
  if (url.pathname === '/api/auth') {
    res.writeHead(authorized(req) ? 204 : 401);
    return res.end();
  }
  if (url.pathname === '/api/stats' && authorized(req)) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      state: game.state, emu: game.emu, viewers: viewers.size, recording: native.recording, ...stats,
    }));
  }
  if (url.pathname.startsWith('/game/') && req.method === 'GET') {
    if (!authorized(req)) {
      res.writeHead(401);
      return res.end();
    }
    return serveGameFile(req, res, url.pathname.slice('/game/'.length));
  }
  const entry = STATIC[url.pathname];
  if (!entry || req.method !== 'GET') {
    res.writeHead(404);
    return res.end('Not found');
  }
  const headers = {
    'Cache-Control': url.pathname.startsWith('/lib/') ? 'private, max-age=86400' :
      entry[0] === 'index.html' ? 'no-store' : 'no-cache',
    'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  };
  if (!entry[2] && !authorized(req)) {
    res.writeHead(401, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(LOCKED_PAGE);
  }
  res.writeHead(200, { ...headers, 'Content-Type': entry[1] });
  if (entry[0] === 'index.html') return res.end(PAGE_HTML);
  fs.createReadStream(path.isAbsolute(entry[0]) ? entry[0] : path.join(PUBLIC, entry[0])).pipe(res);
});

// Page updates are JSON, which compresses about 5-10x; screenshots are sent uncompressed.
const wss = new WebSocketServer({
  noServer: true, maxPayload: 64 * 1024,
  perMessageDeflate: { threshold: 512, zlibDeflateOptions: { level: 6 }, serverNoContextTakeover: false },
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws' || !authorized(req) || !sameOrigin(req)) {
    const why = url.pathname !== '/ws' ? 'wrong path' : !authorized(req) ? 'no valid cookie' : 'origin mismatch';
    log(`refused a WebSocket (${why}): origin=${req.headers.origin} host=${req.headers.host} ` +
      `x-forwarded-host=${req.headers['x-forwarded-host']}`);
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => onViewer(ws, req));
});

function onViewer(ws, req) {
  const v = {
    ws, id: ++viewerSeq, paused: false, vp: null, prefs: sanitizePrefs(), sentSeq: -1, alive: true,
    needSnap: true, queue: [], draining: false, offset: null,
    peer: tailscaleAddress(req), packets: [], lossProbe: null,
  };
  viewers.add(v);
  const compressed = /permessage-deflate/.test(ws.extensions || '') ? ', compressed' : '';
  log(`phone #${v.id} connected from ${v.peer || req.socket.remoteAddress} (${viewers.size} total${compressed})`);
  send(v, statusMsg());
  if (game.emu) send(v, { t: 'viewport', w: game.emu.w, h: game.emu.h });
  ws.on('pong', () => { v.alive = true; });
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m && typeof m.t === 'string') onMessage(v, m);
  });
  ws.on('close', () => {
    viewers.delete(v);
    stopWatchingLoss(v);
    if (controller === v) controller = null;
    log(`phone #${v.id} disconnected (${viewers.size} left)`);
    if (v.parkMouse && game.cdp) parkMouse(game.cdp);    // gone mid long press (see parkMouse)
    refresh();
  });
  ws.on('error', () => {});
}

// Mobile connections often vanish without a close; drop silent ones so streaming stops.
setInterval(() => {
  for (const v of viewers) {
    if (!v.alive) { v.ws.terminate(); continue; }
    v.alive = false;
    v.ws.ping();
  }
}, 15000);

server.listen(cfg.port, cfg.host, () => {
  const shown = cfg.host === '0.0.0.0' ? 'localhost' : cfg.host;
  log(`Rejected Draft Remote listening on http://${cfg.host}:${cfg.port}`);
  log(`Authorize a device once with: http://${shown}:${cfg.port}/?t=${cfg.token}`);
  log(`(Use your PC's Tailscale name or IP in place of ${shown} from the phone.)`);
  gameLoop();
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const v of viewers) stopWatchingLoss(v);
  log('shutting down');
  const cdp = game.cdp;
  if (!cdp || (!game.emuKey && !native.recording)) process.exit(0);
  // Closing the DevTools session also drops the overrides, but undo them explicitly first, after
  // any screenshot in flight (see waitForCapture).
  clearTimeout(captureTimer);
  captureTimer = null;
  waitForCapture().then(() => Promise.allSettled([
    cdp.send('Emulation.clearDeviceMetricsOverride'),
    cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }),
    native.recording ? evalPage(cdp, '__rdr.stop()') : null,
  ])).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
