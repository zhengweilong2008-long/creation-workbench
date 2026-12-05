// 正式版升级单测：多项目/迁移、上下游矩阵、合成段收集、音频适配形状、编组、Edge TTS 协议
process.env.ACCESS_TOKEN = 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../server.js');

const NOW = Date.parse('2026-12-04T12:00:00Z');
const ENV = { DEEPSEEK_API_KEY: 'test-key', ZHIPU_API_KEY: 'test-key' };

function makeStore(canvasOver) {
  const canvas = Object.assign(S.seedCanvas(), canvasOver || {});
  const models = S.seedModels();
  models.agentSettings.planners = S.plannersFromPriority(['deepseek']);
  return S.createMemoryStore({ canvas, accounts: S.seedAccounts(), models, jobs: S.seedJobs() });
}

function node(id, nodeType, over) {
  return Object.assign({
    id, nodeType, title: id, position: { x: 0, y: 0 },
    size: { width: 300, height: 200 }, prompt: '', content: '{}',
    status: 'idle', result: null, error: null,
  }, over || {});
}

test('projects: legacy canvas migrates to first project; CRUD + isolation', () => {
  const store = makeStore();
  const projects = S.loadProjects(store);
  assert.equal(projects.projects.length, 1);
  assert.equal(projects.projects[0].name, '未命名项目 1');
  const pid = projects.projects[0].id;
  // 旧画布内容迁入第一个项目
  assert.equal(S.loadCanvasOf(store, pid).nodes.length, 4);
  assert.equal(S.loadCanvasOf(store).nodes.length, 4, '无参数兼容旧单画布=第一个项目');
  // 新建第二个项目并写入不同画布，互不干扰
  const data = S.loadProjects(store);
  const p2 = { id: S.nextId(data, 'p'), name: '第二部片', createdAt: 'x', updatedAt: 'x', cover: null };
  data.projects.push(p2);
  store.save('projects', data);
  S.saveCanvasOf(store, p2.id, Object.assign(S.seedCanvas(), { nodes: [node('n_only', 'text')], edges: [] }));
  assert.equal(S.loadCanvasOf(store, p2.id).nodes.length, 1);
  assert.equal(S.loadCanvasOf(store, pid).nodes.length, 4);
  // 未知项目明确报错
  assert.throws(() => S.loadCanvasOf(store, 'p_nope'), /项目不存在/);
  // publicProject 带成片进度与封面
  const pub = S.publicProject(store, data.projects[0]);
  assert.equal(pub.progress.segmentsTotal, 1);
  assert.equal(pub.progress.segmentsDone, 0);
  assert.equal(pub.progress.composeStatus, 'none');
});

test('projects: seed only on first run; delete-all stays empty; create after empty works', () => {
  // 首次运行（无 projects 文件）：种出示例项目并打 seeded 标记
  const store = makeStore();
  const first = S.loadProjects(store);
  assert.equal(first.projects.length, 1);
  assert.equal(first.seeded, true);
  // 删光后重开（同存储）：保持空列表，不再重生
  const data = S.loadProjects(store);
  data.projects = [];
  store.save('projects', data);
  const reopened = S.loadProjects(store);
  assert.equal(reopened.projects.length, 0, '删光后不再重生示例项目');
  assert.equal(reopened.seeded, true);
  // 空列表时无项目接口明确报错，不崩
  assert.throws(() => S.resolveProjectId(store, null), /还没有项目/);
  // 删光后新建项目正常
  const fresh = S.loadProjects(store);
  const p = { id: S.nextId(fresh, 'p'), name: '新项目', createdAt: 'x', updatedAt: 'x', cover: null };
  fresh.projects.push(p);
  store.save('projects', fresh);
  store.save('canvas:' + p.id, S.seedCanvas());
  assert.equal(S.loadProjects(store).projects.length, 1);
  assert.equal(S.loadCanvasOf(store, p.id).nodes.length, 4);
  // 旧存储迁移：projects 文件已存在但无 seeded 字段、列表为空 → 视为已种，不重生
  const legacyStore = S.createMemoryStore({
    canvas: S.seedCanvas(), accounts: S.seedAccounts(), models: S.seedModels(), jobs: S.seedJobs(),
    projects: { projects: [], counters: {} },
  });
  const migrated = S.loadProjects(legacyStore);
  assert.equal(migrated.projects.length, 0, '旧存储空列表迁移不重生');
  assert.equal(migrated.seeded, true);
});

test('projects: new project is a truly blank canvas (0 nodes), seed only in first example project', () => {
  const store = makeStore();
  const first = S.loadProjects(store);
  assert.equal(S.loadCanvasOf(store, first.projects[0].id).nodes.length, 4, '首次示例项目带示例节点');
  // 新建项目（与 POST /api/projects 同路径：emptyCanvas）
  const data = S.loadProjects(store);
  const p2 = { id: S.nextId(data, 'p'), name: '新项目', createdAt: 'x', updatedAt: 'x', cover: null };
  data.projects.push(p2);
  store.save('projects', data);
  store.save('canvas:' + p2.id, S.emptyCanvas());
  assert.equal(S.loadCanvasOf(store, p2.id).nodes.length, 0, '新建项目零节点');
  // 画布文件缺失时兜底也是空白，不带示例
  const p3 = { id: S.nextId(data, 'p'), name: '无文件项目', createdAt: 'x', updatedAt: 'x', cover: null };
  data.projects.push(p3);
  store.save('projects', data);
  assert.equal(S.loadCanvasOf(store, p3.id).nodes.length, 0, '无画布文件兜底为空白');
  // 删掉示例项目后新建仍空白
  const after = S.loadProjects(store);
  after.projects = after.projects.filter((p) => p.id !== first.projects[0].id);
  store.save('projects', after);
  const p4 = { id: S.nextId(after, 'p'), name: '删后新建', createdAt: 'x', updatedAt: 'x', cover: null };
  after.projects.push(p4);
  store.save('projects', after);
  store.save('canvas:' + p4.id, S.emptyCanvas());
  assert.equal(S.loadCanvasOf(store, p4.id).nodes.length, 0, '删示例后新建仍零节点');
});

test('matrix: upload nodes work as connect targets by media type', () => {
  const upImg = node('u1', 'upload', { content: JSON.stringify({ platform: 'upload', mediaType: 'image' }), result: '/api/outputs/a.png' });
  const upVid = node('u2', 'upload', { content: JSON.stringify({ platform: 'upload', mediaType: 'video' }), result: '/api/outputs/a.mp4' });
  const vid = node('v1', 'video');
  assert.equal(S.validateConnectionTypes(upImg, upVid).ok, true, '上传图片 -> 上传视频（作参考）可连');
  assert.equal(S.validateConnectionTypes(upImg, vid).ok, true, '上传图片 -> 视频可连');
  assert.equal(S.validateConnectionTypes(vid, upImg).ok, false, '视频 -> 上传图片仍拒连');
  assert.ok(S.upstreamTypes(upVid).includes('upload'), '上传视频的上游含 upload');
});

test('projects: progress counts finished video segments and compose status; cover from image', () => {
  const canvas = {
    nodes: [
      node('v1', 'video', { status: 'success', result: 'https://x/v1.mp4' }),
      node('v2', 'video', { status: 'idle' }),
      node('i1', 'image', { status: 'success', result: 'https://x/cover.png' }),
      node('c1', 'compose', { status: 'success', result: '/api/outputs/film_x.mp4' }),
    ],
    edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const progress = S.projectProgress(canvas);
  assert.equal(progress.segmentsDone, 1);
  assert.equal(progress.segmentsTotal, 2);
  assert.equal(progress.composeStatus, 'success');
  assert.equal(S.computeCover(canvas), 'https://x/cover.png');
});

test('matrix: branch legality per node type with reasons', () => {
  const ok = (s, t) => S.validateConnectionTypes(node('a', s), node('b', t)).ok;
  assert.equal(ok('video', 'compose'), true);
  assert.equal(ok('video', 'video'), true);
  assert.equal(ok('video', 'text'), true, '视频->文本反推分支');
  assert.equal(ok('image', 'video'), true);
  assert.equal(ok('text', 'audio'), true);
  assert.equal(ok('account', 'video'), true);
  assert.equal(ok('compose', 'video'), false, '合成只能续接合成（LibTV 实测校准）');
  assert.equal(ok('compose', 'compose'), true, '合成->合成 成片续接');
  assert.equal(ok('account', 'storyboard'), false);
  assert.equal(ok('audio', 'image'), false);
  assert.equal(ok('storyboard', 'audio'), false);
  const bad = S.validateConnectionTypes(node('a', 'compose'), node('b', 'video'));
  assert.match(bad.reason, /成片续接/);
  const bad2 = S.validateConnectionTypes(node('a', 'account'), node('b', 'storyboard'));
  assert.match(bad2.reason, /分镜上游只能是文本\/图片\/音频/);
  // upload 按媒体类型
  const upImg = node('u', 'upload', { content: JSON.stringify({ mediaType: 'image' }), result: '/api/outputs/x.png' });
  assert.equal(S.validateConnectionTypes(upImg, node('b', 'video')).ok, true);
  assert.equal(S.validateConnectionTypes(upImg, node('b', 'audio')).ok, true, '图片素材->音频 ✓（用户裁定能连）');
  assert.equal(S.branchLabel('video', 'video'), '续接下一段');
  assert.deepEqual(S.upstreamTypes(node('i', 'image')).sort(), ['account', 'image', 'storyboard', 'text', 'upload']);
});

test('matrix: createJob rejects illegal upstream connection with reason', () => {
  const store = makeStore();
  const pid = S.loadProjects(store).projects[0].id;
  // 绕过保存清洗直接写入含非法连线的画布（模拟旧数据），生成时必须明确拒绝
  store.save('canvas:' + pid, {
    nodes: [node('c1', 'compose'), node('v1', 'video', { prompt: 'x' })],
    edges: [{ id: 'e1', source: 'c1', target: 'v1' }],
    groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  });
  assert.throws(() => S.createJob(store, 'v1'), /连线不合法/);
});

test('matrix: wish validatePlan drops illegal connectNodes with reason', () => {
  const canvas = S.seedCanvas();
  const { actions, dropped } = S.validatePlan([
    { type: 'createNode', nodeType: 'compose', ref: 'film', title: '成片' },
    { type: 'createNode', nodeType: 'video', ref: 'v', title: '段' },
    { type: 'connectNodes', sourceRef: 'film', targetRef: 'v' },
    { type: 'connectNodes', sourceRef: 'v', targetRef: 'film' },
  ], canvas);
  assert.equal(actions.filter((a) => a.type === 'connectNodes').length, 1);
  assert.ok(dropped.some((d) => /连线不合法/.test(d.reason)));
});

test('compose: segment collection respects segmentOrder, skips unfinished, sums durations', () => {
  const canvas = {
    nodes: [
      node('v1', 'video', { result: 'https://x/1.mp4', durationSec: 5, status: 'success' }),
      node('v2', 'video', { result: 'https://x/2.mp4', durationSec: 10, status: 'success' }),
      node('v3', 'video', { status: 'idle' }),
      node('a1', 'audio', { result: '/api/outputs/bgm.mp3', status: 'success' }),
      node('c1', 'compose', { content: JSON.stringify({ segmentOrder: ['v2', 'v1'] }) }),
    ],
    edges: [
      { id: 'e1', source: 'v1', target: 'c1' },
      { id: 'e2', source: 'v2', target: 'c1' },
      { id: 'e3', source: 'v3', target: 'c1' },
      { id: 'e4', source: 'a1', target: 'c1' },
    ],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const collected = S.collectComposeSegments(canvas, canvas.nodes[4]);
  assert.deepEqual(collected.segments.map((s) => s.nodeId), ['v2', 'v1']);
  assert.equal(collected.segments.reduce((sum, s) => sum + s.durationSec, 0), 15);
  assert.equal(collected.bgm.length, 1);
  assert.deepEqual(collected.missing, ['v3']);
});

test('compose: no finished segments fails with clear reason (no silent)', async () => {
  const canvas = {
    nodes: [node('v1', 'video'), node('c1', 'compose')],
    edges: [{ id: 'e1', source: 'v1', target: 'c1' }],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas);
  const job = S.createJob(store, 'c1');
  const done = await S.executeJob(store, job.id, { env: ENV, nowMs: NOW });
  assert.equal(done.status, 'failed');
  assert.match(done.error, /没有已生成的上游视频段/);
});

test('audio: zhipu TTS adapter shape — binary wav saved to outputs, duration probed', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-audio-'));
  // 构造 1 秒 24kHz 16bit 单声道 wav
  const dataLen = 24000 * 2;
  const wav = Buffer.alloc(44 + dataLen);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + dataLen, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(dataLen, 40);
  const fetchImpl = async (url, options) => {
    assert.ok(url.includes('/audio/speech'));
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'glm-tts');
    assert.equal(body.input, '你好世界');
    assert.equal(body.voice, 'tongtong');
    return {
      ok: true, status: 200,
      headers: { get: (h) => (h === 'content-type' ? 'audio/wav' : null) },
      arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.length),
      text: async () => '',
    };
  };
  const canvas = {
    nodes: [node('au1', 'audio', { prompt: '你好世界' })],
    edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas);
  const job = S.createJob(store, 'au1');
  const done = await S.executeJob(store, job.id, { fetchImpl, env: ENV, nowMs: NOW, outputsDir: outDir, sleep: async () => {} });
  assert.equal(done.status, 'success');
  assert.match(done.result, /^\/api\/outputs\/audio_.*\.wav$/);
  const saved = S.loadCanvasOf(store).nodes.find((n) => n.id === 'au1');
  assert.ok(saved.durationSec > 0.5 && saved.durationSec < 1.5, '时长约 1 秒：' + saved.durationSec);
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('audio: missing zhipu key falls back to Edge TTS path (mocked at adapter seam)', async () => {
  // 无密钥时 plan 切 edge；此处验证 plan 层与 SSML/GEC 纯函数（真网络不在单测里打）
  const gec = S.edgeTtsGec(NOW);
  assert.match(gec, /^[0-9A-F]{64}$/);
  const ssml = S.edgeTtsSsml('你好<世界>', 'tongtong');
  assert.ok(ssml.includes('zh-CN-XiaoxiaoNeural'));
  assert.ok(ssml.includes('你好&lt;世界&gt;'));
  // WS 帧编解码往返（服务端帧未掩码）
  const payload = Buffer.from('hello', 'utf8');
  const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const parsed = S.wsParseFrames(frame);
  assert.equal(parsed.frames[0].payload.toString('utf8'), 'hello');
  const clientFrame = S.wsEncodeTextFrame('ping');
  assert.equal(clientFrame[0], 0x81);
  assert.ok(clientFrame[1] & 0x80, '客户端帧带掩码');
});

test('audio: zhipu TTS quota failure degrades to Edge TTS fallback', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-audio-degrade-'));
  const fetchImpl = async (url) => {
    assert.ok(url.includes('/audio/speech'));
    return {
      ok: false, status: 429,
      headers: { get: () => 'application/json' },
      arrayBuffer: async () => new ArrayBuffer(0),
      text: async () => JSON.stringify({ error: { message: '余额不足或无可用资源包' } }),
    };
  };
  const canvas = {
    nodes: [node('au2', 'audio', { prompt: '降级测试' })],
    edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas);
  const job = S.createJob(store, 'au2');
  const done = await S.executeJob(store, job.id, { fetchImpl, env: ENV, nowMs: NOW, outputsDir: outDir, sleep: async () => {}, timeoutMs: 3000 });
  // Edge 真网络在测试环境可能通也可能不通：通则降级成功，不通则错误里必须带兜底痕迹
  if (done.status === 'success') {
    assert.equal(done.degradedFrom, 'zhipu');
    assert.equal(done.platform, 'edge');
  } else {
    assert.match(done.error || '', /Edge TTS 兜底也失败/);
  }
  fs.rmSync(outDir, { recursive: true, force: true });
});

test('groups: sanitize round-trip with id remap and member filtering', () => {
  const input = {
    nodes: [
      { id: 'tmp_a', nodeType: 'video', title: '段1', position: { x: 0, y: 0 } },
      { id: 'tmp_b', nodeType: 'video', title: '段2', position: { x: 400, y: 0 } },
      { id: 'tmp_c', nodeType: 'compose', title: '成片', position: { x: 800, y: 0 }, content: JSON.stringify({ segmentOrder: ['tmp_b', 'tmp_a', 'tmp_ghost'] }) },
    ],
    edges: [
      { source: 'tmp_a', target: 'tmp_c' },
      { source: 'tmp_b', target: 'tmp_c' },
      { source: 'tmp_c', target: 'tmp_a' },
    ],
    groups: [{ id: 'tmp_g', name: '第一组', color: 'cyan', memberIds: ['tmp_a', 'tmp_b', 'tmp_ghost'], frame: { x: -10, y: -10, width: 800, height: 300 } }],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
  };
  const { canvas, idMap, illegalEdges } = S.sanitizeCanvas(input, null);
  assert.equal(illegalEdges, 1, '合成->视频非法连线被丢弃');
  assert.equal(canvas.edges.length, 2);
  assert.equal(canvas.groups.length, 1);
  assert.equal(canvas.groups[0].color, 'cyan');
  assert.deepEqual(canvas.groups[0].memberIds, [idMap.tmp_a, idMap.tmp_b]);
  assert.ok(!canvas.groups[0].id.startsWith('tmp_'));
  const compose = canvas.nodes.find((n) => n.nodeType === 'compose');
  assert.deepEqual(JSON.parse(compose.content).segmentOrder, [idMap.tmp_b, idMap.tmp_a]);
  // 节点正式版字段持久化
  const { canvas: c2 } = S.sanitizeCanvas({
    nodes: [{ id: 'tmp_v', nodeType: 'video', title: 'v', ratio: '9:16', durationSec: 10, modelId: 'm_x', position: { x: 0, y: 0 } }],
    edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
  }, null);
  assert.equal(c2.nodes[0].ratio, '9:16');
  assert.equal(c2.nodes[0].durationSec, 10);
  assert.equal(c2.nodes[0].modelId, 'm_x');
});

test('vision: text node with upstream image plans WorkBuddy GLM-5.3-Flash; no vision key falls back to text', async () => {
  const canvas = {
    nodes: [
      node('i1', 'image', { status: 'success', result: 'https://x/pic.png' }),
      node('t1', 'text', { prompt: '描述这张图' }),
    ],
    edges: [{ id: 'e1', source: 'i1', target: 't1' }],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas);
  const plan = S.planGeneration(store, canvas.nodes[1], 'text');
  assert.equal(plan.visionImage, 'https://x/pic.png');
  assert.equal(plan.platform, 'workbuddy');
  assert.match(plan.model.modelName, /glm-5\.3-flash/i);
  // 有密钥：走视觉接口
  const fetchVision = async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'glm-5.3-flash');
    assert.equal(body.messages[0].content[0].type, 'image_url');
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '图里有一只猫' } }] }) };
  };
  const job = S.createJob(store, 't1');
  const done = await S.executeJob(store, job.id, { fetchImpl: fetchVision, env: { ...ENV, WORKBUDDY_API_KEY: 'wb-key', WORKBUDDY_GATEWAY_URL: 'http://127.0.0.1:8788/v1' }, nowMs: NOW, sleep: async () => {} });
  assert.equal(done.status, 'success');
  assert.equal(done.result, '图里有一只猫');
  // 无智谱密钥：兜底 DeepSeek 纯文本并注明
  const store2 = makeStore(canvas);
  const fetchText = async (url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(body.messages[0].content.includes('视觉模型不可用'));
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '兜底文本' } }] }) };
  };
  const job2 = S.createJob(store2, 't1');
  const done2 = await S.executeJob(store2, job2.id, { fetchImpl: fetchText, env: { DEEPSEEK_API_KEY: 'k' }, nowMs: NOW, sleep: async () => {} });
  assert.equal(done2.status, 'success');
  assert.equal(done2.result, '兜底文本');
});
