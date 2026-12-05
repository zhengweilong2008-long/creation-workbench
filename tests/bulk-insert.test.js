// 多选资产批量插入：一次保存建多节点（50 个也不逐个请求）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadDS() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: () => Promise.reject(new Error('no network in test')),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { pathname: '/', href: 'http://localhost/' },
    navigator: {},
    document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, addEventListener() {} }), addEventListener() {}, body: { appendChild() {} } },
    requestAnimationFrame: (f) => setTimeout(f, 0),
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.dispatchEvent = () => true;
  vm.createContext(sandbox);
  vm.runInContext(blocks.find((b) => b.includes('function layeredLayout')), sandbox);
  vm.runInContext(blocks.find((b) => b.includes('ProductionState')), sandbox);
  return sandbox.ProductionState;
}

test('addNodes: 50 个资产节点只保存一次，全部落盘并回真实 id', async () => {
  const DS = loadDS();
  let saves = 0;
  const state = {
    ls: { get: () => null, set: () => {} },
    pid: 'p_bulk',
    canvas: { nodes: [], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 } },
    groups: [], undoStack: [], redoStack: [], selection: [], _saveChain: Promise.resolve(), _localSeq: 0,
    api: {
      saveCanvas(payload) {
        saves++;
        const idMap = {};
        const nodes = payload.nodes.map((n, i) => {
          const real = 'n_' + (i + 1);
          idMap[n.id] = real;
          return { ...n, id: real };
        });
        return Promise.resolve({ idMap, state: { nodes, edges: payload.edges, groups: payload.groups, viewport: payload.viewport } });
      },
      getCanvas() { return Promise.resolve({ nodes: [], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 } }); },
    },
  };
  const items = Array.from({ length: 50 }, (_, i) => ({
    type: 'upload',
    pos: { x: 200 + (i % 8) * 324, y: 200 + Math.floor(i / 8) * 344 },
    extra: {
      title: '素材' + (i + 1), status: 'success', result: '/api/outputs/a' + i + '.png',
      content: { platform: 'upload', mediaType: 'image', assetId: 'asset_' + i },
    },
  }));
  const nodes = await DS.addNodes(state, items);
  assert.equal(saves, 1, '批量插入只发一次保存');
  assert.equal(nodes.length, 50);
  assert.equal(state.canvas.nodes.length, 50);
  assert.equal(new Set(nodes.map((n) => n.id)).size, 50, '节点 id 不重复');
  assert.ok(nodes.every((n) => n.status === 'success' && n.result), '节点带真实产物');
  assert.equal(state.undoStack.length, 1, '整批只占一个撤销步');
});
