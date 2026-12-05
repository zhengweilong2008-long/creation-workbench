// 最终校准（2026-12-05 第二十五批，LibTV 实测全部完成）：音频单入边、文本->合成拒连、
// 前端矩阵/灰度同源、整理参数（列净距100/行净距180/分支居中/组网格/孤立4列网格/幂等）
process.env.ACCESS_TOKEN = process.env.ACCESS_TOKEN || 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../server.js');

function node(id, nodeType, over) {
  return Object.assign({
    id, nodeType, title: id, position: { x: 0, y: 0 },
    size: { width: 300, height: 200 }, prompt: '', content: '{}',
    status: 'idle', result: null, error: null,
  }, over || {});
}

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
  return { MC: sandbox.CanvasCore, html };
}

test('final: audio node accepts a single inbound edge (server validateConnection)', () => {
  const canvas = {
    nodes: [node('t1', 'text'), node('t2', 'text'), node('a1', 'audio')],
    edges: [{ id: 'e1', source: 't1', target: 'a1' }],
  };
  const v = S.validateConnection(canvas, 't2', 'a1');
  assert.equal(v.ok, false, '第二条入边拒连');
  assert.equal(v.reason, '音频只能接一条上游，先断开现有连线');
  const canvas2 = { nodes: canvas.nodes, edges: [] };
  assert.equal(S.validateConnection(canvas2, 't2', 'a1').ok, true, '无入边时可连');
  const canvas3 = {
    nodes: [node('v1', 'video'), node('v2', 'video'), node('a1', 'audio')],
    edges: [{ id: 'e1', source: 'v1', target: 'a1' }],
  };
  assert.equal(S.validateConnection(canvas3, 'v2', 'a1').ok, false, '视频第二条入边同样拒连');
});

test('final: sanitizeCanvas drops the second audio inbound edge as illegal', () => {
  const out = S.sanitizeCanvas({
    nodes: [
      { id: 't1', nodeType: 'text', title: 't1', position: { x: 0, y: 0 }, content: '{}', prompt: '', status: 'idle' },
      { id: 't2', nodeType: 'text', title: 't2', position: { x: 400, y: 0 }, content: '{}', prompt: '', status: 'idle' },
      { id: 'a1', nodeType: 'audio', title: 'a1', position: { x: 800, y: 0 }, content: '{}', prompt: '', status: 'idle' },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 'a1' },
      { id: 'e2', source: 't2', target: 'a1' },
    ],
    groups: [], viewport: {},
  }, null);
  assert.equal(out.canvas.edges.length, 1, '只保留第一条音频入边');
  assert.equal(out.canvas.edges[0].source, 't1');
  assert.ok(out.illegalEdges >= 1, '第二条入边计入 illegalEdges');
});

test('final: text->compose direct connection rejected; video->storyboard rejected', () => {
  assert.equal(S.validateConnectionTypes(node('a', 'text'), node('b', 'compose')).ok, false, '文本->合成 ✗');
  assert.equal(S.validateConnectionTypes(node('a', 'video'), node('b', 'storyboard')).ok, false, '视频->分镜 ✗');
  assert.equal(S.validateConnectionTypes(node('a', 'image'), node('b', 'audio')).ok, false, '图片->音频 pending 拒连');
});

test('final: frontend core matrix + audio single-inbound match the server', () => {
  const { MC } = loadMC();
  assert.ok(!MC.DOWNSTREAM_MATRIX.video.includes('storyboard'), '前端视频->分镜已撤销');
  assert.ok(!MC.DOWNSTREAM_MATRIX['upload-video'].includes('storyboard'), '前端视频素材->分镜已撤销');
  assert.ok(!MC.DOWNSTREAM_MATRIX.text.includes('merge'), '前端文本->合成拒连');
  const canvas = {
    nodes: [node('t1', 'text'), node('t2', 'text'), node('a1', 'audio')],
    edges: [{ id: 'e1', source: 't1', target: 'a1' }],
  };
  const v = MC.canConnectNodes(canvas, 't2', 'a1');
  assert.equal(v.ok, false, '前端第二条音频入边拒连');
  assert.equal(v.reason, '音频只能接一条上游，先断开现有连线');
  const v2 = MC.canConnectNodes({ nodes: canvas.nodes, edges: [] }, 't2', 'a1');
  assert.equal(v2.ok, true, '前端无入边时可连');
});

test('final: hover-style wire discrimination in frontend (no global dimming)', () => {
  const { html } = loadMC();
  assert.ok(html.includes('.node.wire-hover-ok .node-card'), '可连悬停高亮样式存在');
  assert.ok(html.includes('.node.wire-hover-no{opacity:.7}'), '不可连悬停变暗至 70%');
  assert.ok(!html.includes('.node.wire-dim{opacity:.35'), '全体 .35 灰度已移除');
  assert.ok(html.includes('function updateWireHover'), '悬停更新函数存在');
  assert.ok(html.includes("body.wire-drag #fabAdd"), '真拖线中快捷按钮隐藏保留（点选连线模式不藏）');
  assert.ok(html.includes("classList.toggle('wire-drag'"), 'wire-drag 只在 port 拖动时挂');
});

test('final: tidy params calibrated (col gap 100, row gap 180)', () => {
  const { MC } = loadMC();
  assert.equal(MC.LAYOUT_PARAMS.hGap, 100, '列边缘净距 100');
  assert.equal(MC.LAYOUT_PARAMS.vGap, 180, '行净距 180');
  assert.equal(MC.LAYOUT_PARAMS.rowGap, 180, '折行行带净距 180');
});

function item(id, x, y) { return { id, kind: 'text', w: 240, h: 160, x: x || 0, y: y || 0 }; }

test('final: tidy aligns same-layer left edges and centers branch children on parent y', () => {
  const { MC } = loadMC();
  const items = [item('p'), item('c1'), item('c2'), item('c3')];
  const edges = [
    { source: 'p', target: 'c1' }, { source: 'p', target: 'c2' }, { source: 'p', target: 'c3' },
  ];
  const pos = MC.layeredLayout(items, edges, {});
  assert.equal(pos.c1.x, pos.c2.x, '同层左边缘对齐');
  assert.equal(pos.c2.x, pos.c3.x, '同层左边缘对齐');
  assert.equal(pos.c1.x - (pos.p.x + 240), 100, '列边缘净距 100');
  const parentCY = pos.p.y + 80;
  const childMeanCY = (pos.c1.y + pos.c2.y + pos.c3.y) / 3 + 80;
  assert.ok(Math.abs(childMeanCY - parentCY) <= 2, '分支子节点围绕父节点 y 居中: ' + childMeanCY + ' vs ' + parentCY);
  const gaps = [pos.c2.y - (pos.c1.y + 160), pos.c3.y - (pos.c2.y + 160)];
  gaps.forEach((g) => assert.ok(g >= 178 && g <= 182, '行净距约 180: ' + g));
});

test('final: isolated nodes form a 4-column grid below-left, separated from main graph', () => {
  const { MC } = loadMC();
  const items = [item('a'), item('b')];
  for (let i = 0; i < 9; i++) items.push(item('iso' + i));
  const edges = [{ source: 'a', target: 'b' }];
  const pos = MC.layeredLayout(items, edges, {});
  const xs = new Set();
  let isoMaxY = -Infinity; let isoMinY = Infinity;
  for (let i = 0; i < 9; i++) {
    xs.add(pos['iso' + i].x);
    isoMinY = Math.min(isoMinY, pos['iso' + i].y);
    isoMaxY = Math.max(isoMaxY, pos['iso' + i].y);
  }
  assert.equal(xs.size, 4, '孤立网格 4 列');
  const mainBottom = Math.max(pos.a.y + 160, pos.b.y + 160);
  assert.ok(isoMinY > mainBottom, '孤立块在主图下方分离');
  assert.equal(Math.min(...[...xs]), 60, '孤立块左对齐 originX');
  // 幂等：以整理后位置为输入再整理，结果一致
  const items2 = items.map((u) => ({ ...u, x: pos[u.id].x, y: pos[u.id].y }));
  const pos2 = MC.layeredLayout(items2, edges, {});
  items.forEach((u) => assert.deepEqual(pos2[u.id], pos[u.id], u.id + ' 幂等'));
});

test('final: group interior is a compact grid (2x2 for four members)', () => {
  const { MC } = loadMC();
  const items = [item('m1'), item('m2'), item('m3'), item('m4')];
  const edges = [{ source: 'm1', target: 'm2' }, { source: 'm2', target: 'm3' }];
  const pos = MC.groupGridLayout(items, edges, null);
  const xs = new Set(items.map((u) => pos[u.id].x));
  const ys = new Set(items.map((u) => pos[u.id].y));
  assert.equal(xs.size, 2, '2 列');
  assert.equal(ys.size, 2, '2 行');
  assert.equal(pos.m1.x, 0); assert.equal(pos.m1.y, 0);
  const pos2 = MC.groupGridLayout(items, edges, null);
  assert.deepEqual(pos2, pos, '组网格幂等');
});

test('final: server tidy matches (autoLayoutCanvas idempotent, isolated grid)', () => {
  const nodes = [
    node('a', 'text'), node('b', 'image'),
  ];
  for (let i = 0; i < 8; i++) nodes.push(node('iso' + i, 'text'));
  const canvas = { nodes, edges: [{ id: 'e1', source: 'a', target: 'b' }], groups: [] };
  S.autoLayoutCanvas(canvas);
  const snap1 = canvas.nodes.map((n) => [n.id, n.position.x, n.position.y]);
  S.autoLayoutCanvas(canvas);
  const snap2 = canvas.nodes.map((n) => [n.id, n.position.x, n.position.y]);
  assert.deepEqual(snap2, snap1, '服务端整理幂等');
  const xs = new Set(canvas.nodes.filter((n) => n.id.startsWith('iso')).map((n) => n.position.x));
  assert.equal(xs.size, 4, '服务端孤立 4 列网格');
});

test('batch26: audio->audio allowed (voice reference), matrix in sync across server and frontend', () => {
  assert.equal(S.validateConnectionTypes(node('a', 'audio'), node('b', 'audio')).ok, true, '音频->音频 ✓（LibTV 最终实测能连）');
  assert.ok(S.CONNECTION_MATRIX.audio.includes('audio'), '服务端矩阵含音频->音频');
  assert.ok(S.UPLOAD_DOWNSTREAM.audio.includes('audio'), '音频素材->音频同理');
  const { MC } = loadMC();
  assert.ok(MC.DOWNSTREAM_MATRIX.audio.includes('audio'), '前端矩阵含音频->音频');
  assert.ok(MC.DOWNSTREAM_MATRIX['upload-audio'].includes('audio'), '前端音频素材->音频同理');
  const canvas = { nodes: [node('a1', 'audio'), node('a2', 'audio')], edges: [] };
  assert.equal(MC.canConnectNodes(canvas, 'a1', 'a2').ok, true, '前端音频->音频可连');
  assert.equal(S.validateConnection(canvas, 'a1', 'a2').ok, true, '服务端音频->音频可连');
});

test('batch26: cycles rejected at connect time (two-node and long cycles)', () => {
  const canvas = {
    nodes: [node('t1', 'text'), node('t2', 'text'), node('t3', 'text')],
    edges: [
      { id: 'e1', source: 't1', target: 't2' },
      { id: 'e2', source: 't2', target: 't3' },
    ],
  };
  const v = S.validateConnection(canvas, 't3', 't1');
  assert.equal(v.ok, false, '长环回边拒连');
  assert.equal(v.reason, '不能连：会形成循环依赖');
  const v2 = S.validateConnection(canvas, 't2', 't1');
  assert.equal(v2.ok, false, '两节点环拒连');
  assert.equal(v2.reason, '不能连：会形成循环依赖');
  const { MC } = loadMC();
  const fv = MC.canConnectNodes(canvas, 't3', 't1');
  assert.equal(fv.ok, false, '前端长环回边拒连');
  assert.equal(fv.reason, '不能连：会形成循环依赖');
  const okCanvas = { nodes: canvas.nodes, edges: [{ id: 'e1', source: 't1', target: 't2' }] };
  assert.equal(S.validateConnection(okCanvas, 't2', 't3').ok, true, '不成环的正常连线不受影响');
});

test('batch26: sanitizeCanvas drops the cycle-closing edge as illegal', () => {
  const out = S.sanitizeCanvas({
    nodes: [
      { id: 't1', nodeType: 'text', title: 't1', position: { x: 0, y: 0 }, content: '{}', prompt: '', status: 'idle' },
      { id: 't2', nodeType: 'text', title: 't2', position: { x: 400, y: 0 }, content: '{}', prompt: '', status: 'idle' },
      { id: 't3', nodeType: 'text', title: 't3', position: { x: 800, y: 0 }, content: '{}', prompt: '', status: 'idle' },
    ],
    edges: [
      { id: 'e1', source: 't1', target: 't2' },
      { id: 'e2', source: 't2', target: 't3' },
      { id: 'e3', source: 't3', target: 't1' },
    ],
    groups: [], viewport: {},
  }, null);
  assert.equal(out.canvas.edges.length, 2, '成环边被丢弃，前两条保留');
  assert.ok(out.illegalEdges >= 1, '成环边计入 illegalEdges');
});
