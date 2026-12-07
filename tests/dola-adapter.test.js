// Dola 适配器单测：网关任务解析、图片智谱兜底、视频无兜底明确报错（假 fetch）
process.env.ACCESS_TOKEN = process.env.ACCESS_TOKEN || 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../server.js');

const NOW = Date.parse('2026-12-05T12:00:00Z');
const ENV = { ZHIPU_API_KEY: 'test-zhipu', DEEPSEEK_API_KEY: 'test-deepseek' };
const OUTDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dola-test-'));

function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj) };
}
function bytesResponse(buf) {
  return { ok: true, status: 200, text: async () => '', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
}

// 假 Dola 网关 + 假智谱：dolaMode: ok|fail|down
function makeFetch(dolaMode, calls) {
  return async (url, options) => {
    calls.push(url);
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url.includes('/v1/images/generations') || url.includes('/v1/videos/generations')) {
      if (dolaMode === 'down') throw new Error('connect ECONNREFUSED');
      return jsonResponse(202, { id: 'task42', status: 'running' });
    }
    if (url.includes('/v1/tasks/')) {
      if (dolaMode === 'fail') return jsonResponse(200, { id: 'task42', status: 'fail', error: 'dola-copyright-block' });
      return jsonResponse(200, { id: 'task42', status: 'success', file: 'x.bin', model: 'Seedance 2.0 Fast' });
    }
    if (url.includes('/files/')) return bytesResponse(Buffer.from('FAKE-MEDIA-BYTES'));
    if (url.includes('/chat/completions')) {
      return jsonResponse(200, { choices: [{ message: { content: '优化后的结构化提示词：主体清晰、镜头明确、电影感光影' } }] });
    }
    if (url.includes('open.bigmodel.cn') && url.includes('/images/generations')) {
      return jsonResponse(200, { data: [{ url: 'https://example.com/zhipu.png' }] });
    }
    if (url.includes('open.bigmodel.cn') && url.includes('/videos/generations')) {
      return jsonResponse(200, { id: 'ztask' });
    }
    if (url.includes('/async-result/')) {
      return jsonResponse(200, { task_status: 'SUCCESS', video_result: [{ url: 'https://example.com/zhipu.mp4' }] });
    }
    return jsonResponse(404, { error: { message: 'unknown url: ' + url } });
  };
}

const fastOpts = (fetchImpl) => ({ fetchImpl, sleep: async () => {}, pollMs: 1, deadlineMs: 60000, env: ENV, nowMs: NOW, outputsDir: OUTDIR });

function makeStore() {
  return S.createMemoryStore({ canvas: S.seedCanvas(), accounts: S.seedAccounts(), models: S.seedModels(), jobs: S.seedJobs() });
}

test('dolaGenerate: image task success parses and saves output file', async () => {
  const calls = [];
  const url = await S.dolaImage({ fetchImpl: makeFetch('ok', calls), gatewayUrl: 'http://127.0.0.1:18080', prompt: '雨夜酒吧', ratio: '16:9', outputsDir: OUTDIR, sleep: async () => {}, pollMs: 1 });
  assert.match(url, /^\/api\/outputs\/dola-image_.*\.png$/);
  const file = path.join(OUTDIR, path.basename(url));
  assert.equal(fs.readFileSync(file, 'utf8'), 'FAKE-MEDIA-BYTES');
  assert.ok(calls.some((u) => u.includes('/v1/images/generations')));
  assert.ok(calls.some((u) => u.includes('/v1/tasks/task42')));
});

test('dolaGenerate: gateway down throws transient ProviderError', async () => {
  await assert.rejects(
    () => S.dolaVideo({ fetchImpl: makeFetch('down', []), gatewayUrl: 'http://127.0.0.1:18080', prompt: 'x', outputsDir: OUTDIR, sleep: async () => {}, pollMs: 1 }),
    (e) => e instanceof S.ProviderError && /网络请求失败/.test(e.message),
  );
});

test('executeJob: video goes Dola Seedance and succeeds via gateway', async () => {
  const store = makeStore();
  const calls = [];
  const job = S.createJob(store, 'n_seed_3');
  const done = await S.executeJob(store, job.id, fastOpts(makeFetch('ok', calls)));
  assert.equal(done.status, 'success');
  assert.equal(done.platform, 'dola');
  assert.match(done.result, /^\/api\/outputs\/dola-video_.*\.mp4$/);
  assert.ok(!calls.some((u) => u.includes('open.bigmodel.cn') && !u.includes('/chat/completions')), 'video must not touch zhipu generation (chat/completions 仅用于提示词优化)');
});

test('executeJob: video Dola failure errors explicitly without zhipu fallback', async () => {
  const store = makeStore();
  const calls = [];
  const job = S.createJob(store, 'n_seed_3');
  const done = await S.executeJob(store, job.id, fastOpts(makeFetch('fail', calls)));
  assert.equal(done.status, 'failed');
  assert.match(done.error, /Dola 视频生成不可用/);
  assert.match(done.error, /不降级智谱/);
  assert.ok(!calls.some((u) => u.includes('open.bigmodel.cn') && !u.includes('/chat/completions')), 'video must not fall back to zhipu generation');
  assert.ok(!done.degradedFrom);
});

test('executeJob: image Dola failure degrades to zhipu free image', async () => {
  const store = makeStore();
  const calls = [];
  const job = S.createJob(store, 'n_seed_2');
  const done = await S.executeJob(store, job.id, fastOpts(makeFetch('fail', calls)));
  assert.equal(done.status, 'success');
  assert.equal(done.degradedFrom, 'dola');
  assert.equal(done.result, 'https://example.com/zhipu.png');
  const node = S.loadCanvasOf(store).nodes.find((n) => n.id === 'n_seed_2');
  assert.match(JSON.parse(node.content).accountNotice, /降级到智谱免费生图/);
});

test('executeJob: image Dola success does not touch zhipu', async () => {
  const store = makeStore();
  const calls = [];
  const job = S.createJob(store, 'n_seed_2');
  const done = await S.executeJob(store, job.id, fastOpts(makeFetch('ok', calls)));
  assert.equal(done.status, 'success');
  assert.equal(done.platform, 'dola');
  assert.ok(!calls.some((u) => u.includes('open.bigmodel.cn') && !u.includes('/chat/completions')), 'image success must not touch zhipu generation');
});

test('planGeneration: video forced to dola even when node platform says dreamina', () => {
  const store = makeStore();
  const canvas = S.loadCanvasOf(store);
  const video = canvas.nodes.find((n) => n.id === 'n_seed_3');
  video.content = JSON.stringify({ platform: 'dreamina' });
  S.saveCanvasOf(store, null, canvas);
  const plan = S.planGeneration(store, S.loadCanvasOf(store).nodes.find((n) => n.id === 'n_seed_3'), 'video', null);
  assert.equal(plan.platform, 'dola');
  assert.equal(plan.provider, 'dola');
  assert.match(plan.model.modelName, /seedance/i);
});

test('resolveKey: dola resolves to gateway url with local default', () => {
  assert.equal(S.resolveKey(null, null, 'dola', 'dola', {}).key, 'http://127.0.0.1:18080');
  assert.equal(S.resolveKey(null, null, 'dola', 'dola', { DOLA_GATEWAY_URL: 'http://gw:9' }).key, 'http://gw:9');
});

test('dolaGenerate: multiple reference images are sent to gateway as arrays (max 3)', async () => {
  let sentBody = null;
  const fetchImpl = async (url, options) => {
    if (url.includes('/v1/images/generations')) { sentBody = JSON.parse(options.body); return jsonResponse(202, { id: 'task42', status: 'running' }); }
    if (url.includes('/v1/tasks/')) return jsonResponse(200, { id: 'task42', status: 'success', file: 'x.bin', model: 'Seedream 5.0 Pro' });
    if (url.includes('/files/')) return bytesResponse(Buffer.from('FAKE-MEDIA-BYTES'));
    return jsonResponse(404, { error: { message: 'unknown' } });
  };
  await S.dolaImage({
    fetchImpl, gatewayUrl: 'http://127.0.0.1:18080', prompt: '双人对峙', outputsDir: OUTDIR, sleep: async () => {}, pollMs: 1,
    referenceImages: ['data:image/png;base64,AAA', 'https://example.com/anchor.png', 'data:image/png;base64,BBB', 'data:image/png;base64,CCC'],
  });
  assert.equal(sentBody.ref_image_data_urls.length, 2, '三张上限内 data 图两张');
  assert.deepEqual(sentBody.ref_image_urls, ['https://example.com/anchor.png']);
  assert.equal(sentBody.ref_image_data_url, 'data:image/png;base64,AAA', '旧字段保留第一张兼容旧网关');
});

test('reference note: numbered roles match attach order', () => {
  assert.equal(
    S.buildReferenceNote(['prevVideo', 'tail', 'anchor']),
    '【参考说明】附件1：上一段视频，动作与场景连续性以此为准；附件2：上一段尾帧，本段从这一帧的姿态开始；附件3：角色定妆图，人物长相与服装以此为准，不得改变。',
  );
  assert.equal(
    S.buildReferenceNote(['anchor', 'keyframe']),
    '【参考说明】附件1：角色定妆图，人物长相与服装以此为准，不得改变；附件2：本镜关键帧，画面构图与起始姿态以此为准。',
  );
  assert.equal(S.buildReferenceNote([]), '');
});

test('refine: user-written prompt is never rewritten', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonResponse(200, { choices: [{ message: { content: '被改写的提示词不该出现' } }] }); };
  const plan = { prompt: '用户原话：雨夜屋顶对峙，不要改', userWritten: true };
  const out = await S.refineDolaPrompt('image', plan, { fetchImpl, env: ENV });
  assert.equal(out, '用户原话：雨夜屋顶对峙，不要改');
  assert.equal(calls, 0, '自写提示词不调用润色模型');
});

test('dolaGenerate: reference video sent to gateway as ref_video_data_url', async () => {
  let sentBody = null;
  const fetchImpl = async (url, options) => {
    if (url.includes('/v1/videos/generations')) { sentBody = JSON.parse(options.body); return jsonResponse(202, { id: 'task42', status: 'running' }); }
    if (url.includes('/v1/tasks/')) return jsonResponse(200, { id: 'task42', status: 'success', file: 'x.bin', model: 'Seedance 2.0 Fast' });
    if (url.includes('/files/')) return bytesResponse(Buffer.from('FAKE-VIDEO-BYTES'));
    return jsonResponse(404, { error: { message: 'unknown' } });
  };
  await S.dolaVideo({
    fetchImpl, gatewayUrl: 'http://127.0.0.1:18080', prompt: '续接打斗', outputsDir: OUTDIR, sleep: async () => {}, pollMs: 1,
    referenceVideo: 'data:video/mp4;base64,AAAA', referenceImages: ['data:image/jpeg;base64,BBB'],
  });
  assert.equal(sentBody.ref_video_data_url, 'data:video/mp4;base64,AAAA');
  assert.deepEqual(sentBody.ref_image_data_urls, ['data:image/jpeg;base64,BBB']);
});

test('preset planners: strong direct brains first, bridge last', () => {
  const ids = S.presetPlanners({}).map((p) => p.id);
  assert.equal(ids[0], 'surething');
  assert.ok(ids.indexOf('muse-bridge') > ids.indexOf('kado'), '桥在强脑力直连之后');
  assert.equal(ids[ids.length - 1] === 'muse-bridge' || ids.indexOf('muse-bridge') >= 7, true);
});

test('restriction blocks carry style lock', () => {
  assert.ok(S.CONTINUATION_RESTRICTION.includes('画风与参考图及上一段完全一致'));
  assert.ok(S.ANCHOR_RESTRICTION.includes('禁止变成绘画'));
});

test('single-session discipline: one video session + one image session per project', () => {
  const canvas = { nodes: [], edges: [] };
  assert.equal(S.chainKeyForNode(canvas, { id: 'v1', nodeType: 'video' }), 'vid');
  assert.equal(S.chainKeyForNode(canvas, { id: 'v2', nodeType: 'video' }), 'vid');
  assert.equal(S.chainKeyForNode(canvas, { id: 'i1', nodeType: 'image' }), 'img');
  assert.equal(S.chainKeyForNode(canvas, { id: 's1', nodeType: 'storyboard' }), 'img');
  assert.ok(S.CONTINUATION_RESTRICTION.includes('剧情承接上一段'));
  assert.ok(S.CONTINUATION_RESTRICTION.includes('场景布局'));
});

test('prev breakdown text: structured fields + inferred labeled separately', () => {
  const t = S.buildPrevBreakdownText({ subjectState: '蓝衣女子持剑', actionArc: '站立→拔剑→横扫→收势', camera: '固定机位中景', sceneLight: '雨夜屋顶，冷光', effects: '雨丝', endState: '剑尖指向右侧', inferred: '可能有雷声' });
  assert.ok(t.startsWith('【上一段拆解】'));
  assert.ok(t.includes('动作时序'));
  assert.ok(t.includes('结束状态（本段从此继续）：剑尖指向右侧'));
  assert.ok(t.includes('推测，未确认：可能有雷声'));
  assert.equal(S.buildPrevBreakdownText(null), '');
});

test('relay package: whole project state pressed into one package', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
  const store = S.createStore ? S.createStore(dir) : null;
  if (!store) return;
  const canvas = { nodes: [
    { id: 'a1', nodeType: 'image', title: '蓝衣少女定妆', prompt: '黑长直发蓝衣金纹', status: 'success', result: 'data:image/png;base64,AA==', content: '{"role":"anchor"}', position: { x: 0, y: 0 } },
    { id: 'i1', nodeType: 'image', title: '关键帧1', prompt: '屋顶对峙', status: 'success', result: 'data:image/png;base64,BB==', content: '{}', position: { x: 0, y: 0 } },
    { id: 'v1', nodeType: 'video', title: '第1段', prompt: '拔剑回身', status: 'success', result: '/api/outputs/v1.mp4', content: '{"prevBreakdown":{"endState":"剑尖指向右侧"}}', position: { x: 0, y: 0 } },
  ], edges: [] };
  const r = S.buildRelayPackage(store, canvas, 'p1', { id: 'v2' });
  assert.ok(r.text.includes('【项目接力包】'));
  assert.ok(r.text.includes('角色锁定'));
  assert.ok(r.text.includes('已定关键帧'));
  assert.ok(r.text.includes('剧情已推进'));
  assert.ok(r.text.includes('剑尖指向右侧'));
  assert.equal(r.keyframeUrls.length, 1);
  assert.equal(r.latestVideo, '/api/outputs/v1.mp4', '接力包带最近一段视频文件');
  assert.equal(S.isRelayPrimed(store, 'p1', 'acc1', 'vid'), false);
  S.markRelayPrimed(store, 'p1', 'acc1', 'vid');
  assert.equal(S.isRelayPrimed(store, 'p1', 'acc1', 'vid'), true);
  assert.equal(S.isRelayPrimed(store, 'p1', 'acc2', 'vid'), false);
});
