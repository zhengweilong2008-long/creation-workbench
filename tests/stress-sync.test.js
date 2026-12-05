// 压力深测同步测试（2026-12-05）：自连拒连共享校验、100 节点整理无重叠/幂等/交叉下降、布局确定性
process.env.ACCESS_TOKEN = process.env.ACCESS_TOKEN || 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../server.js');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 100 节点压力图：多链/分叉/汇合/菱形/跨层长线/孤立/3 组（与演示压力 harness 同构）
function buildStressCanvas(seed) {
  const rnd = mulberry32(seed);
  const types = ['text', 'image', 'video', 'storyboard', 'audio'];
  const nodes = [];
  for (let i = 0; i < 100; i++) {
    nodes.push({
      id: 'n' + i, nodeType: types[i % types.length], title: 'n' + i,
      position: { x: Math.floor(rnd() * 4000), y: Math.floor(rnd() * 4000) },
      size: { width: 300, height: 200 }, content: '{}', prompt: '', status: 'idle',
    });
  }
  const edges = [];
  const seen = new Set();
  function addEdge(a, b) {
    if (a === b) return;
    const k = a + '>' + b;
    if (seen.has(k)) return;
    seen.add(k);
    edges.push({ id: 'e' + edges.length, source: 'n' + a, target: 'n' + b });
  }
  // 6 条主链（每条 12 节点），链间分叉/汇合/菱形
  for (let c = 0; c < 6; c++) {
    const base = c * 12;
    for (let i = 0; i < 11; i++) addEdge(base + i, base + i + 1);
    addEdge(base + 2, base + 5); // 跨层长线
    addEdge(base + 3, base + 6);
    addEdge(base + 4, base + 6); // 汇合
    addEdge(base + 6, base + 8);
    addEdge(base + 6, base + 9); // 分叉
    addEdge(base + 8, base + 10);
    addEdge(base + 9, base + 10); // 菱形闭合
  }
  addEdge(11, 24); addEdge(23, 36); addEdge(35, 48); addEdge(47, 60); addEdge(59, 71); // 链间长线
  addEdge(72, 73); addEdge(73, 74); addEdge(74, 75); // 第 7 小链
  // n76..n99 孤立（24 个）
  const groups = [
    { id: 'gA', name: '组A', color: 'blue', memberIds: ['n13', 'n14', 'n15', 'n16'], pad: 18, frame: null },
    { id: 'gB', name: '组B', color: 'green', memberIds: ['n38', 'n39', 'n40', 'n41'], pad: 18, frame: null },
    { id: 'gC', name: '组C', color: 'pink', memberIds: ['n62', 'n63', 'n64', 'n65'], pad: 18, frame: null },
  ];
  return { nodes, edges, groups, viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
}

function rectOf(n) { return { id: n.id, x: n.position.x, y: n.position.y, w: n.size.width, h: n.size.height + 24 }; }
function overlaps(a, b) { return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y; }
function segCross(p1, p2, p3, p4) {
  const d = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x);
  if (Math.abs(d) < 1e-9) return false;
  const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / d;
  const u = ((p3.x - p1.x) * (p2.y - p1.y) - (p3.y - p1.y) * (p2.x - p1.x)) / d;
  return t > 0.001 && t < 0.999 && u > 0.001 && u < 0.999;
}
function countCrossings(canvas) {
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const segs = canvas.edges.map((e) => {
    const s = byId.get(e.source), t = byId.get(e.target);
    return [
      { x: s.position.x + s.size.width, y: s.position.y + (s.size.height + 24) / 2 },
      { x: t.position.x, y: t.position.y + (t.size.height + 24) / 2 },
    ];
  });
  let c = 0;
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const a = canvas.edges[i], b = canvas.edges[j];
      if (a.source === b.source || a.source === b.target || a.target === b.source || a.target === b.target) continue;
      if (segCross(segs[i][0], segs[i][1], segs[j][0], segs[j][1])) c++;
    }
  }
  return c;
}

test('自连拒连：validateConnection/validateConnectionTypes 对文本自连拒绝', () => {
  const canvas = S.sanitizeCanvas({
    nodes: [{ id: 't1', nodeType: 'text', title: 't1', position: { x: 0, y: 0 }, content: '{}', prompt: '', status: 'idle' }],
    edges: [], groups: [], viewport: {},
  }, null).canvas;
  const v = S.validateConnection(canvas, 't1', 't1');
  assert.equal(v.ok, false);
  assert.match(v.reason, /连到自己/);
  const vt = S.validateConnectionTypes(canvas.nodes[0], canvas.nodes[0]);
  assert.equal(vt.ok, false);
  assert.match(vt.reason, /连到自己/);
});

test('自连拒连：sanitizeCanvas 丢弃自连边并计数', () => {
  const out = S.sanitizeCanvas({
    nodes: [
      { id: 't1', nodeType: 'text', title: 't1', position: { x: 0, y: 0 }, content: '{}', prompt: '', status: 'idle' },
      { id: 't2', nodeType: 'text', title: 't2', position: { x: 400, y: 0 }, content: '{}', prompt: '', status: 'idle' },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 't1' },
      { id: 'e2', source: 't1', target: 't2' },
    ],
    groups: [], viewport: {},
  }, null);
  assert.equal(out.canvas.edges.length, 1);
  assert.equal(out.canvas.edges[0].target, 't2');
  assert.ok(out.droppedEdges >= 1, '自连边计入 droppedEdges');
});

test('100 节点整理：无重叠、幂等、交叉下降、组框无异物、高度有界', () => {
  const canvas = buildStressCanvas(20261205);
  const before = countCrossings(canvas);
  const t0 = Date.now();
  const count = S.autoLayoutCanvas(canvas);
  const elapsed = Date.now() - t0;
  assert.equal(count, 100);
  assert.ok(elapsed < 5000, '整理耗时 ' + elapsed + 'ms 在预算内');
  const rects = canvas.nodes.map(rectOf);
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      assert.equal(overlaps(rects[i], rects[j]), false, rects[i].id + ' 与 ' + rects[j].id + ' 不重叠');
    }
  }
  const after = countCrossings(canvas);
  assert.ok(after < before, '交叉下降 ' + before + ' -> ' + after);
  const minX = Math.min(...rects.map((r) => r.x));
  const maxX = Math.max(...rects.map((r) => r.x + r.w));
  const minY = Math.min(...rects.map((r) => r.y));
  const maxY = Math.max(...rects.map((r) => r.y + r.h));
  assert.ok(maxX - minX <= 1600, '总宽 ' + (maxX - minX) + ' 收方正');
  assert.ok(maxY - minY < 20000, '总高 ' + (maxY - minY) + ' 有界（发散护栏）');
  canvas.groups.forEach((g) => {
    assert.ok(g.frame && g.frame.width > 0, g.id + ' 组框已重算');
    const fr = { x: g.frame.x, y: g.frame.y, w: g.frame.width, h: g.frame.height };
    canvas.nodes.forEach((n) => {
      const inside = overlaps(rectOf(n), fr);
      if (g.memberIds.includes(n.id)) assert.ok(inside, n.id + ' 在 ' + g.id + ' 框内');
      else assert.equal(inside, false, n.id + ' 不在 ' + g.id + ' 框内');
    });
  });
  const snap1 = JSON.stringify(canvas.nodes.map((n) => [n.id, n.position.x, n.position.y]));
  S.autoLayoutCanvas(canvas);
  const snap2 = JSON.stringify(canvas.nodes.map((n) => [n.id, n.position.x, n.position.y]));
  assert.equal(snap2, snap1, '第二次整理结果一致（幂等）');
});

test('100 节点整理：另一种子同样无重叠且幂等', () => {
  const canvas = buildStressCanvas(777);
  S.autoLayoutCanvas(canvas);
  const rects = canvas.nodes.map(rectOf);
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      assert.equal(overlaps(rects[i], rects[j]), false, rects[i].id + ' 与 ' + rects[j].id + ' 不重叠');
    }
  }
  const snap1 = JSON.stringify(canvas.nodes.map((n) => [n.id, n.position.x, n.position.y]));
  S.autoLayoutCanvas(canvas);
  assert.equal(JSON.stringify(canvas.nodes.map((n) => [n.id, n.position.x, n.position.y])), snap1);
});

/* ---- 前端 MC：确定性与自连 ---- */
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

test('前端共享校验：canConnectNodes 拒绝文本自连', () => {
  const MC = loadMC();
  const canvas = {
    nodes: [{ id: 't1', nodeType: 'text', title: 't1', position: { x: 0, y: 0 }, size: { width: 300, height: 200 }, content: '{}' }],
    edges: [],
  };
  const v = MC.canConnectNodes(canvas, 't1', 't1');
  assert.equal(v.ok, false);
  assert.match(v.reason, /连到自己/);
});

test('前端布局确定性：items 乱序输入结果一致，整理幂等', () => {
  const MC = loadMC();
  const canvas = buildStressCanvas(31337);
  const items = canvas.nodes.map((n) => ({ id: n.id, kind: n.nodeType, w: 300, h: 224, x: n.position.x, y: n.position.y }));
  const memberGroup = {};
  canvas.groups.forEach((g) => g.memberIds.forEach((id) => { memberGroup[id] = g.id; }));
  const pos1 = MC.layeredLayout(items.map((u) => ({ ...u })), canvas.edges, { cluster: memberGroup });
  const shuffled = items.map((u) => ({ ...u })).reverse();
  const pos2 = MC.layeredLayout(shuffled, canvas.edges, { cluster: memberGroup });
  assert.deepEqual(pos2, pos1, '乱序输入同结果（图纯函数）');
  const items2 = items.map((u) => ({ ...u, x: pos1[u.id].x, y: pos1[u.id].y }));
  const pos3 = MC.layeredLayout(items2, canvas.edges, { cluster: memberGroup });
  assert.deepEqual(pos3, pos1, '整理后重跑一致（幂等）');
  const rects = items.map((u) => ({ id: u.id, x: pos1[u.id].x, y: pos1[u.id].y, w: u.w, h: u.h }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      assert.equal(overlaps(rects[i], rects[j]), false, rects[i].id + ' 与 ' + rects[j].id + ' 不重叠');
    }
  }
});

test('前端节点尺寸不动点：默认比例合成前后尺寸一致（整理幂等前提）', () => {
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
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(blocks.find((b) => b.includes('function layeredLayout')), sandbox);
  vm.runInContext(blocks.find((b) => b.includes('ProductionState')), sandbox);
  const DS = sandbox.ProductionState;
  const imgBare = DS.nodeSize({ nodeType: 'image', content: '{}' });
  const imgRatio = DS.nodeSize({ nodeType: 'image', content: '{"ratio":"9:16"}' });
  assert.deepEqual(imgRatio, imgBare, '图片默认比例合成后尺寸不变');
  const vidBare = DS.nodeSize({ nodeType: 'video', content: '{}' });
  const vidRatio = DS.nodeSize({ nodeType: 'video', content: '{"ratio":"16:9"}' });
  assert.deepEqual(vidRatio, vidBare, '视频默认比例合成后尺寸不变');
});

test('连线几何性能件已同步：走廊过滤/解析预筛/批量车道/交叉包围盒', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('function computeLaneOffsets('), '批量车道并查集');
  assert.ok(html.includes('function segRectInterior('), '解析预筛');
  assert.ok(html.includes('function elbowAnalyticHits('), '解析评分');
  assert.ok(html.includes('topN = Math.min(4, scored.length)'), '真采样复核前 4');
  assert.ok(html.includes('bbB'), '交叉计数包围盒预过滤');
  assert.ok(html.includes('group compaction'), '节点级布局+组框压缩');
  assert.ok(html.includes('divergence guard'), '发散护栏');
  assert.ok(html.includes('fixed point'), '排序不动点');
});
