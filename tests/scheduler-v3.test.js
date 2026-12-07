// 统一调度器 v3：账号串行锁+间隔 / 路由链 / 链式账号亲和 / 下游自动接力 / Dola 会话键
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../server.js');

function node(id, nodeType, over) {
  return Object.assign({
    id, nodeType, title: id, position: { x: 0, y: 0 },
    size: { width: 264, height: 148 }, prompt: '', content: '{}',
    status: 'idle', result: null, error: null,
  }, over || {});
}

function makeStore(canvasOver, accountsOver) {
  const canvas = Object.assign({
    nodes: [], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  }, canvasOver || {});
  return S.createMemoryStore({
    canvas, accounts: accountsOver || S.seedAccounts(), models: S.seedModels(),
    jobs: S.seedJobs(), assets: S.seedAssets(),
  });
}

test('withAccountLock: same account serializes, different accounts parallel', async () => {
  const order = [];
  const job = (tag, ms) => async () => {
    order.push(tag + ':start');
    await new Promise((r) => setTimeout(r, ms));
    order.push(tag + ':end');
    return tag;
  };
  const p1 = S.withAccountLock('accA', { accountGapMs: 0 }, job('a1', 40));
  const p2 = S.withAccountLock('accA', { accountGapMs: 0 }, job('a2', 5));
  const p3 = S.withAccountLock('accB', { accountGapMs: 0 }, job('b1', 5));
  await Promise.all([p1, p2, p3]);
  assert.ok(order.indexOf('a1:end') < order.indexOf('a2:start'), '同账号串行：a2 等 a1 结束');
  assert.ok(order.indexOf('b1:end') < order.indexOf('a1:end'), '不同账号并行：b1 不等 a1');
});

test('withAccountLock: gap enforced between tasks on same account', async () => {
  const times = [];
  const run = () => S.withAccountLock('accGap', { accountGapMs: 60 }, async () => { times.push(Date.now()); });
  await run();
  await run();
  assert.ok(times[1] - times[0] >= 55, '间隔约 60ms，实际 ' + (times[1] - times[0]));
});

test('routeChainFor: text/vision/image/video chains', () => {
  assert.deepEqual(S.routeChainFor({ kind: 'text', visionImage: null }), ['workbuddy', 'deepseek', 'zhipu']);
  assert.deepEqual(S.routeChainFor({ kind: 'text', visionImage: 'x.png' }), ['workbuddy', 'antling', 'zhipu']);
  assert.deepEqual(S.routeChainFor({ kind: 'image' }), ['dola', 'zhipu']);
  assert.deepEqual(S.routeChainFor({ kind: 'video' }), ['dola'], '视频只走 Dola 不降级');
});

test('planForPlatform: image dola defaults to follow Dola current selection (auto), zhipu cogview', () => {
  const store = makeStore();
  const base = { kind: 'image', platform: 'dola', provider: 'dola', prompt: 'p', referenceImage: null };
  const dola = S.planForPlatform(store, base, 'dola');
  assert.equal(dola.model.modelName, 'seedream-auto', '未明确选模型时不擅自钉 5.0 Pro，跟随 Dola 当前选择');
  const zhipu = S.planForPlatform(store, base, 'zhipu');
  assert.equal(zhipu.provider, 'zhipu');
  assert.match(zhipu.model.modelName, /cogview/i);
});

test('auto-chain: downstream text job auto-created and succeeds after upstream', async () => {
  const canvas = {
    nodes: [
      node('t1', 'text', { prompt: '写一句开场' }),
      node('t2', 'text', { prompt: '续写' }),
    ],
    edges: [{ id: 'e1', source: 't1', target: 't2' }],
    groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas);
  const fetchImpl = async (url, options) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: '生成结果' } }] }),
    json: async () => ({ choices: [{ message: { content: '生成结果' } }] }),
  });
  const job = S.createJob(store, 't1', null, null);
  const done = await S.executeJob(store, job.id, { fetchImpl, env: { WORKBUDDY_GATEWAY_URL: 'https://wb.example', WORKBUDDY_API_KEY: 'k', DEEPSEEK_API_KEY: 'k', ZHIPU_API_KEY: 'k' }, accountGapMs: 0, sleep: async () => {} });
  assert.equal(done.status, 'success');
  // 下游接力是 setImmediate 异步的，等一拍再查
  await new Promise((r) => setTimeout(r, 300));
  const jobs = store.load('jobs', S.seedJobs()).jobs;
  const chained = jobs.find((j) => j.nodeId === 't2');
  assert.ok(chained, '下游 t2 应被自动建任务');
  assert.equal(chained.autoChainedFrom, 't1');
  assert.equal(chained.status, 'success', '下游任务应自动跑完');
  assert.equal(chained.chainAccountId, done.accountId, '链式账号亲和：沿用上游成功账号');
});

test('chain affinity: selectCandidates prefers chain account via rules override', () => {
  const accounts = [
    { id: 'a1', name: 'A1', platform: 'zhipu', enabled: true, callCount: 0, quotaRemaining: null, cooldownUntil: null, region: null },
    { id: 'a2', name: 'A2', platform: 'zhipu', enabled: true, callCount: 5, quotaRemaining: null, cooldownUntil: null, region: null },
  ];
  const picked = S.selectCandidates(accounts, { platform: 'zhipu', rules: { rotation: 'leastUsed', preferredAccountId: 'a2' } });
  assert.equal(picked[0].id, 'a2', '亲和账号排第一（即使调用次数更多）');
});

test('wish brain: ratio field applied, prompt meta-prefix and trailing ratio token cleaned', async () => {
  const canvas = { nodes: [], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
  const store = makeStore(canvas);
  const done = await S.createWishFromPlan(store, '做一张竖屏参考图', 'auto', [
    { type: 'createNode', nodeType: 'image', ref: 'img1', title: '参考图', prompt: 'Generate image: 9:16竖屏单帧参考图，蓝衣少女，无文字。, 4:3' },
  ], { fetchImpl: async () => { throw new Error('no net'); }, env: {} });
  assert.equal(done.status, 'completed');
  const n = S.loadCanvasOf(store).nodes.find((x) => x.nodeType === 'image');
  assert.ok(n);
  assert.equal(n.ratio, '9:16');
  assert.ok(!n.prompt.startsWith('Generate image'));
  assert.ok(!/[,，]\s*4:3\s*$/.test(n.prompt));
});

test('prompt ratio wins over node default; image prompt carries single-image instruction', async () => {
  const canvas = { nodes: [node('i1', 'image', { prompt: '9:16竖屏参考图，蓝衣少女', ratio: '4:3' })], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
  const store = makeStore(canvas);
  const plan = S.planGeneration(store, canvas.nodes[0], 'image', null);
  assert.equal(plan.ratio, '9:16');
  assert.equal(plan.model && plan.model.modelName, 'seedream-auto', '节点未明确选模型时跟随 Dola 当前选择，不默认钉 5.0 Pro');
  let sent = null;
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/v1/images/generations')) { sent = JSON.parse(init.body); return { ok: true, status: 202, text: async () => JSON.stringify({ id: 't1', status: 'running' }) }; }
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 't1', status: 'fail', error: 'mock' }) };
  };
  await S.dolaGenerate('image', { prompt: '蓝衣少女', ratio: '9:16', fetchImpl }).catch(() => {});
  assert.ok(sent && sent.prompt.includes('只生成一张图片'));
  assert.equal(sent.ratio, '9:16');
  let sent2 = null;
  const fetchImpl2 = async (url, init) => {
    if (String(url).includes('/v1/images/generations')) { sent2 = JSON.parse(init.body); return { ok: true, status: 202, text: async () => JSON.stringify({ id: 't2', status: 'running' }) }; }
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 't2', status: 'fail', error: 'mock' }) };
  };
  await S.dolaGenerate('image', { prompt: '生成一组四张角色设定图', fetchImpl: fetchImpl2 }).catch(() => {});
  assert.ok(sent2 && !sent2.prompt.includes('只生成一张图片'), '提示词要多张时不加单张指令');
});

test('dispatchProject: independent roots start in parallel, downstream waits', async () => {
  const canvas = {
    nodes: [
      node('a1', 'text', { prompt: '镜头A' }),
      node('b1', 'text', { prompt: '镜头B' }),
      node('a2', 'text', { prompt: 'A的下游' }),
    ],
    edges: [{ id: 'e1', source: 'a1', target: 'a2' }],
    groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas);
  const fetchImpl = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: '结果' } }] }),
  });
  const started = S.dispatchProject(store, null, { fetchImpl, env: { WORKBUDDY_GATEWAY_URL: 'https://wb.example', WORKBUDDY_API_KEY: 'k' }, accountGapMs: 0, sleep: async () => {} });
  assert.equal(started.length, 2, '两个独立根节点同时开工');
  await new Promise((r) => setTimeout(r, 500));
  const jobs = store.load('jobs', S.seedJobs()).jobs;
  assert.equal(jobs.filter((j) => j.status === 'success').length, 3, '根节点+下游接力全部完成');
  const a2job = jobs.find((j) => j.nodeId === 'a2');
  assert.equal(a2job.autoChainedFrom, 'a1');
});

test('dola session_key: dolaGenerate sends session_key and model to gateway', async () => {
  let sentBody = null;
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/v1/images/generations')) {
      sentBody = JSON.parse(options.body);
      return { ok: true, status: 202, text: async () => JSON.stringify({ id: 'task1' }) };
    }
    if (String(url).includes('/v1/tasks/')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'success', file: 'img.png' }) };
    }
    if (String(url).includes('/files/')) {
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('89504e470d0a1a0a', 'hex') };
    }
    throw new Error('unexpected url ' + url);
  };
  const os = require('os'); const fs = require('fs'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-dola-'));
  const out = await S.dolaImage({ fetchImpl, gatewayUrl: 'https://gw.example', prompt: 'p', sessionKey: 'proj-1', modelName: 'seedream-5.0-pro', pollMs: 1, sleep: async () => {}, outputsDir: dir });
  assert.ok(out.includes('/api/outputs/'));
  assert.equal(sentBody.session_key, 'proj-1');
  assert.equal(sentBody.model, 'seedream-5.0-pro');
});

test('dola image model: explicit node selection wins, unset follows Dola current (auto)', () => {
  const canvas = { nodes: [
    node('auto1', 'image', { prompt: 'p' }),
    node('pro1', 'image', { prompt: 'p', content: JSON.stringify({ modelId: 'm_seed_dola_image' }) }),
    node('m451', 'image', { prompt: 'p', content: JSON.stringify({ modelId: 'm_seed_dola_image_45' }) }),
  ], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
  const store = makeStore(canvas);
  assert.equal(S.planGeneration(store, canvas.nodes[0], 'image', null).model.modelName, 'seedream-auto');
  assert.equal(S.planGeneration(store, canvas.nodes[1], 'image', null).model.modelName, 'seedream-5.0-pro', '用户明确选 5.0 Pro 才用 5.0 Pro');
  assert.equal(S.planGeneration(store, canvas.nodes[2], 'image', null).model.modelName, 'seedream-4.5', '用户明确选 4.5 才用 4.5');
});

test('anchor pack: character text lock + tagged asset refs across projects', () => {
  const canvas = { nodes: [
    node('a1', 'image', { title: '蓝衣少女定妆', prompt: '黑长直发，蓝衣金纹，蓝花发饰', content: JSON.stringify({ role: 'anchor' }), status: 'success', result: 'data:image/png;base64,AAA' }),
    node('i1', 'image', { prompt: '屋顶对峙' }),
  ], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
  const store = makeStore(canvas);
  store.save('assets', { assets: [
    { id: 'as1', type: 'image', url: 'https://example.com/hero.png', tags: ['角色'], star: true },
    { id: 'as2', type: 'image', url: 'https://example.com/other.png', tags: ['风景'], star: false },
  ], folders: [], tags: [], historyStars: {}, historyDeleted: {}, counters: {} });
  const pack = S.buildAnchorPack(store, canvas, null);
  assert.ok(pack.characters.includes('黑长直发'));
  assert.ok(pack.refUrls.includes('https://example.com/hero.png'), '打了角色标签的资产进锚点包');
  assert.ok(!pack.refUrls.includes('https://example.com/other.png'));
  assert.ok(S.anchorPrefixOf(pack).includes('角色外观锁定'));
});

test('chain model pin: same chain keeps model, explicit node choice updates pin', () => {
  const store = makeStore();
  const pid = S.resolveProjectId(store, null);
  S.setChainModel(store, pid, 'chain-x', 'm_seed_dola_image');
  assert.equal(S.getChainModel(store, pid, 'chain-x'), 'm_seed_dola_image');
  S.setChainModel(store, pid, 'chain-x', 'm_seed_dola_image_45');
  assert.equal(S.getChainModel(store, pid, 'chain-x'), 'm_seed_dola_image_45');
});

test('continuation recipe: prev video first, tail second, anchor third; restriction first, user prompt verbatim', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-test-'));
  execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1:r=5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(outDir, 'prev.mp4')], { stdio: 'ignore' });
  const canvas = { nodes: [
    node('a1', 'image', { title: '蓝衣少女定妆', prompt: '黑长直发，蓝衣金纹', content: JSON.stringify({ role: 'anchor' }), status: 'success', result: 'data:image/png;base64,iVBORw0KGgo=' }),
    node('v1', 'video', { prompt: '第一段', status: 'success', result: '/api/outputs/prev.mp4', content: JSON.stringify({ platform: 'dola' }) }),
    node('v2', 'video', { prompt: '用户原话：蓝衣少女拔剑回身，雨夜屋顶，不要改我的话', content: JSON.stringify({ platform: 'dola' }) }),
  ], edges: [{ id: 'e1', source: 'v1', target: 'v2' }], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
  const store = makeStore(canvas);
  let sentBody = null;
  let refineCalls = 0;
  const fetchImpl = async (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url.includes('/v1/videos/generations')) { sentBody = body; return { ok: true, status: 202, text: async () => JSON.stringify({ id: 'task9', status: 'running' }) }; }
    if (url.includes('/v1/tasks/')) return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'task9', status: 'success', file: 'x.bin', model: 'Seedance 2.0 Fast', media_count: 1 }) };
    if (url.includes('/files/')) { const buf = Buffer.from('FAKE-VIDEO'); return { ok: true, status: 200, text: async () => '', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }; }
    if (url.includes('/chat/completions')) {
      const raw = JSON.stringify(body);
      if (raw.includes('逆向工程分析员')) return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '{"subjectState":"蓝衣少女持剑","actionArc":"站立→拔剑→收势","camera":"固定机位中景","sceneLight":"雨夜屋顶冷光","effects":"雨丝","endState":"剑尖指向右侧"}' } }] }) };
      refineCalls++; return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '不该出现的润色' } }] }) };
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'unknown ' + url } }) };
  };
  const job = S.createJob(store, 'v2', null, null);
  const done = await S.executeJob(store, job.id, {
    fetchImpl, env: { DOLA_GATEWAY_URL: 'http://127.0.0.1:18080', WORKBUDDY_GATEWAY_URL: 'https://wb.example', WORKBUDDY_API_KEY: 'k' },
    accountGapMs: 0, sleep: async () => {}, outputsDir: outDir, pollMs: 1,
  });
  assert.equal(done.status, 'success', JSON.stringify(done));
  assert.ok(sentBody, '已提交 Dola 网关');
  assert.ok(String(sentBody.ref_video_data_url || '').startsWith('data:video/mp4'), '上一段视频文件作第一附件');
  assert.equal(sentBody.ref_image_data_urls.length, 2, '尾帧+定妆两张图');
  assert.ok(sentBody.ref_image_data_urls[0].startsWith('data:image/jpeg'), '附件2 是尾帧（jpeg）');
  assert.ok(sentBody.prompt.startsWith('【参考说明】附件1：上一段视频'), '参考说明在前且编号对应');
  assert.ok(sentBody.prompt.includes('附件2：上一段尾帧'));
  assert.ok(sentBody.prompt.includes('附件3：角色定妆图'));
  assert.ok(sentBody.prompt.includes('【续接限制】'));
  assert.ok(sentBody.prompt.includes('人物长相、服装、发型与上一段完全一致'));
  assert.ok(sentBody.prompt.includes(S.STYLE_LOCK), '续接限制块带画风锁');
  assert.ok(sentBody.prompt.includes('禁止变成绘画、插画、动漫或油画感'));
  assert.ok(sentBody.prompt.includes('剧情承接上一段'), '限制块带剧情延续');
  assert.ok(sentBody.prompt.endsWith('用户原话：蓝衣少女拔剑回身，雨夜屋顶，不要改我的话'), '作者原提示词逐字在后');
  assert.equal(refineCalls, 0, '用户自写提示词不润色');
  assert.ok(sentBody.prompt.includes('【上一段拆解】'), '续接包带上一段拆解');
  assert.ok(sentBody.prompt.includes('结束状态（本段从此继续）：剑尖指向右侧'));
  assert.ok(done.sentPrompt.includes('【参考说明】'), '发送记录可查参考说明原文');
});

test('reference roles by source: scene anchor, user upload, composition ref numbered in attach order', async () => {
  assert.equal(
    S.buildReferenceNote(['sceneAnchor', 'userRef']),
    '【参考说明】附件1：场景参考图，场景布局、光影与氛围以此为准；附件2：用户上传参考图，画面内容以此为准。',
  );
  assert.equal(
    S.buildReferenceNote(['anchor', 'compRef']),
    '【参考说明】附件1：角色定妆图，人物长相与服装以此为准，不得改变；附件2：构图参考图，画面构图与主体位置以此为准。',
  );
  // 生图实证：场景锚点节点 + 用户上传上游 → 附件1 场景参考、附件2 用户上传参考，sentPrompt 可查原文
  const canvas = { nodes: [
    node('sc1', 'image', { title: '雨夜屋顶场景参考', prompt: '青瓦屋顶，雨幕，远处灯火', status: 'success', result: 'data:image/png;base64,SCENE' }),
    node('up1', 'upload', { title: '我传的参考', status: 'success', result: 'data:image/png;base64,USERUP', content: JSON.stringify({ dataUrl: 'data:image/png;base64,USERUP' }) }),
    node('im1', 'image', { prompt: '用户原话：照这个场景画一张，不要改', content: JSON.stringify({ platform: 'dola' }) }),
  ], edges: [{ id: 'e1', source: 'up1', target: 'im1' }], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
  const store = makeStore(canvas);
  let sentBody = null;
  const fetchImpl = async (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url.includes('/v1/images/generations')) { sentBody = body; return { ok: true, status: 202, text: async () => JSON.stringify({ id: 'task7', status: 'running' }) }; }
    if (url.includes('/v1/tasks/')) return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'task7', status: 'success', file: 'x.bin', model: 'Seedream 4.5', media_count: 1 }) };
    if (url.includes('/files/')) { const buf = Buffer.from('FAKE-IMG'); return { ok: true, status: 200, text: async () => '', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }; }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'unknown ' + url } }) };
  };
  const job = S.createJob(store, 'im1', null, null);
  const done = await S.executeJob(store, job.id, {
    fetchImpl, env: { DOLA_GATEWAY_URL: 'http://127.0.0.1:18080' }, accountGapMs: 0, sleep: async () => {}, pollMs: 1,
  });
  assert.equal(done.status, 'success', JSON.stringify(done));
  assert.deepEqual(sentBody.ref_image_data_urls, ['data:image/png;base64,SCENE', 'data:image/png;base64,USERUP'], '附件顺序：场景锚点在前，用户上传在后');
  assert.ok(sentBody.prompt.startsWith('【参考说明】附件1：场景参考图'), '编号与附件顺序一致');
  assert.ok(sentBody.prompt.includes('附件2：用户上传参考图'));
  assert.ok(done.sentPrompt.includes('【参考说明】附件1：场景参考图'), 'sentPrompt 可查参考说明原文');
});

test('continuation with node keyframe: video, tail, keyframe, anchor all attached; overflow truncated with log', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-kf-'));
  execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1:r=5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(outDir, 'prev2.mp4')], { stdio: 'ignore' });
  const canvas = { nodes: [
    node('a1', 'image', { title: '蓝衣少女定妆', prompt: '黑长直发，蓝衣金纹', content: JSON.stringify({ role: 'anchor' }), status: 'success', result: 'data:image/png;base64,ANCHOR1' }),
    node('a2', 'image', { title: '狐女定妆', prompt: '红衣白发狐耳', content: JSON.stringify({ role: 'anchor' }), status: 'success', result: 'data:image/png;base64,ANCHOR2' }),
    node('kf1', 'image', { title: '本镜关键帧', prompt: '屋顶对峙构图', status: 'success', result: 'data:image/png;base64,KEYFRAME' }),
    node('v1', 'video', { prompt: '第一段', status: 'success', result: '/api/outputs/prev2.mp4', content: JSON.stringify({ platform: 'dola' }) }),
    node('v2', 'video', { prompt: '用户原话：两人屋顶对峙，蓝衣在左', content: JSON.stringify({ platform: 'dola' }) }),
  ], edges: [{ id: 'e1', source: 'v1', target: 'v2' }, { id: 'e2', source: 'kf1', target: 'v2' }], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} };
  const store = makeStore(canvas);
  let sentBody = null;
  const fetchImpl = async (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url.includes('/v1/videos/generations')) { sentBody = body; return { ok: true, status: 202, text: async () => JSON.stringify({ id: 'task8', status: 'running' }) }; }
    if (url.includes('/v1/tasks/')) return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'task8', status: 'success', file: 'x.bin', model: 'Seedance 2.0 Fast', media_count: 1 }) };
    if (url.includes('/files/')) { const buf = Buffer.from('FAKE-VIDEO'); return { ok: true, status: 200, text: async () => '', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }; }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'unknown ' + url } }) };
  };
  const job = S.createJob(store, 'v2', null, null);
  const done = await S.executeJob(store, job.id, {
    fetchImpl, env: { DOLA_GATEWAY_URL: 'http://127.0.0.1:18080' }, accountGapMs: 0, sleep: async () => {}, outputsDir: outDir, pollMs: 1,
  });
  assert.equal(done.status, 'success', JSON.stringify(done));
  assert.ok(String(sentBody.ref_video_data_url || '').startsWith('data:video/mp4'), '附件1 上一段视频');
  assert.equal(sentBody.ref_image_data_urls.length, 3, '尾帧+关键帧+定妆共 3 张图（第二张定妆被上限截断）');
  assert.ok(sentBody.ref_image_data_urls[0].startsWith('data:image/jpeg'), '附件2 尾帧（节点有关键帧也不跳过尾帧抽取）');
  assert.equal(sentBody.ref_image_data_urls[1], 'data:image/png;base64,KEYFRAME', '附件3 本节点关键帧图');
  assert.equal(sentBody.ref_image_data_urls[2], 'data:image/png;base64,ANCHOR1', '附件4 角色定妆图');
  assert.ok(sentBody.prompt.includes('附件1：上一段视频'));
  assert.ok(sentBody.prompt.includes('附件2：上一段尾帧'));
  assert.ok(sentBody.prompt.includes('附件3：本镜关键帧'));
  assert.ok(sentBody.prompt.includes('附件4：角色定妆图'));
  assert.ok(sentBody.prompt.endsWith('用户原话：两人屋顶对峙，蓝衣在左'));
  const log = (done.attemptLog || []).find((l) => l.accountName === '附件截断');
  assert.ok(log && log.reason.includes('anchor'), '超上限截断在日志注明丢了哪张');
});


test('projects: create returns list+canvas in one trip; batch delete works', async () => {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-test-'));
  const port = 18777;
  const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: Object.assign({}, process.env, { PORT: String(port), DATA_DIR: dir, ACCESS_TOKEN: 'test-token' }), stdio: 'ignore' });
  const base = 'http://127.0.0.1:' + port;
  const h = { 'content-type': 'application/json', 'x-access-token': 'test-token' };
  try {
    for (let i = 0; i < 40; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch (e) {} await new Promise((r) => setTimeout(r, 200)); }
    const mk = async (name) => (await (await fetch(base + '/api/projects', { method: 'POST', headers: h, body: JSON.stringify({ name }) })).json());
    const a = await mk('项目A'); const b = await mk('项目B'); const c = await mk('项目C');
    assert.ok(Array.isArray(b.projects) && b.projects.length >= 2, '创建响应带全列表');
    assert.ok(b.canvas && Array.isArray(b.canvas.nodes), '创建响应带空画布');
    const del = await (await fetch(base + '/api/projects/delete-batch', { method: 'POST', headers: h, body: JSON.stringify({ ids: [a.project.id, c.project.id] }) })).json();
    assert.equal(del.deleted, 2);
    assert.ok(!del.projects.some((p) => p.id === a.project.id));
    assert.ok(del.projects.some((p) => p.id === b.project.id));
  } finally { child.kill(); }
});
