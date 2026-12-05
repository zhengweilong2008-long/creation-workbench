// 正式版移植集成修正：矩阵补齐 / 上传图喂参考 / 参考图解析 / 分层整理 / 历史兜底
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../server.js');

function node(id, nodeType, over) {
  return Object.assign({
    id, nodeType, title: id, position: { x: 0, y: 0 },
    size: { width: 264, height: 148 }, prompt: '', content: '{}',
    status: 'idle', result: null, error: null,
  }, over || {});
}

function makeStore(canvasOver, jobsOver) {
  const canvas = Object.assign({
    nodes: [], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  }, canvasOver || {});
  return S.createMemoryStore({
    canvas, accounts: S.seedAccounts(), models: S.seedModels(),
    jobs: jobsOver || S.seedJobs(), assets: S.seedAssets(),
  });
}

test('matrix: text/image/upload-image can feed model and compress', () => {
  const text = node('t', 'text');
  assert.equal(S.validateConnectionTypes(text, node('m', 'model')).ok, true, 'text->model 合法');
  assert.equal(S.validateConnectionTypes(text, node('c', 'compress')).ok, true, 'text->compress 合法');
  assert.equal(S.validateConnectionTypes(node('i', 'image'), node('m2', 'model')).ok, true, 'image->model 合法');
  const uploadImage = node('u', 'upload', { content: JSON.stringify({ mediaType: 'image' }), result: '/api/outputs/u.png' });
  assert.equal(S.validateConnectionTypes(uploadImage, node('m3', 'model')).ok, true, 'upload-image->model 合法');
  assert.equal(S.branchLabel('text', 'model'), '输入模型');
  assert.equal(S.branchLabel('image', 'model'), '看图输入');
});

test('upstreamImage: upload-image feeds reference image', () => {
  const canvas = {
    nodes: [
      node('up', 'upload', { content: JSON.stringify({ mediaType: 'image', url: '/api/outputs/ref.png' }), result: '/api/outputs/ref.png' }),
      node('vid', 'video'),
    ],
    edges: [{ id: 'e1', source: 'up', target: 'vid' }],
    groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  assert.equal(S.upstreamImage(canvas, 'vid'), '/api/outputs/ref.png');
});

test('resolveProviderImageUrl: local outputs become data URL, PUBLIC_BASE_URL wins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-outputs-'));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  fs.writeFileSync(path.join(dir, 'ref.png'), png);
  const dataUrl = S.resolveProviderImageUrl('/api/outputs/ref.png', { outputsDir: dir, env: {} });
  assert.ok(dataUrl.startsWith('data:image/png;base64,'), '本地图转 data URL');
  const publicUrl = S.resolveProviderImageUrl('/api/outputs/ref.png', { outputsDir: dir, env: { PUBLIC_BASE_URL: 'https://example.com/app' } });
  assert.equal(publicUrl, 'https://example.com/app/api/outputs/ref.png');
  assert.equal(S.resolveProviderImageUrl('https://cdn.example.com/a.png', { outputsDir: dir, env: {} }), 'https://cdn.example.com/a.png');
  assert.equal(S.resolveProviderImageUrl('/api/outputs/missing.png', { outputsDir: dir, env: {} }), null);
});

test('zhipuVideo: data URL reference image is sent as image_url', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    if (init && init.body) bodies.push(JSON.parse(init.body));
    const payload = { id: 'task_1', task_status: 'SUCCESS', video_result: [{ url: 'https://cdn.example.com/v.mp4' }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
  };
  const url = await S.zhipuVideo({
    fetchImpl, apiKey: 'test-key', prompt: 'test', durationSeconds: 5,
    imageUrl: 'data:image/png;base64,iVBORw0KGgo=', pollMs: 1, maxPolls: 2,
  });
  assert.equal(url, 'https://cdn.example.com/v.mp4');
  assert.ok(bodies[0].image_url.startsWith('data:image/png;base64,'), 'image_url 带 data URL');
});

test('autoLayoutCanvas: branches banded, isolated below, groups compacted, no overlap', () => {
  const canvas = {
    nodes: [
      node('a1', 'text', { position: { x: 500, y: 500 } }),
      node('a2', 'image', { position: { x: 520, y: 510 } }),
      node('a3', 'video', { position: { x: 540, y: 520 } }),
      node('b1', 'text', { position: { x: 900, y: 900 } }),
      node('b2', 'video', { position: { x: 920, y: 910 } }),
      node('iso', 'text', { position: { x: 50, y: 50 } }),
      node('g1', 'image', { position: { x: 2000, y: 2000 } }),
      node('g2', 'video', { position: { x: 2100, y: 2200 } }),
      node('after', 'compose', { position: { x: 3000, y: 3000 }, size: { width: 300, height: 220 } }),
    ],
    edges: [
      { id: 'e1', source: 'a1', target: 'a2' },
      { id: 'e2', source: 'a2', target: 'a3' },
      { id: 'e3', source: 'b1', target: 'b2' },
      { id: 'e4', source: 'g1', target: 'g2' },
      { id: 'e5', source: 'g2', target: 'after' },
    ],
    groups: [{ id: 'grp1', name: '组', color: 'blue', memberIds: ['g1', 'g2'], pad: 18, frame: null }],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const count = S.autoLayoutCanvas(canvas);
  assert.equal(count, 9);
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  assert.ok(byId.get('a2').position.x > byId.get('a1').position.x, 'a2 在 a1 右侧层');
  assert.ok(byId.get('a3').position.x > byId.get('a2').position.x, 'a3 在 a2 右侧层');
  assert.ok(byId.get('after').position.x > byId.get('g2').position.x, '合成在组右侧');
  // stress batch: group members are re-laid out internally and gathered into
  // a compact block; the frame wraps exactly the members and no foreign node
  const grp = canvas.groups[0];
  assert.ok(grp.frame && grp.frame.width > 0, '组框已重算');
  ['g1', 'g2'].forEach((id) => {
    const n = byId.get(id);
    assert.ok(n.position.x >= grp.frame.x && n.position.y >= grp.frame.y, id + ' 在组框内');
    assert.ok(n.position.x + n.size.width <= grp.frame.x + grp.frame.width, id + ' 右缘在组框内');
    assert.ok(n.position.y + n.size.height + 24 <= grp.frame.y + grp.frame.height, id + ' 下缘在组框内');
  });
  canvas.nodes.filter((n) => !['g1', 'g2'].includes(n.id)).forEach((n) => {
    const inside = n.position.x < grp.frame.x + grp.frame.width && grp.frame.x < n.position.x + n.size.width
      && n.position.y < grp.frame.y + grp.frame.height && grp.frame.y < n.position.y + n.size.height + 24;
    assert.equal(inside, false, n.id + ' 不在组框内');
  });
  const linkedBottom = Math.max(...['a1', 'a2', 'a3', 'b1', 'b2', 'g1', 'g2', 'after'].map((id) => byId.get(id).position.y + byId.get(id).size.height));
  assert.ok(byId.get('iso').position.y >= linkedBottom, '孤立节点在下方');
  const rects = canvas.nodes.map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, w: n.size.width, h: n.size.height + 24 }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlap, false, a.id + ' 与 ' + b.id + ' 不重叠');
    }
  }
});

test('autoLayoutCanvas: long chain wraps at 4 layers per row with 120px row gap', () => {
  const nodes = [];
  const edges = [];
  for (let i = 0; i < 9; i++) {
    nodes.push(node('c' + i, 'text', { position: { x: i * 10, y: i * 10 } }));
    if (i > 0) edges.push({ id: 'ce' + i, source: 'c' + (i - 1), target: 'c' + i });
  }
  const canvas = { nodes, edges, groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
  S.autoLayoutCanvas(canvas);
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const minX = Math.min(...canvas.nodes.map((n) => n.position.x));
  const maxRight = Math.max(...canvas.nodes.map((n) => n.position.x + n.size.width));
  assert.ok(maxRight - minX <= 1500 + 1, '总宽不超过 maxWidth 1500');
  assert.equal(byId.get('c4').position.x, byId.get('c3').position.x, '蛇形续排：第 5 层在第 4 层正下方');
  assert.equal(byId.get('c8').position.x, byId.get('c0').position.x, '第 9 层折到第三行行首');
  const row1Bottom = Math.max(...['c0', 'c1', 'c2', 'c3'].map((id) => byId.get(id).position.y + byId.get(id).size.height));
  assert.ok(byId.get('c4').position.y - row1Bottom >= 119, '行间留空带约 120px');
  const rects = canvas.nodes.map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, w: n.size.width, h: n.size.height + 24 }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlap, false, a.id + ' 与 ' + b.id + ' 不重叠');
    }
  }
});

test('publicProject: nodeCount and textThumb', () => {
  const store = makeStore({
    nodes: [node('t1', 'text', { status: 'success', result: '一段文本摘要内容' }), node('i1', 'image')],
  });
  const pid = S.loadProjects(store).projects[0].id;
  const pub = S.publicProject(store, S.loadProjects(store).projects[0]);
  assert.equal(pub.id, pid);
  assert.equal(pub.nodeCount, 2);
  assert.equal(pub.textThumb, '一段文本摘要内容');
});

test('history fallback: film job survives node deletion, star/delete work, regenerate clears deleted', () => {
  const filmJob = {
    id: 'job_film', nodeId: 'film1', projectId: null, kind: 'compose', platform: 'local',
    status: 'success', progress: 100, attempts: 1, accountIdsTried: [], accountId: null,
    attemptLog: [], result: '/api/outputs/film_test.mp4', error: null, reason: null,
    degradedFrom: null, createdAt: '2026-12-04T12:00:00Z', updatedAt: '2026-12-04T12:01:00Z',
  };
  const canvas = {
    nodes: [node('film1', 'compose', { status: 'success', result: '/api/outputs/film_test.mp4', generatedAt: '2026-12-04T12:01:00Z' })],
  };
  const store = makeStore(canvas, { jobs: [filmJob], counters: {} });
  const pid = S.loadProjects(store).projects[0].id;
  filmJob.projectId = pid;
  store.save('jobs', { jobs: [filmJob], counters: {} });

  let history = S.collectHistory(store);
  assert.equal(history.length, 1);
  assert.equal(history[0].nodeExists, true);

  // 删除节点结果：历史消失，成片 job 不得把记录复活
  assert.equal(S.deleteHistoryItem(store, pid, 'film1'), true);
  assert.equal(S.collectHistory(store).length, 0, '删除后 job 兜底不复活');

  // 重新生成成功：删除标记清除，历史回来
  const canvas2 = S.loadCanvasOf(store, pid);
  const job2 = Object.assign({}, filmJob, { id: 'job_film2', updatedAt: '2026-12-04T13:00:00Z' });
  store.save('jobs', { jobs: [filmJob, job2], counters: {} });
  S.succeedJob(store, job2, { kind: 'compose', segments: [], totalDuration: 10 }, '/api/outputs/film_test2.mp4', null);
  history = S.collectHistory(store);
  assert.equal(history.length, 1, '重新生成后历史恢复');
  assert.equal(history[0].result, '/api/outputs/film_test2.mp4');
  void canvas2;

  // 删掉节点本身：兜底成片项出现且可星标/删除
  const canvas3 = S.loadCanvasOf(store, pid);
  canvas3.nodes = [];
  S.saveCanvasOf(store, pid, canvas3);
  history = S.collectHistory(store);
  assert.equal(history.length, 1, '节点删除后兜底成片出现');
  assert.equal(history[0].nodeExists, false);
  assert.equal(S.setHistoryStar(store, pid, 'film1', true), true);
  assert.equal(S.collectHistory(store)[0].star, true);
  assert.equal(S.deleteHistoryItem(store, pid, 'film1'), true);
  assert.equal(S.collectHistory(store).length, 0, '兜底项删除后不再出现');
});
