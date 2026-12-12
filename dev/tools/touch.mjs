// Sends real touch input to a page over the DevTools protocol, in the page's CSS pixels. Useful for
// driving the phone page in an emulator's Chrome (adb forward tcp:9222
// localabstract:chrome_devtools_remote), including two-finger pinches.
//   node dev/tools/touch.mjs <devtools-port> <part-of-the-page-url> tap   <x> <y>
//   node dev/tools/touch.mjs <devtools-port> <part-of-the-page-url> drag  <x> <y> <x2> <y2> [steps]
//   node dev/tools/touch.mjs <devtools-port> <part-of-the-page-url> pinch <cx> <cy> <spread> <spread2> [steps]
// A pinch puts two fingers side by side around (cx, cy), <spread> px apart, and moves them until
// they are <spread2> px apart: larger zooms in, smaller zooms out.
import WebSocket from 'ws';

const [port, match, kind, ...nums] = process.argv.slice(2);
const n = nums.map(Number);
const usage = () => {
  console.error('usage: node dev/tools/touch.mjs <devtools-port> <part-of-the-page-url> ' +
    'tap <x> <y> | drag <x> <y> <x2> <y2> [steps] | pinch <cx> <cy> <spread> <spread2> [steps]');
  process.exit(2);
};
const need = { tap: 2, drag: 4, pinch: 4 }[kind];
if (!port || match == null || !need || n.length < need || n.some(Number.isNaN)) usage();

const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = pages.find(p => p.type === 'page' && p.url.includes(match));
if (!page) {
  console.error(`no page found whose URL contains "${match}"`);
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, no) => { ws.once('open', ok); ws.once('error', no); });
let nextId = 0;
const waiting = new Map();
ws.on('message', data => {
  const m = JSON.parse(data);
  waiting.get(m.id)?.(m);
  waiting.delete(m.id);
});
const send = (method, params) => new Promise(ok => {
  const id = ++nextId;
  waiting.set(id, ok);
  ws.send(JSON.stringify({ id, method, params }));
});
const touch = (type, touchPoints) => send('Input.dispatchTouchEvent', { type, touchPoints });
const sleep = ms => new Promise(ok => setTimeout(ok, ms));

if (kind === 'pinch') {
  const [cx, cy, s0, s1, steps = 15] = n;
  const fingers = s => [{ x: cx - s / 2, y: cy, id: 1 }, { x: cx + s / 2, y: cy, id: 2 }];
  await touch('touchStart', fingers(s0));
  for (let i = 1; i <= steps; i++) {
    await sleep(30);
    await touch('touchMove', fingers(s0 + (s1 - s0) * i / steps));
  }
} else {
  const [x, y, x2 = x, y2 = y, steps = kind === 'drag' ? 10 : 0] = n;
  await touch('touchStart', [{ x, y, id: 1 }]);
  for (let i = 1; i <= steps; i++) {
    await sleep(30);
    await touch('touchMove', [{ x: x + (x2 - x) * i / steps, y: y + (y2 - y) * i / steps, id: 1 }]);
  }
}
await sleep(60);
await touch('touchEnd', []);
ws.close();
