// 图片->音频裁定回归（2026-12-05 用户裁定：跟 LibTV 一样改成能连）
// 全矩阵逐项断言：只有 image->audio 一项从拒变通，其余与改前逐项一致；
// 灰度/菜单/服务端三处矩阵一致；音频单入边规则保留；服务端保存保留该边。
process.env.ACCESS_TOKEN = process.env.ACCESS_TOKEN || 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../server.js');

function node(id, nodeType, over) {
  return Object.assign({
    id, nodeType, title: id, position: { x: 0, y: 0 },
    size: { width: 300, height: 200 }, prompt: '', content: '{}',
    status: 'idle', result: null, error: null,
  }, over || {});
}

// 改前服务端矩阵（git HEAD 146a8fd..66a1a45 口径，逐项抄录）
const OLD_SERVER_MATRIX = {
  text: ['image', 'video', 'audio', 'storyboard', 'text', 'model', 'compress'],
  storyboard: ['image', 'video', 'text'],
  image: ['video', 'image', 'compose', 'text', 'model', 'storyboard'],
  video: ['video', 'text', 'audio', 'compose'],
  audio: ['video', 'compose', 'storyboard', 'audio'],
  compose: ['compose'],
  account: ['image', 'video', 'audio', 'text'],
  model: ['text'],
  compress: ['text'],
  upload: [],
};
const OLD_UPLOAD_DOWNSTREAM = {
  image: ['video', 'image', 'text', 'compose', 'model', 'storyboard'],
  video: ['compose', 'video', 'text'],
  audio: ['compose', 'video', 'storyboard', 'audio'],
};

function diffMatrix(oldM, newM) {
  const diffs = [];
  const keys = new Set([...Object.keys(oldM), ...Object.keys(newM)]);
  for (const k of keys) {
    const o = new Set(oldM[k] || []), n = new Set(newM[k] || []);
    for (const v of n) if (!o.has(v)) diffs.push(k + '->' + v + ' 新增');
    for (const v of o) if (!n.has(v)) diffs.push(k + '->' + v + ' 删除');
  }
  return diffs;
}

test('ruling: server matrix differs from pre-ruling by exactly image->audio', () => {
  assert.deepEqual(diffMatrix(OLD_SERVER_MATRIX, S.CONNECTION_MATRIX), ['image->audio 新增']);
  assert.deepEqual(diffMatrix(OLD_UPLOAD_DOWNSTREAM, S.UPLOAD_DOWNSTREAM), ['image->audio 新增']);
});

test('ruling: every type pair asserted; only image->audio flipped vs pre-ruling', () => {
  const types = ['text', 'storyboard', 'image', 'video', 'audio', 'compose', 'account', 'model', 'compress'];
  const flips = [];
  for (const s of types) {
    for (const t of types) {
      const expectedOld = (OLD_SERVER_MATRIX[s] || []).includes(t);
      const got = S.validateConnectionTypes(node('a', s), node('b', t)).ok;
      if (got !== expectedOld) flips.push(s + '->' + t + ' ' + expectedOld + '→' + got);
      const expectedNew = expectedOld || (s === 'image' && t === 'audio');
      assert.equal(got, expectedNew, s + '->' + t);
    }
  }
  assert.deepEqual(flips, ['image->audio false→true']);
  assert.equal(S.branchLabel('image', 'audio'), '图片参考配乐');
});

test('ruling: audio single inbound kept — image occupies the slot, second upstream rejected', () => {
  const canvas = {
    nodes: [node('i1', 'image'), node('t1', 'text'), node('a1', 'audio')],
    edges: [{ id: 'e1', source: 'i1', target: 'a1' }],
  };
  const v = S.validateConnection(canvas, 't1', 'a1');
  assert.equal(v.ok, false, '第二条上游仍拒');
  assert.match(v.reason, /音频只能接一条上游/);
  const out = S.sanitizeCanvas({
    nodes: canvas.nodes,
    edges: [
      { id: 'e1', source: 'i1', target: 'a1' },
      { id: 'e2', source: 't1', target: 'a1' },
    ],
    groups: [], viewport: {},
  }, null);
  assert.equal(out.canvas.edges.length, 1, '保存只保留第一条音频入边');
  assert.equal(out.canvas.edges[0].source, 'i1');
  assert.ok(out.illegalEdges >= 1);
});

test('ruling: server save retains the image->audio edge', () => {
  const out = S.sanitizeCanvas({
    nodes: [node('i1', 'image'), node('a1', 'audio')],
    edges: [{ id: 'e1', source: 'i1', target: 'a1' }],
    groups: [], viewport: {},
  }, null);
  assert.equal(out.illegalEdges, 0);
  assert.equal(out.canvas.edges.length, 1);
  assert.equal(out.canvas.edges[0].source, 'i1');
  assert.equal(out.canvas.edges[0].target, 'a1');
});

function extractMatrix(html) {
  const m = html.match(/var DOWNSTREAM_MATRIX = \{([\s\S]*?)\n\};/);
  assert.ok(m, 'DOWNSTREAM_MATRIX found');
  return eval('({' + m[1] + '})');
}

test('ruling: demo / frontend / server matrices agree (merge=compose)', () => {
  const front = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const demo = fs.readFileSync(path.join(__dirname, '..', '..', 'canvas-a-review', 'canvas-v2-demo.html'), 'utf8');
  const fm = extractMatrix(front);
  const dm = extractMatrix(demo);
  // 前端（merge 口径）改前矩阵逐项抄录
  const OLD_FRONT = {
    text: ['image', 'video', 'audio', 'storyboard', 'text', 'model', 'compress'],
    storyboard: ['image', 'video', 'text'],
    image: ['video', 'image', 'merge', 'text', 'model', 'storyboard'],
    video: ['video', 'merge', 'text', 'audio'],
    audio: ['video', 'merge', 'storyboard', 'audio'],
    merge: ['merge'],
    account: ['image', 'video', 'audio', 'text'],
    model: ['text'],
    compress: ['text'],
    'upload-image': ['video', 'image', 'text', 'merge', 'model', 'storyboard'],
    'upload-video': ['merge', 'video', 'text'],
    'upload-audio': ['merge', 'video', 'storyboard', 'audio'],
  };
  assert.deepEqual(diffMatrix(OLD_FRONT, fm).sort(), ['image->audio 新增', 'upload-image->audio 新增'].sort(), '前端只有图片类->音频新增');
  const OLD_DEMO = {
    text: ['image', 'video', 'audio', 'storyboard', 'text'],
    storyboard: ['image', 'video', 'text'],
    image: ['video', 'image', 'merge', 'text', 'storyboard'],
    video: ['video', 'merge', 'text', 'audio'],
    audio: ['video', 'merge', 'storyboard', 'audio'],
    merge: ['merge'],
    account: ['image', 'video', 'audio', 'text'],
    model: ['text'],
    compress: ['text'],
    'upload-image': ['video', 'image', 'storyboard'],
    'upload-video': ['merge', 'video'],
    'upload-audio': ['merge', 'video', 'storyboard', 'audio'],
  };
  assert.deepEqual(diffMatrix(OLD_DEMO, dm).sort(), ['image->audio 新增', 'upload-image->audio 新增'].sort(), '演示只有图片类->音频新增');
  // 三处一致：前端 image 行（merge→compose 换算）与服务端 image 行同集
  const norm = (arr) => arr.map((x) => (x === 'merge' ? 'compose' : x)).sort();
  assert.deepEqual(norm(fm.image), norm(S.CONNECTION_MATRIX.image));
  assert.deepEqual(norm(fm['upload-image']), norm(S.UPLOAD_DOWNSTREAM.image));
  assert.ok(dm.image.includes('audio') && fm.image.includes('audio') && S.CONNECTION_MATRIX.image.includes('audio'), '三处 image 均含 audio');
});

test('ruling: branch menus and feed labels carry image->audio in demo and frontend', () => {
  const front = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const demo = fs.readFileSync(path.join(__dirname, '..', '..', 'canvas-a-review', 'canvas-v2-demo.html'), 'utf8');
  for (const [name, html] of [['frontend', front], ['demo', demo]]) {
    assert.ok(html.includes("type: 'audio', use: '图片参考配乐'"), name + ' 图片下游菜单含音频');
    assert.ok(html.includes("type: 'image', use: '图片参考'"), name + ' 音频上游菜单含图片');
  }
  assert.ok(front.includes("'image>audio': '图片参考配乐'"), 'frontend 分支标签');
  assert.ok(front.includes("'image>audio': '图片参考（配乐/音效氛围参考）'"), 'frontend 喂数据标签');
  assert.ok(demo.includes("'image>audio': { feed: 'imageRef'"), 'demo 喂数据 imageRef');
  assert.ok(!demo.includes('pending 待用户裁定') && !front.includes('pending 待用户裁定'), 'pending 注释已删');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(!serverSrc.includes('pending 待用户裁定'), 'server pending 注释已删');
});
