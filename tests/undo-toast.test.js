// 反馈撤销键 + 双击误弹修复测试（2026-12-05）：toast 撤销 6 秒大按钮、
// 断线/整理/删除/剪切撤销真恢复、双击候选 pointerdown 判定 + pointerup 无拖动才开面板
process.env.ACCESS_TOKEN = 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('toast 撤销：停留 6 秒、按钮大可点区', () => {
  assert.ok(HTML.includes("}, 6000);"), 'toastUndo 停留 6000ms');
  assert.ok(!HTML.includes("}, 4200);"), '旧 4200ms 已移除');
  const m = HTML.match(/#toast \.toast-undo\{([^}]*)\}/);
  assert.ok(m, 'toast-undo 样式存在');
  assert.ok(m[1].includes('min-height:44px'), '撤销按钮最小高度 44px');
  assert.ok(m[1].includes('padding:12px 18px'), '撤销按钮加大内边距');
});

test('删除/剪切/清空走带撤销的 toast', () => {
  assert.ok(HTML.includes("toastUndo('已删除')"), '删除带撤销');
  assert.ok(HTML.includes("toastUndo('已剪切，可在…菜单粘贴')"), '剪切带撤销');
  assert.ok(HTML.includes("toastUndo('已清空')"), '清空带撤销');
  assert.ok(HTML.includes("toastUndo('已断开连线')"), '断线带撤销');
  assert.ok(HTML.includes("toastUndo('画布已整理')"), '整理带撤销');
});

test('双击修复：候选在 pointerdown 判定、面板在 pointerup 无拖动时开', () => {
  assert.ok(HTML.includes('dblCandidate: dblCand'), '手势记录双击候选');
  assert.ok(HTML.includes('g.dblCandidate && (g.dist || 0) <= DRAG_DEAD'), 'pointerup 无拖动才开面板');
  assert.ok(!HTML.includes("mode: 'dbl'"), '不再有 pointerdown 直接开面板的 dbl 模式');
  assert.ok(HTML.includes("$('promptMask').addEventListener('click', function () { if (isRetargetedClick(null)) return; closePromptCard(); })"), '面板 mask 忽略打开手势的重定向 click');
  assert.ok(HTML.includes("$('sheetMask').addEventListener('click', function () { if (isRetargetedClick(null)) return; closeSheet(); })"), 'sheet mask 同守卫');
  assert.ok(HTML.includes('function isRetargetedClick'), '守卫只吞重定向 click，真点放行');
  assert.ok(!HTML.includes('openPromptCard(nid);\n      return;'), 'pointerdown 不再开面板');
});

function loadDS() {
  const blocks = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const server = { canvas: null };
  function jsonRes(data) {
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  }
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { pathname: '/', href: 'http://localhost/' },
    navigator: {},
    document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, addEventListener() {} }), addEventListener() {}, body: { appendChild() {} } },
    requestAnimationFrame: (f) => setTimeout(f, 0),
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    fetch: async (url, opts) => {
      const method = (opts && opts.method) || 'GET';
      if (String(url).includes('/api/canvas/state')) {
        if (method === 'POST') {
          const body = JSON.parse(opts.body);
          server.canvas = { nodes: body.nodes, edges: body.edges, groups: body.groups, viewport: body.viewport };
          return jsonRes({ state: server.canvas, idMap: {} });
        }
        return jsonRes(server.canvas);
      }
      return jsonRes({});
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.dispatchEvent = () => true;
  vm.createContext(sandbox);
  vm.runInContext(blocks.find((b) => b.includes('function layeredLayout')), sandbox);
  vm.runInContext(blocks.find((b) => b.includes('ProductionState')), sandbox);
  return { DS: sandbox.ProductionState, server };
}

function node(id, x, y) {
  return { id, nodeType: 'text', title: id, position: { x, y }, size: { width: 300, height: 200 }, content: '{}', prompt: '', status: 'idle', result: null, error: null };
}

function fingerprint(state) {
  const nodes = (state.canvas.nodes || []).map((n) => n.id + '@' + n.position.x + ',' + n.position.y).sort();
  const edges = (state.canvas.edges || []).map((e) => e.source + '>' + e.target).sort();
  const groups = (state.groups || []).map((g) => g.id + ':' + (g.memberIds || []).slice().sort().join('+')).sort();
  return JSON.stringify({ nodes, edges, groups });
}

async function openState() {
  const { DS, server } = loadDS();
  server.canvas = {
    nodes: [node('n1', 900, 500), node('n2', 100, 900), node('n3', 500, 100)],
    edges: [
      { id: 'e1', source: 'n1', target: 'n2' },
      { id: 'e2', source: 'n2', target: 'n3' },
    ],
    groups: [],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
  };
  const ls = { get: () => null, set: () => {} };
  const state = await DS.openProject(ls, 'p1');
  return { DS, state };
}

test('撤销真恢复：断线', async () => {
  const { DS, state } = await openState();
  const before = fingerprint(state);
  await DS.disconnect(state, 'n1', 'n2');
  assert.equal(state.canvas.edges.length, 1, '断线后剩 1 条');
  assert.notEqual(fingerprint(state), before);
  assert.equal(await DS.undo(state), true);
  assert.equal(fingerprint(state), before, '撤销后连线恢复');
});

test('撤销真恢复：整理', async () => {
  const { DS, state } = await openState();
  const before = fingerprint(state);
  await DS.tidyCanvas(state);
  assert.notEqual(fingerprint(state), before, '整理改变了位置');
  assert.equal(await DS.undo(state), true);
  assert.equal(fingerprint(state), before, '撤销后位置恢复');
});

test('撤销真恢复：删除', async () => {
  const { DS, state } = await openState();
  const before = fingerprint(state);
  await DS.deleteNodes(state, ['n2']);
  assert.equal(state.canvas.nodes.length, 2, '删除后剩 2 个节点');
  assert.equal(state.canvas.edges.length, 0, '相关连线一并删除');
  assert.equal(await DS.undo(state), true);
  assert.equal(fingerprint(state), before, '撤销后节点与连线恢复');
});

test('缩放上限 800%：pinch/wheel clamp 8、存档不截断', () => {
  assert.ok(HTML.includes('Math.min(8, gesture.zoom0'), 'pinch 上限 8');
  assert.ok(HTML.includes('Math.min(8, viewport.zoom * Math.pow(1.1'), 'wheel 上限 8');
  assert.ok(!HTML.includes('Math.min(3, gesture.zoom0'), '旧 pinch 上限 3 已移除');
  const S = require('../server.js');
  const hi = S.sanitizeCanvas({ nodes: [], edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 8 } }, S.seedCanvas());
  assert.equal(hi.canvas.viewport.zoom, 8, '800% 存档不回落');
  const over = S.sanitizeCanvas({ nodes: [], edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 20 } }, S.seedCanvas());
  assert.equal(over.canvas.viewport.zoom, 8, '超上限截到 8');
  const lo = S.sanitizeCanvas({ nodes: [], edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 0.01 } }, S.seedCanvas());
  assert.equal(lo.canvas.viewport.zoom, 0.1, '下限 10%');
});

test('节点默认尺寸改回原档（图片宽 240）：存档往返不漂移、整理不动点', async () => {
  const { DS, state } = await openState();
  const wh = (s) => s.w + 'x' + s.h;
  assert.equal(wh(DS.UISIZE.text), '240x118');
  assert.equal(wh(DS.UISIZE.video), '264x148');
  assert.equal(wh(DS.UISIZE.image), '144x256');
  assert.equal(wh(DS.nodeSize({ nodeType: 'video', content: JSON.stringify({ ratio: '16:9' }) })), '264x148');
  assert.equal(wh(DS.nodeSize({ nodeType: 'image', content: JSON.stringify({ ratio: '9:16' }) })), '144x256');
  assert.equal(wh(DS.nodeSize({ nodeType: 'image', content: JSON.stringify({ ratio: '1:1' }) })), '220x220');
  assert.equal(wh(DS.nodeSize({ nodeType: 'text', content: '{}' })), '240x118');
  const pos = () => JSON.stringify(state.canvas.nodes.map((n) => [n.id, n.position.x, n.position.y]));
  await DS.tidyCanvas(state);
  const p1 = pos();
  await DS.tidyCanvas(state);
  assert.equal(pos(), p1, '新尺寸下整理仍是不动点');
  const S = require('../server.js');
  const out = S.sanitizeCanvas({ nodes: [{ id: 'x1', nodeType: 'image', position: { x: 0, y: 0 }, size: { width: 144, height: 256 }, content: '{}', ratio: '9:16' }], edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 } }, S.seedCanvas());
  assert.deepEqual(out.canvas.nodes[0].size, { width: 144, height: 256 }, '存档尺寸往返不漂移');
});

test('撤销真恢复：剪切（原节点消失、撤销恢复、粘贴可用）', async () => {
  const { DS, state } = await openState();
  const before = fingerprint(state);
  await DS.cutNodes(state, ['n3']);
  assert.equal(state.canvas.nodes.length, 2, '剪切后原节点立即消失');
  assert.equal(state.clipboard.nodes.length, 1, '剪贴板有 1 个节点');
  assert.equal(await DS.undo(state), true);
  assert.equal(fingerprint(state), before, '撤销后剪切的节点恢复');
  const ids = await DS.pasteNodes(state, { x: 2000, y: 2000 });
  assert.equal(ids.length, 1, '粘贴出 1 个节点');
  assert.equal(state.canvas.nodes.length, 4, '粘贴后节点数 +1');
});
