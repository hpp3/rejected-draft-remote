// Sandbox only: a stand-in for the Masterpiece Archive's React Flow graph, with the same class names,
// a store reachable the way __rdr.flow finds it, visible-only rendering, a dotted background, a
// controls panel and per-node tap counters.
(() => {
  document.getElementById('fakeflow')?.remove();
  if (window.__ffResize) removeEventListener('resize', window.__ffResize);
  const rf = document.createElement('div');
  rf.id = 'fakeflow';
  rf.className = 'react-flow';
  rf.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#18181b;overflow:hidden;color:#eee;font:14px sans-serif';
  rf.innerHTML =
    '<svg class="react-flow__background" style="position:absolute;width:100%;height:100%;top:0;left:0;z-index:0;pointer-events:none">' +
    '<pattern id="fpat" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="2" fill="#71717a"></circle></pattern>' +
    '<rect width="100%" height="100%" fill="url(#fpat)"></rect></svg>' +
    '<div class="react-flow__renderer" style="position:absolute;width:100%;height:100%;top:0;left:0;z-index:1">' +
    '<div class="react-flow__pane draggable" style="position:absolute;width:100%;height:100%;top:0;left:0">' +
    '<div class="react-flow__viewport xyflow__viewport react-flow__container" style="transform-origin:0 0;position:absolute;top:0;left:0"></div>' +
    '</div></div>' +
    '<div class="react-flow__panel react-flow__controls" style="position:absolute;right:12px;bottom:12px;z-index:5">' +
    '<button class="nopan nodrag" id="ffzoom" style="font-size:22px;padding:8px 16px">+</button>' +
    '<span id="ffcount" style="margin-left:8px">0</span></div>';
  const vp = rf.querySelector('.react-flow__viewport'), pat = rf.querySelector('#fpat'), GAP = 28;
  const nodes = [];
  for (let j = 0; j < 16; j++) for (let i = 0; i < 15; i++) nodes.push({ id: j * 15 + i, x: i * 220, y: j * 150, w: 160, h: 90, taps: 0, el: null });
  let T = { x: 20, y: 20, z: 0.6 };
  const taps = [];
  function render() {
    vp.style.transform = `translate(${T.x}px,${T.y}px) scale(${T.z})`;
    const s = GAP * T.z;
    pat.setAttribute('x', T.x % s);
    pat.setAttribute('y', T.y % s);
    pat.setAttribute('width', s);
    pat.setAttribute('height', s);
    const w = rf.clientWidth, h = rf.clientHeight;
    for (const n of nodes) {
      const sx = n.x * T.z + T.x, sy = n.y * T.z + T.y;
      const vis = sx + n.w * T.z > 0 && sy + n.h * T.z > 0 && sx < w && sy < h;
      if (vis && !n.el) {
        const d = document.createElement('div');
        d.className = 'react-flow__node react-flow__node-skillNode';
        d.style.cssText = `position:absolute;transform:translate(${n.x}px,${n.y}px);width:${n.w}px;height:${n.h}px;` +
          'background:#3f3f46;border:2px solid #a1a1aa;border-radius:8px;display:flex;align-items:center;' +
          'justify-content:center;flex-direction:column;cursor:pointer;font-size:22px';
        d.innerHTML = `<b>N${n.id}</b><span>${n.taps}</span>`;
        d.addEventListener('click', () => { n.taps++; d.lastChild.textContent = n.taps; taps.push(n.id); });
        n.el = d;
        vp.appendChild(d);
      } else if (!vis && n.el) { n.el.remove(); n.el = null; }
    }
  }
  const store = {
    getState: () => ({
      minZoom: 0.1, maxZoom: 2, transform: [T.x, T.y, T.z],
      panZoom: { setViewport(v) { T = { x: v.x, y: v.y, z: v.zoom }; render(); return Promise.resolve(true); } },
    }),
  };
  vp['__reactFiber$fake'] = { memoizedProps: { value: store }, return: null };
  rf.querySelector('#ffzoom').addEventListener('click', () => {
    const cx = rf.clientWidth / 2, cy = rf.clientHeight / 2, z = Math.min(2, T.z * 1.25);
    T = { x: cx - (cx - T.x) * z / T.z, y: cy - (cy - T.y) * z / T.z, z };
    render();
    const c = document.getElementById('ffcount');
    c.textContent = +c.textContent + 1;
  });
  document.body.appendChild(rf);
  window.__ffResize = render;
  addEventListener('resize', render);
  render();
  window.__ff = { get T() { return T; }, taps, shown: () => vp.children.length, render };
  return 'fake flow: ' + vp.children.length + ' nodes shown';
})()
