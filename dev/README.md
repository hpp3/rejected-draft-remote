# Developing

Changes to the bridge are best tried against a **test copy of the game**, never against the copy
you play: the test copy has its own save, so nothing you do to it touches your progress.

## A test copy of the game (`sandbox/`)

The game is an Electron app. The sandbox is the game's own Electron runtime running a small stub
app (`sandbox/main.js`) that loads the game's real UI straight from its install, with the real
game's window settings but without Steam and with a separate save folder.

To build it (nothing here includes any of the game's files; you copy them from your own install):

1. Copy the whole game folder (`…\steamapps\common\Rejected Draft`) to somewhere of your own,
   for example `C:\rd-sandbox`.
2. In the copy, delete `resources\app.asar` (the stub loads the original from the install) and
   create `resources\app\` containing `main.js`, `preload.js` and `package.json` from `sandbox/`.
3. Rename `Rejected Draft.exe` in the copy to `RDSandbox.exe`, so it's easy to tell apart from the
   real game in Task Manager.
4. Start it on a port of its own:

   ```powershell
   C:\rd-sandbox\RDSandbox.exe --remote-debugging-port=39223 --sandbox-userdata=C:\rd-sandbox\save
   ```

   If the game isn't installed in the default Steam folder, add
   `--game=<install>\resources\app.asar\dist\index.html`.

5. Run a second bridge against it, on its own port:

   ```powershell
   node server.mjs --port 8788 --cdp-port 39223
   ```

   and open `http://127.0.0.1:8788/?t=<token>` (the token is the one in `config.json`).

The sandbox exposes `window.__sbZoom(factor)` to the page, so you can try the game's UI Zoom
setting (`__sbZoom(1.15)`), which changes how touches have to be mapped.

A fresh save starts at the title screen and has few screens unlocked. That's enough for most
work. Screens a fresh save doesn't have yet can be stood in for (see below).

To test with your own progress instead, give the sandbox a save folder of its own and put a
**copy** of one of your slot files in it:

```powershell
mkdir C:\rd-sandbox\saves\steam
copy "$env:APPDATA\Rejected Draft\saves\steam\slot-1.json" C:\rd-sandbox\saves\steam\
C:\rd-sandbox\RDSandbox.exe --remote-debugging-port=39223 --sandbox-userdata=C:\rd-sandbox\save --sandbox-saves=C:\rd-sandbox\saves
```

With `--sandbox-saves` the game runs as its Steam version (a Steam save won't load in its web
version) and keeps its slots as files in that folder, laid out like the real saves folder. It
reads and writes only there, so your real saves are never touched. There's still no Steam:
leaderboards, achievements and cloud saves don't work in the sandbox.

## Trying it on a phone without a phone

An Android emulator works well:

- `adb reverse tcp:8788 tcp:8788` makes the bridge reachable as `http://localhost:8788` inside
  the emulator, which counts as a secure origin.
- `adb forward tcp:9222 localabstract:chrome_devtools_remote` exposes the emulator's Chrome to
  the DevTools protocol on `http://localhost:9222`, for reading the phone page's state and for
  sending touches, including two-finger pinches (see the tools below).
- On Windows, bind the bridge to `127.0.0.1` (the default): `adb reverse` connects over IPv4.

## `fakeflow.js`: a stand-in for the Masterpiece Archive

The Archive's skill tree is a React Flow graph that a fresh save doesn't have. `fakeflow.js`
builds a stand-in with the same structure in any page: React Flow's class names, a store that
`__rdr.flow` can find, visible-only rendering, the dotted background, a controls panel and a tap
counter per node. Evaluate it in the sandbox's page, then read `__ff.T` (position),
`__ff.shown()` (nodes built) and `__ff.taps` (nodes tapped) to compare with the phone:

```powershell
node dev/tools/cdp-eval.mjs 39223 '@dev/fakeflow.js'
node dev/tools/cdp-eval.mjs 39223 "JSON.stringify({ at: __ff.T, shown: __ff.shown(), taps: __ff.taps })"
```

## Tools (`tools/`)

Both talk to a page over the DevTools protocol. They pick the first page whose URL contains the
text you give.

- `cdp-eval.mjs <port> "<expression>" [url-part]`: evaluates an expression and prints the result.
  Pass `'@file.js'` instead of an expression to evaluate a script file (quote it in PowerShell).
  Port 39223 is the sandbox; 9222 is the emulator's Chrome after `adb forward`.
- `touch.mjs <port> <url-part> tap|drag|pinch …`: sends real touch input, in CSS pixels, for
  example `node dev/tools/touch.mjs 9222 localhost:8788 pinch 192 400 100 250` to zoom in around
  (192, 400).

Point them at the game you play only with expressions that just read: anything else changes your
real game.

## Logs worth knowing

The bridge prints one line per tap (`tap: phone touched … → PC touched …`) and a per-minute
summary. `node --check server.mjs` catches syntax errors before a restart.
