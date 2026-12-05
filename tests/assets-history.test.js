// 资产库 / 生成历史 / 组框 pad 派生 / 提示词优化单测
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const S = require('../server.js');

function node(id, nodeType, over) {
  return Object.assign({
    id, nodeType, title: id, position: { x: 0, y: 0 },
    size: { width: 300, height: 200 }, prompt: '', content: '{}',
    status: 'idle', result: null, error: null,
  }, over || {});
}

function makeStore(canvasOver) {
  const canvas = Object.assign({
    nodes: [], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  }, canvasOver || {});
  const models = S.seedModels();
  models.agentSettings.planners = S.plannersFromPriority(['deepseek']);
  return S.createMemoryStore({
    canvas, accounts: S.seedAccounts(), models, jobs: S.seedJobs(), assets: S.seedAssets(),
  });
}

test('assets: sanitize registers custom tags and filters by type/tag/folder/star/project/q', () => {
  const data = S.seedAssets();
  data.folders.push({ id: 'folder_1', name: '角色', createdAt: 'x', updatedAt: 'x' });
  const a = S.sanitizeAssetInput({
    name: '女主参考图', url: '/api/outputs/a.png', folderId: 'folder_1',
    tags: ['人物', '女主'], star: true, sourceProjectId: 'p_1', sourceNodeId: 'n_1',
  }, null, data);
  a.id = 'asset_1';
  const b = S.sanitizeAssetInput({ name: '酒吧场景', url: '/api/outputs/b.mp4', tags: ['场景'] }, null, data);
  b.id = 'asset_2';
  data.assets.push(a, b);
  assert.equal(a.type, 'image');
  assert.equal(b.type, 'video');
  assert.ok(S.allAssetTags(data).includes('女主'), '自定义标签已登记');
  assert.equal(S.filterAssets(data.assets, { type: 'image' }).length, 1);
  assert.equal(S.filterAssets(data.assets, { tag: '人物' })[0].id, 'asset_1');
  assert.equal(S.filterAssets(data.assets, { folderId: 'folder_1' }).length, 1);
  assert.equal(S.filterAssets(data.assets, { folderId: 'none' }).length, 1);
  assert.equal(S.filterAssets(data.assets, { star: '1' }).length, 1);
  assert.equal(S.filterAssets(data.assets, { projectId: 'p_1' }).length, 1);
  assert.equal(S.filterAssets(data.assets, { q: '酒吧' }).length, 1);
  assert.equal(S.publicFolder(data.folders[0], data.assets).assetCount, 1);
});

test('history: aggregates project node results, filters, star persists, delete clears result', () => {
  const canvas = {
    nodes: [
      node('img1', 'image', { status: 'success', result: '/api/outputs/i.png', generatedAt: '2026-12-04T10:00:00Z' }),
      node('vid1', 'video', { status: 'success', result: '/api/outputs/v.mp4', generatedAt: '2026-12-04T11:00:00Z' }),
      node('film1', 'compose', { status: 'success', result: '/api/outputs/film_x.mp4', generatedAt: '2026-12-04T12:00:00Z' }),
      node('txt1', 'text', { status: 'success', result: '一段文本', generatedAt: '2026-12-04T09:00:00Z' }),
      node('up1', 'upload', { status: 'success', result: '/api/outputs/u.png', content: JSON.stringify({ mediaType: 'image' }) }),
    ],
    edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas);
  const pid = S.loadProjects(store).projects[0].id;
  let history = S.collectHistory(store);
  assert.equal(history.length, 4, '上传节点不进生成历史');
  assert.equal(history[0].nodeId, 'film1', '按生成时间倒序');
  assert.equal(history[0].type, 'video');
  assert.equal(history[0].mediaKind, 'merge');
  assert.equal(S.filterHistoryItems(history, { type: 'image' }).length, 1);
  assert.equal(S.filterHistoryItems(history, { types: ['video', 'audio'] }).length, 2);
  assert.equal(S.filterHistoryItems(history, { projectId: pid }).length, 4);
  assert.equal(S.setHistoryStar(store, pid, 'img1', true), true);
  history = S.collectHistory(store);
  assert.equal(S.filterHistoryItems(history, { star: '1' })[0].nodeId, 'img1');
  assert.equal(S.loadAssetsData(store).historyStars[S.historyKey(pid, 'img1')], true, '星标落在 assets 数据里');
  assert.equal(S.deleteHistoryItem(store, pid, 'img1'), true);
  assert.equal(S.loadCanvasOf(store, pid).nodes.find((n) => n.id === 'img1').result, null);
  assert.equal(S.collectHistory(store).some((it) => it.nodeId === 'img1'), false);
});

test('groups: pad is stored and frame is derived from member bbox on save', () => {
  const input = {
    nodes: [
      { id: 'tmp_a', nodeType: 'video', title: '段1', position: { x: 100, y: 100 }, size: { width: 264, height: 148 } },
      { id: 'tmp_b', nodeType: 'video', title: '段2', position: { x: 500, y: 220 }, size: { width: 264, height: 148 } },
    ],
    edges: [],
    groups: [{ id: 'tmp_g', name: '第一组', colorId: 'cyan', pad: 30, memberIds: ['tmp_a', 'tmp_b'] }],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
  };
  const { canvas, idMap } = S.sanitizeCanvas(input, null);
  const g = canvas.groups[0];
  assert.equal(g.color, 'cyan');
  assert.equal(g.pad, 30);
  assert.equal(g.frame.x, 70);
  assert.equal(g.frame.y, 50);
  assert.equal(g.frame.width, 664 + 60);
  // 成员移动后重存，frame 跟随包围盒扩张
  const moved = JSON.parse(JSON.stringify(canvas));
  moved.nodes.find((n) => n.id === idMap.tmp_b).position.x = 900;
  const again = S.sanitizeCanvas(moved, canvas).canvas;
  assert.ok(again.groups[0].frame.width > g.frame.width);
  assert.equal(again.groups[0].pad, 30);
  // 旧固定 frame 输入可反推 pad
  const legacy = S.sanitizeCanvas({
    nodes: [{ id: 'tmp_a', nodeType: 'video', title: '段1', position: { x: 100, y: 100 } }],
    edges: [], groups: [{ id: 'tmp_g', name: '旧组', color: 'gray', memberIds: ['tmp_a'], frame: { x: 80, y: 60, width: 400, height: 300 } }],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
  }, null).canvas;
  assert.equal(legacy.groups[0].pad, 20);
});

test('prompt optimize: uses enabled api brain and returns rewritten text only', async () => {
  const store = makeStore();
  const fetchImpl = async (url, options) => {
    assert.ok(url.includes('/chat/completions'));
    const body = JSON.parse(options.body);
    assert.match(body.messages[0].content, /只输出改写后的提示词/);
    return {
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ choices: [{ message: { content: '雨夜酒吧，冷白光，女主坐在吧台边' } }] }),
    };
  };
  const out = await S.optimizePromptText(store, '酒吧女主', { fetchImpl, env: { DEEPSEEK_API_KEY: 'test-key' }, nodeType: 'video' });
  assert.equal(out.ok, true);
  assert.equal(out.text, '雨夜酒吧，冷白光，女主坐在吧台边');
  assert.equal(out.plannerUsed, 'DeepSeek');
});

async function waitHealth(base, child) {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    if (child.exitCode !== null) throw new Error('server exited ' + child.exitCode);
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return;
    } catch (e) { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server health timeout');
}

test('assets/history HTTP: CRUD, upload, filters, star and token gate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-assets-'));
  const port = 34000 + (process.pid % 1000);
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, { PORT: String(port), DATA_DIR: dir, ACCESS_TOKEN: 'test-token' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const headers = { 'Content-Type': 'application/json', 'x-access-token': 'test-token' };
  async function req(method, url, body, hdrs) {
    const r = await fetch(base + url, { method, headers: hdrs || headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  }
  try {
    await waitHealth(base, child);
    const noToken = await req('POST', '/api/assets/folders', { name: '无令牌' }, { 'Content-Type': 'application/json' });
    assert.equal(noToken.status, 401);
    const folder = await req('POST', '/api/assets/folders', { name: '角色' });
    assert.equal(folder.status, 200);
    const fid = folder.data.folder.id;
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const up = await req('POST', '/api/assets/upload', { filename: '女主.png', dataUrl: png, folderId: fid, tags: ['人物', '女主'], star: true });
    assert.equal(up.status, 200, stderr);
    assert.match(up.data.asset.url, /^\/api\/outputs\/upload_.*\.png$/);
    const aid = up.data.asset.id;
    const list = await req('GET', '/api/assets?type=image&tag=人物&folderId=' + fid + '&star=1&q=女主');
    assert.equal(list.data.assets.length, 1);
    // 批量移入文件夹：一次请求原子移动多项；目标文件夹不存在时整批不落盘
    const up2 = await req('POST', '/api/assets/upload', { filename: '酒吧.png', dataUrl: png, tags: ['场景'] });
    const aid2 = up2.data.asset.id;
    const badMove = await req('POST', '/api/assets/move', { ids: [aid, aid2], folderId: 'folder_missing' });
    assert.equal(badMove.status, 400);
    const afterBadMove = await req('GET', '/api/assets?folderId=' + fid);
    assert.equal(afterBadMove.data.assets.length, 1, '坏目标不产生部分移动');
    const moved = await req('POST', '/api/assets/move', { ids: [aid, aid2], folderId: fid });
    assert.equal(moved.status, 200);
    assert.equal(moved.data.moved, 2);
    const inFolder = await req('GET', '/api/assets?folderId=' + fid);
    assert.equal(inFolder.data.assets.length, 2, '两项都在目标文件夹');
    const atRoot = await req('GET', '/api/assets?folderId=none');
    assert.equal(atRoot.data.assets.length, 0, '移入后根目录不再有这两项');
    const movedBack = await req('POST', '/api/assets/move', { ids: [aid2], folderId: null });
    assert.equal(movedBack.data.moved, 1);
    const rootAgain = await req('GET', '/api/assets?folderId=none');
    assert.equal(rootAgain.data.assets[0].id, aid2, '可移回根目录');
    const delAsset2 = await req('DELETE', '/api/assets/' + aid2);
    assert.equal(delAsset2.status, 200);
    const renamed = await req('PUT', '/api/assets/' + aid, { name: '女主定版图', tags: ['人物', '定版'] });
    assert.equal(renamed.data.asset.name, '女主定版图');
    const tags = await req('GET', '/api/assets/tags');
    assert.ok(tags.data.tags.includes('定版'));
    // 删自定义标签：从资产上摘掉并持久；系统标签不可删
    const delTag = await req('DELETE', '/api/assets/tags', { tag: '定版' });
    assert.equal(delTag.status, 200);
    assert.equal(delTag.data.affected, 1);
    assert.ok(!delTag.data.tags.includes('定版'));
    const listAfterTag = await req('GET', '/api/assets');
    const assetAfterTag = listAfterTag.data.assets.find((a) => a.id === aid);
    assert.ok(assetAfterTag && !(assetAfterTag.tags || []).includes('定版'), '删标签后资产上消失');
    const delPreset = await req('DELETE', '/api/assets/tags', { tag: '人物' });
    assert.equal(delPreset.status, 400, '系统标签不可删');
    // 写一个已生成节点进画布，历史应聚合到
    const projects = await req('GET', '/api/projects');
    const pid = projects.data.projects[0].id;
    const saved = await req('POST', '/api/canvas/state', {
      projectId: pid,
      nodes: [{ id: 'tmp_img', nodeType: 'image', title: '参考图', position: { x: 0, y: 0 }, status: 'success', result: up.data.asset.url, generatedAt: '2026-12-04T10:00:00Z' }],
      edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
    });
    assert.equal(saved.status, 200);
    const nodeId = saved.data.state.nodes[0].id;
    const hist = await req('GET', '/api/history?type=image&projectId=' + pid);
    assert.equal(hist.data.history.length, 1);
    const starred = await req('PUT', '/api/history/' + pid + '/' + nodeId, { star: true });
    assert.equal(starred.data.star, true);
    const starHist = await req('GET', '/api/history?star=1');
    assert.equal(starHist.data.history[0].nodeId, nodeId);
    const delFolder = await req('DELETE', '/api/assets/folders/' + fid);
    assert.equal(delFolder.status, 200);
    const afterFolder = await req('GET', '/api/assets?folderId=none');
    assert.equal(afterFolder.data.assets.length, 1, '删文件夹后资产回根目录');
    const delAsset = await req('DELETE', '/api/assets/' + aid);
    assert.equal(delAsset.status, 200);
    const empty = await req('GET', '/api/assets');
    assert.equal(empty.data.assets.length, 0);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
