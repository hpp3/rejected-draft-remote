// Evaluates one JavaScript expression in a page over the DevTools protocol and prints the result.
//   node dev/tools/cdp-eval.mjs <devtools-port> "<expression>" [part-of-the-page-url]
//   node dev/tools/cdp-eval.mjs <devtools-port> @<script-file> [part-of-the-page-url]
// Examples:
//   node dev/tools/cdp-eval.mjs 39223 "document.title"                      (the test copy of the game)
//   node dev/tools/cdp-eval.mjs 39223 '@dev/fakeflow.js'                    (add the Archive stand-in)
//   node dev/tools/cdp-eval.mjs 9222 "replayer.iframe.contentDocument.title" localhost:8788
//                                       (the phone page in an emulator's Chrome, after adb forward)
// Promises are awaited. Don't point it at the game you play unless the expression only reads.
import fs from 'fs';
import WebSocket from 'ws';

const [port, arg, match = ''] = process.argv.slice(2);
const expression = arg?.startsWith('@') ? fs.readFileSync(arg.slice(1), 'utf8') : arg;
if (!port || !expression) {
  console.error('usage: node dev/tools/cdp-eval.mjs <devtools-port> "<expression>"|@<script-file> [part-of-the-page-url]');
  process.exit(2);
}
const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = pages.find(p => p.type === 'page' && p.url.includes(match));
if (!page) {
  console.error('no page found' + (match ? ` whose URL contains "${match}"` : ''));
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
ws.on('open', () => ws.send(JSON.stringify({
  id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true },
})));
ws.on('message', data => {
  const m = JSON.parse(data);
  if (m.id !== 1) return;
  const r = m.result || {};
  if (r.exceptionDetails) {
    console.error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(r.result?.value ?? r.result, null, 1));
  }
  ws.close();
});
