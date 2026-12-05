// 结合版同步测试（2026-12-05）：图片↔视频传递拒连、customSize 存取、整理单算法幂等
process.env.ACCESS_TOKEN = process.env.ACCESS_TOKEN || 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../server.js');

function node(id, nodeType) {
  return { id, nodeType, title: id, position: { x: 0, y: 0 }, content: '{}', prompt: '', status: 'idle' };
}
function canvasOf(nodes, edges) {
  return S.sanitizeCanvas({ nodes, edges, groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 } }, null).canvas;
}

test('传递拒连：图片经图片链已达视频时，图片→视频直连被丢弃计数', () => {
  const nodes = [node('i1', 'image'), node('i2', 'image'), node('v1', 'video')];
  const edges = [
    { id: 'e1', source: 'i1', target: 'i2' },
    { id: 'e2', source: 'i2', target: 'v1' },
    { id: 'e3', source: 'i1', target: 'v1' },
  ];
  const out = S.sanitizeCanvas({ nodes, edges, groups: [], viewport: {} }, null);
  assert.equal(out.canvas.edges.length, 2);
  assert.equal(out.illegalEdges, 1);
  assert.ok(!out.canvas.edges.some((e) => e.source === 'i1' && e.target === 'v1'));
});

test('传递拒连：图片→视频→视频链上，图片→第二视频被拒（下游可达）', () => {
  const nodes = [node('i1', 'image'), node('v1', 'video'), node('v2', 'video')];
  const canvas = canvasOf(nodes, [
    { id: 'e1', source: 'i1', target: 'v1' },
    { id: 'e2', source: 'v1', target: 'v2' },
  ]);
  const v = S.validateConnection(canvas, 'i1', 'v2');
  assert.equal(v.ok, false);
  assert.match(v.reason, /下游/);
});

test('传递拒连：反向（源已在目标上游链里）被拒', () => {
  // v1 -> v2, i1 -> v2 已存在；再连 i1 -> v1 时 v1 经 v2 与 i1 已同链？
  // 构造：i1->v1, v1->v2；连 v2->i1 不合法矩阵先行。改用：i2->i1, i1->v1；连 i2->v1 应被拒（i2 下游可达 v1）
  const nodes = [node('i1', 'image'), node('i2', 'image'), node('v1', 'video')];
  const canvas = canvasOf(nodes, [
    { id: 'e1', source: 'i2', target: 'i1' },
    { id: 'e2', source: 'i1', target: 'v1' },
  ]);
  const v = S.validateConnection(canvas, 'i2', 'v1');
  assert.equal(v.ok, false);
  assert.match(v.reason, /下游/);
  // 上游链文案：i1->v1 存在时再连 v1 的上游图片 i2->v1 不算；用 transitivePairBlock 直接验反向
  const block = S.transitivePairBlock(
    [{ source: 'i1', target: 'v1' }, { source: 'v1', target: 'v2' }],
    'v2', 'i1', 'video', 'image');
  assert.match(block, /上游链/);
});

test('传递拒连只限图片↔视频：文本→图片→视频后文本→视频照常可连', () => {
  const nodes = [node('t1', 'text'), node('i1', 'image'), node('v1', 'video')];
  const out = S.sanitizeCanvas({
    nodes,
    edges: [
      { id: 'e1', source: 't1', target: 'i1' },
      { id: 'e2', source: 'i1', target: 'v1' },
      { id: 'e3', source: 't1', target: 'v1' },
    ],
    groups: [], viewport: {},
  }, null);
  assert.equal(out.canvas.edges.length, 3);
  assert.equal(out.illegalEdges, 0);
});

test('图片→音频矩阵拒连（服务端）', () => {
  const canvas = canvasOf([node('i1', 'image'), node('a1', 'audio')], []);
  const v = S.validateConnection(canvas, 'i1', 'a1');
  assert.equal(v.ok, false);
});

test('许愿校验同源：validatePlan 传递连线被丢弃', () => {
  const canvas = canvasOf(
    [node('i1', 'image'), node('i2', 'image'), node('v1', 'video')],
    [{ id: 'e1', source: 'i1', target: 'i2' }, { id: 'e2', source: 'i2', target: 'v1' }]);
  const { actions, dropped } = S.validatePlan([
    { type: 'connectNodes', source: 'i1', target: 'v1' },
  ], canvas);
  assert.equal(actions.length, 0);
  assert.equal(dropped.length, 1);
  assert.match(dropped[0].reason, /已经连上了/);
});

test('customSize 存取：字段与 content 同步、钳制、size 跟随', () => {
  const n = node('i1', 'image');
  n.customSize = { w: 320, h: 200 };
  const out = S.sanitizeCanvas({ nodes: [n], edges: [], groups: [], viewport: {} }, null);
  const got = out.canvas.nodes[0];
  assert.deepEqual(got.customSize, { w: 320, h: 200 });
  assert.deepEqual(got.size, { width: 320, height: 200 });
  assert.deepEqual(JSON.parse(got.content).customSize, { w: 320, h: 200 });

  const n2 = node('i2', 'image');
  n2.content = JSON.stringify({ customSize: { w: 40, h: 99999 } });
  const out2 = S.sanitizeCanvas({ nodes: [n2], edges: [], groups: [], viewport: {} }, null);
  assert.deepEqual(out2.canvas.nodes[0].customSize, { w: 120, h: 1600 });

  const n3 = node('i3', 'image');
  n3.content = JSON.stringify({ customSize: { w: 'x' } });
  const out3 = S.sanitizeCanvas({ nodes: [n3], edges: [], groups: [], viewport: {} }, null);
  assert.equal(out3.canvas.nodes[0].customSize, null);
  assert.equal(JSON.parse(out3.canvas.nodes[0].content).customSize, undefined);
});

/* ---- 前端整理单算法：从 index.html 抽 MC 逻辑块在 vm 中运行 ---- */
function loadMC() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const mcBlock = blocks.find((b) => b.includes('function layeredLayout'));
  assert.ok(mcBlock, 'MC script block found');
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: () => Promise.reject(new Error('no network in test')),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { pathname: '/', href: 'http://localhost/' },
    navigator: {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(mcBlock, sandbox);
  return sandbox.CanvasCore;
}

test('整理单算法：layeredLayout 幂等（整理两次结果一致）', () => {
  const MC = loadMC();
  assert.equal(MC.tidySchemeOpts('compact').maxWidth, 1500);
  const items = [
    { id: 't1', kind: 'text', w: 240, h: 142, x: 500, y: 300 },
    { id: 's1', kind: 'storyboard', w: 240, h: 172, x: 100, y: 600 },
    { id: 'i1', kind: 'image', w: 144, h: 280, x: 900, y: 100 },
    { id: 'i2', kind: 'image', w: 220, h: 244, x: 200, y: 900 },
    { id: 'v1', kind: 'video', w: 264, h: 172, x: 700, y: 500 },
    { id: 'v2', kind: 'video', w: 264, h: 172, x: 50, y: 50 },
    { id: 'a1', kind: 'audio', w: 240, h: 108, x: 400, y: 800 },
    { id: 'm1', kind: 'merge', w: 264, h: 172, x: 1000, y: 700 },
    { id: 'x1', kind: 'text', w: 240, h: 142, x: 300, y: 200 },
  ];
  const edges = [
    { source: 't1', target: 's1' },
    { source: 's1', target: 'i1' }, { source: 's1', target: 'i2' },
    { source: 'i1', target: 'v1' }, { source: 'i2', target: 'v2' },
    { source: 'a1', target: 'v1' },
    { source: 'v1', target: 'm1' }, { source: 'v2', target: 'm1' },
  ];
  const once = MC.layeredLayout(items, edges, MC.tidySchemeOpts('compact'));
  const items2 = items.map((u) => ({ ...u, x: once[u.id].x, y: once[u.id].y }));
  const twice = MC.layeredLayout(items2, edges, MC.tidySchemeOpts('compact'));
  assert.deepEqual(twice, once);
  // 左→右分层：上游 x 小于下游 x（同行内）
  assert.ok(once.t1.x < once.s1.x);
  assert.ok(once.s1.x < once.i1.x);
  // 孤立节点在末尾带：x1 与主链不重叠
  const rects = items.map((u) => ({ id: u.id, x: once[u.id].x, y: once[u.id].y, w: u.w, h: u.h }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      assert.equal(overlap, false, a.id + ' overlaps ' + b.id);
    }
  }
});

test('前端传递拒连与服务端同源：MC.canConnectNodes 图片↔视频传递拒连', () => {
  const MC = loadMC();
  const canvas = {
    nodes: [
      { id: 'i1', nodeType: 'image', title: 'i1', content: '{}' },
      { id: 'i2', nodeType: 'image', title: 'i2', content: '{}' },
      { id: 'v1', nodeType: 'video', title: 'v1', content: '{}' },
      { id: 't1', nodeType: 'text', title: 't1', content: '{}' },
    ],
    edges: [
      { id: 'e1', source: 'i1', target: 'i2' },
      { id: 'e2', source: 'i2', target: 'v1' },
      { id: 'e3', source: 't1', target: 'i1' },
    ],
  };
  assert.equal(MC.canConnectNodes(canvas, 'i1', 'v1').ok, false);
  assert.equal(MC.canConnectNodes(canvas, 't1', 'v1').ok, true);
  // batch26: t1->i1 已存在，i1->t1 构成两节点环，按 LibTV 最终实测成环拒连
  assert.equal(MC.canConnectNodes(canvas, 'i1', 't1').ok, false);
  assert.equal(MC.canConnectNodes(canvas, 'i1', 't1').reason, '不能连：会形成循环依赖');
  const canvas2 = { nodes: [...canvas.nodes, { id: 't2', nodeType: 'text', title: 't2', content: '{}' }], edges: canvas.edges };
  assert.equal(MC.canConnectNodes(canvas2, 'i1', 't2').ok, true); // image>text 合法、非传递对且不成环
});
