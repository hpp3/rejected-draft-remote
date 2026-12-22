# Rejected Draft Remote

Play the copy of [Rejected Draft](https://store.steampowered.com/app/4574820/) that is running on
your PC from your phone's browser, using the game's **own phone layout** instead of a shrunken
picture of the desktop.

An unofficial fan-made tool, not affiliated with or endorsed by the game's developers. It
contains none of the game's files: it works with the copy you own, and reads the game's
stylesheets and images from your install while you play.

**You need:**

- A Windows PC with the Steam version of Rejected Draft and [Node.js](https://nodejs.org/) 22 or
  newer.
- A phone with a modern browser. It was built and tested with Chrome on Android; the Back
  gesture and install-as-app parts are Android-specific.
- A way for the phone to reach the PC. [Tailscale](https://tailscale.com/) (free) is the
  recommended way and works from anywhere (see step 3).

## How it works

Rejected Draft is an Electron app, which means it's Chromium inside. When it is started with
`--remote-debugging-port=39222`, a small bridge (`server.mjs`) on the PC talks to it over the
Chrome DevTools Protocol on `127.0.0.1`.

**Device emulation.** The phone reports its screen size and pixel density, and the bridge makes
the game lay itself out as if it were that phone. The game ships a real mobile layout (its web
version runs on phones), so you get native-looking portrait UI with proper touch targets.

The phone then shows the game in one of two ways (menu → **Display**):

- **Native** (the default). The phone draws the game's real page itself, so text is sharp,
  scrolling is instant and runs at the phone's own frame rate, and only changes cross the network.
  - The bridge loads [rrweb](https://github.com/rrweb-io/rrweb) (MIT) into the game page; rrweb
    records the page and every change to it.
  - The phone rebuilds the page from that record, loading the game's own stylesheets and images
    from the bridge, which reads them straight out of the game's install folder.
  - A tap is sent as "this spot on this element", and the bridge finds where that element is on
    the PC. Scrolling happens on the phone and the PC follows. Each tap also carries where the
    phone's lists are scrolled, and the PC's are set to match first, so a tap lands on what you
    see even if the two had drifted apart.
  - Text fields, dropdowns and sliders use the phone's own keyboard, pickers and slider, and send
    what you choose.
  - The game is still running on the PC: every number and timer is the PC's.
- **Picture**: WebP screenshots at the phone's resolution, with touches replayed as real touch
  events. Use it if something looks wrong in native mode.
  - Up to 10 fps for 3 seconds after you touch something, 2 fps otherwise.
  - Nothing is sent when the screen hasn't changed.

Nothing in the game's files or saves is touched. The game keeps running and saving normally on
the PC. While a phone is connected, the PC window shows the phone layout. It switches back about
3 seconds after the phone disconnects, or 60 seconds after the phone page goes to the background
(even if the phone then disconnects), so coming back to the page is instant. To switch back
right away, use **Disconnect** in the phone's menu.
The recorder in the game page only runs while a phone is watching in native mode.

## Setup

### 1. Start the game with the remote flag

In Steam, open Rejected Draft's **Properties → General → Launch Options** and enter:

```
--remote-debugging-port=39222
```

Then quit and restart the game, from inside the game or by closing its window so it saves.

The DevTools port only listens on `127.0.0.1`, so other machines can't reach it. Any program
running on this PC as you could still drive the game through it.

### 2. Start the bridge

```powershell
git clone https://github.com/hpp3/rejected-draft-remote.git
cd rejected-draft-remote
npm install      # first time only
node server.mjs  # or double-click start-bridge.cmd
```

On first run it creates `config.json` with a random access token. It prints an authorization link
like `http://127.0.0.1:8787/?t=…`. Open that link once on each device: it sets a cookie for a year,
and the plain URL works after that. To revoke every device, delete the `token` line from
`config.json` and restart; a new token is generated.

To have it start whenever you sign in:
`powershell -ExecutionPolicy Bypass -File autostart.ps1` (add `-Remove` to undo). It logs to
`bridge.log`.

### 3. Reach the PC from your phone

The bridge listens on `127.0.0.1:8787` by default, so you need a way in. Recommended:
**Tailscale**, a free private network between your own devices.

1. Install Tailscale on the PC and on the phone, and sign in to the same account on both.
2. On the PC run `tailscale serve --bg 8787`. The first time, it may ask you to enable HTTPS for
   your tailnet; follow its link.
3. On the phone, open `https://<pc-name>.<your-tailnet>.ts.net/?t=<token>` once.
4. In Chrome's menu, choose **Add to Home screen → Install**. Over HTTPS it installs as a
   full-screen app.

Only your own devices can reach this URL. You don't need Tailscale **Funnel**: Funnel publishes a
port to the whole internet, and this setup deliberately doesn't. The serve setting survives
reboots; check it with `tailscale serve status`. If the page loads but says "Reconnecting…", the
bridge window prints a `refused a WebSocket (...)` line explaining why.

If you would rather not use `tailscale serve`, run
`node server.mjs --host 0.0.0.0` and use `http://<pc-tailscale-ip>:8787/?t=<token>`. This needs a
Windows Firewall rule allowing Node.js on that network. Plain HTTP also can't install as a
full-screen app, but the Fullscreen button still works.

## Using it

- **⋯ button** (drag it up or down to move it): opens the menu.
  - **Esc**: the game uses Esc a lot; on the main screen it opens Settings.
  - **Keyboard**: type text, then press Send.
  - **Fullscreen**.
  - **Launch game**: shown when the game isn't running. It launches through Steam, so your launch
    options apply.
  - **Display**: **Native** or **Picture** (see above). **Resync** fetches a fresh copy of the
    page in native mode, in case the phone's copy ever looks out of step with the PC.
  - **UI size**: below 100% fits more on screen, above 100% gives bigger UI.
  - Picture mode only: **FPS** after a tap, **Idle** fps the rest of the time, and **Quality**.
  - **Tap marks** (native mode), for checking where taps land: a blue ring where the phone felt
    your finger, and red marks drawn by the game page where it received the touch (ring) and the
    click (dot). The bridge also logs one `tap:` line per touch, naming what each side touched.
  - **Disconnect**: the PC window goes back to its normal layout at once, and the phone stays
    disconnected until you press **Reconnect** or reopen the app.
- **Tap, drag to scroll, and long-press** work as on the mobile web version. On a long-press, held
  half a second, the game gets the context action a phone would send, and the phone gives a
  short buzz. (It reaches the game as a right-click, after which the bridge moves the PC's mouse
  pointer off the page: left resting on a card, it would keep "hovering" whatever scrolled under
  it, so glossary cards would show their details on their own.)
- **Text fields and dropdowns** (native mode) open the phone's keyboard or picker directly. The
  Keyboard button works in both modes.
- **Sliders** (native mode) move on the phone as you drag, and the game follows as the value
  changes. Their grab area is taller than the game's thin tracks, so a finger near one catches it.
- **Android back gesture** sends Esc to the game; you can turn this off in the menu. In fullscreen,
  the first back press leaves fullscreen.
  - Chrome lets a page catch only one back press per tap: press Back twice without touching the
    screen in between and the second one leaves the page.
  - Swiping doesn't count as a tap.
- **Landscape** works: turn the phone and the game switches to its wide desktop layout. In a
  Chrome tab the address bar takes much of the height, so use the installed app or Fullscreen.
  - The Protocols sidebar is kept locked open in landscape (native mode). Unlocked, the game
    shrinks it to a rail that opens on mouse hover, which a finger can't do. Its lock button still
    closes it, until you turn the phone or reconnect.
  - A tap on a closed sidebar's rail locks it open again.
- **The Masterpiece Archive's skill tree** pans and pinch-zooms on the phone itself, so it
  follows your fingers at once, and the game is told where you've moved it as you go. A touch on
  the tree that doesn't move is a tap, sent to the game when your finger lifts. The game only
  builds the nodes on its own screen, so nodes you pan into view appear a moment later. The search
  box, buttons and zoom controls over the tree work as usual. (This works for any screen built on
  the same graph component, React Flow.)
- **Glossary cards** flip with a tap and stay flipped, also in landscape. The game itself only
  does that in its narrow layout and shows a card's back on mouse hover when wider; for a touch on
  a glossary card the bridge makes the page read as narrow while the tap is handled.
- If a screen draws on a canvas, native mode shows the canvas as a picture refreshed twice a
  second. (No screen seen so far uses one.)
- When the page is in the background, the PC stops sending, so it uses no data, and if the
  connection drops meanwhile the page doesn't try again until you come back to it. Coming back
  reconnects at once. A connection that died meanwhile but still looks open is replaced within 8
  seconds, and an attempt that hangs (no answer, no error) is given up after 6 and tried again.
- Scrolling is the phone's own: the PC follows where you scroll and doesn't send those positions
  back (a slow phone could apply one late and jump back), and the phone doesn't take a scroll the
  game made for one of yours.
- **A bad connection** shows as numbers in the top right corner, each only while it's bad: the
  latency from 300 ms (the time from phone to PC and back, or how long an answer is overdue) and
  packet loss from 5% (of the last 30 packets). They turn red from 700 ms or 15%. The menu always
  shows both. The bridge measures loss with Tailscale's own ping command, one small packet a second
  while the page is in front; without Tailscale only the latency is shown.
- **While the page isn't connected**, the corner says **Reconnecting…**, and **Disconnected** once
  that has taken 5 seconds (unless the full-screen "Reconnecting…" message is up: that appears only
  once an attempt fails, not while one hangs). Coming back to the page it says **Reconnecting…**
  until the screen is fresh again, whether over a new connection or the old one catching up.
- **While it says Reconnecting… or Disconnected, the game gets no input.** A tap then is dropped,
  not saved for later (it would land late, on a screen the phone isn't showing yet), and a red X
  shows where it didn't go through.
  A connection that has gone silent, with nothing heard for 15 seconds, counts as lost, so the page
  starts a new one instead of waiting on it (longer while it waits for the whole screen, which can
  take a while on a slow link, and longer again after each such restart).
- Once a minute the bridge logs how hard each phone's page is working: the share of its time
  spent applying the game's changes, long tasks, slow frames, memory and the number of elements
  in its view, and the connection's latency and packet loss. If the phone gets sluggish, that line
  shows when it started and whether it was the phone or the connection.
- After the bridge is updated, an open phone page reloads itself when it reconnects. So does an
  old copy the phone brings back from its cache when the app is reopened. The bridge logs "runs an
  old copy of the phone page" when that happens.
- Card art the game generates in memory (`blob:` images) is fetched from the game page by the
  bridge when the phone asks for it.

### Data use

Measured on a fresh save in a test copy of the game at a large phone's portrait size (384×797
CSS px). Your real game's screens may be busier.

**Native mode** sends only what changes, before WebSocket compression (the connection is
compressed, so real use is lower):

- A quiet screen: 1–6 KB/s.
- Opening a menu: about 40 KB in a burst.
- A busy animation (the intro): about 180 KB/s.
- The whole page, on connecting or after Resync: about 130–200 KB.

The bridge logs a per-minute total ("page updates").

**Picture mode**:

| Quality  | Frame size | Idle 2 fps, screen changing | While dragging |
|----------|-----------:|----------------------------:|---------------:|
| Saver    | ~17 KB     | ~22 KB/s (~80 MB/h)         | ~120 KB/s      |
| Balanced | ~30 KB     | ~60 KB/s (~215 MB/h)        | ~190 KB/s      |
| Sharp    | ~42 KB     | ~85 KB/s (~300 MB/h)        | ~140 KB/s      |

A screen that isn't changing costs nothing. The header's scrolling tips count as changing, so
expect the idle rate most of the time. Set Idle to ½ fps to cut the idle numbers by about four.
The live rate is shown at the top of the menu, and the bridge logs a per-minute total.

## Troubleshooting

| What you see | What to do |
|---|---|
| "Game not running" | Tap **Launch game**, or start it on the PC. |
| "…running, but without the remote flag" | Set the launch option (step 1) and restart the game. |
| "Not authorized" | Open the `?t=` link again on this device. |
| "Reconnecting…" | The bridge isn't reachable: check that it's running and that Tailscale is connected on both ends. |
| The PC window is stuck in the phone layout | Close the phone tab, or restart the game. Emulation also ends whenever the bridge stops. |
| On the PC, the game is drawn in a narrow strip of its window | After picture mode, Chromium can leave the game at the phone's size when the phone layout is undone. The bridge checks for this when it starts and whenever it undoes the phone layout, and puts it right within a second (it logs "restored its full-window layout"). Resizing the window also fixes it. |
| Native mode looks wrong or out of date | Menu → **Resync**. If a screen still looks wrong, switch **Display** to **Picture**. |
| Numbers in the top right corner, such as "480 ms · 12% loss" | The connection between the phone and the PC is slow or losing packets, so taps take longer. Try switching between Wi-Fi and mobile data. |
| The phone gets choppy or very slow, and reconnecting doesn't help | Close the browser tab (or the browser) and open the page again. The bridge's per-minute "phone #…" lines show how hard the page was working before. |
| Taps land beside their target, further off toward the bottom right | The game's UI zoom: with the phone layout on, Chromium stretches touch positions by it. The bridge measures the zoom when a phone connects and adjusts for it (it logs "the game's UI zoom is 115%"), and re-measures from where touches land if the zoom changes. Turn on **Tap marks** to see where taps go. |
| The UI is too big or small on the phone | If you set a UI zoom in the game's settings on the PC, it applies here too; adjust **UI size** in the menu. |

Options: `--host`, `--port`, `--cdp-port`, all also settable in `config.json`.

## Files

- `server.mjs`: the bridge. It talks to the game over the DevTools protocol, serves the phone page
  and the game's assets, and relays the page and your input.
- `public/`: the phone page (`index.html`), its web-app manifest and icon.
- `start-bridge.cmd`, `autostart.ps1`: start the bridge by hand, or at every sign-in.
- `dev/`: tools for working on the bridge, including a test copy of the game with its own save.
  See [dev/README.md](dev/README.md).
- `config.json` (created on first run, not in the repository): your access token and any
  settings you add.

## License

[MIT](LICENSE), for this project's own code. It doesn't cover Rejected Draft or any of its files,
which belong to the game's developers. [rrweb](https://github.com/rrweb-io/rrweb), installed by
`npm install`, is also MIT-licensed.
