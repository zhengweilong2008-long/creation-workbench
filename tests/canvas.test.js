// Canvas v2 单元测试：调度、脱敏、许愿校验、分镜聚合、id 权威、生成/降级/撤销全链（假 fetch）
process.env.ACCESS_TOKEN = 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../server.js');

const NOW = Date.parse('2026-12-04T12:00:00Z');
const ENV = { DEEPSEEK_API_KEY: 'test-key', ZHIPU_API_KEY: 'test-key', WORKBUDDY_API_KEY: 'test-key', WORKBUDDY_GATEWAY_URL: 'http://127.0.0.1:8788/v1' };

function makeAccount(over) {
  return Object.assign({
    id: 'a1', name: '账号一', platform: 'deepseek', credentialKind: 'apiKey',
    credentialRef: 'DEEPSEEK_API_KEY', region: '', exitId: '', enabled: true,
    quotaRemaining: null, quotaResetAt: null, cooldownUntil: null,
    callCount: 0, successCount: 0, failureCount: 0, lastUsedAt: null, note: '',
  }, over || {});
}

function makeStore(canvasOver, accountsOver, settingsOver) {
  const canvas = Object.assign(S.seedCanvas(), canvasOver || {});
  const accounts = S.seedAccounts();
  if (accountsOver) Object.assign(accounts, accountsOver);
  const models = S.seedModels();
  // 旧用例语义：规划走 DeepSeek 假 fetch；settingsOver 可传 planners 或旧 plannerPriority（自动迁移）
  models.agentSettings.planners = S.plannersFromPriority(['deepseek']);
  if (settingsOver) {
    const over = Object.assign({}, settingsOver);
    if (over.plannerPriority && !over.planners) over.planners = S.plannersFromPriority(over.plannerPriority);
    delete over.plannerPriority;
    Object.assign(models.agentSettings, over);
  }
  return S.createMemoryStore({
    canvas, accounts, models, jobs: S.seedJobs(),
  });
}

function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj) };
}

// 假供应商：按 URL 与请求体路由；plannerPlan 非空时，规划请求返回该方案
function fakeFetch(handlers) {
  const h = handlers || {};
  return async (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url.includes('/chat/completions')) {
      const prompt = body.messages && body.messages[0] && body.messages[0].content || '';
      if (prompt.includes('画布创作代理')) {
        if (prompt.includes('循环决策')) return jsonResponse(200, { choices: [{ message: { content: '{"done":true,"summary":"旧用例：单轮完成"}' } }] });
        if (h.planner) return h.planner(prompt);
        return jsonResponse(200, { choices: [{ message: { content: '{"actions":[]}' } }] });
      }
      if (h.chat) return h.chat(prompt, body);
      return jsonResponse(200, { choices: [{ message: { content: '生成结果文本' } }] });
    }
    if (url.includes('/images/generations')) {
      if (h.image) return h.image(body);
      return jsonResponse(200, { data: [{ url: 'https://example.com/img.png' }] });
    }
    if (url.includes('/videos/generations')) {
      if (h.videoSubmit) return h.videoSubmit(body);
      return jsonResponse(200, { id: 'task-1' });
    }
    if (url.includes('/async-result/')) {
      if (h.videoPoll) return h.videoPoll(url);
      return jsonResponse(200, { task_status: 'SUCCESS', video_result: [{ url: 'https://example.com/v.mp4' }] });
    }
    if (url.includes('/v1/tasks/')) {
      if (h.dolaTask) return h.dolaTask(url);
      return jsonResponse(200, { id: 't9', status: 'success', file: 'fake.bin', model: 'Seedance 2.0 Fast' });
    }
    if (url.includes('/files/')) {
      const buf = Buffer.from('FAKE-MEDIA-BYTES');
      return { ok: true, status: 200, text: async () => '', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    return jsonResponse(404, { error: { message: 'unknown url' } });
  };
}

const fastOpts = (fetchImpl) => ({ fetchImpl, sleep: async () => {}, pollMs: 1, deadlineMs: 60000, env: ENV, nowMs: NOW });

// ---------------------------------------------------------------------------
// 调度器选择
// ---------------------------------------------------------------------------
test('scheduler: region filter for region-bound platforms', () => {
  const accounts = [
    makeAccount({ id: 'a_jp', platform: 'doubao', region: 'JP' }),
    makeAccount({ id: 'a_us', platform: 'doubao', region: 'US' }),
    makeAccount({ id: 'a_none', platform: 'doubao', region: '' }),
  ];
  const picked = S.selectCandidates(accounts, { platform: 'doubao', rules: { rotation: 'leastUsed' }, nowMs: NOW });
  assert.deepEqual(picked.map((a) => a.id), ['a_jp']);
  const pickedDe = S.selectCandidates(accounts, { platform: 'doubao', region: 'DE', rules: { rotation: 'leastUsed' }, nowMs: NOW });
  assert.deepEqual(pickedDe.map((a) => a.id), []);
});

test('scheduler: quota filter (0 excluded, null included) and cooldown skip', () => {
  const accounts = [
    makeAccount({ id: 'a_zero', quotaRemaining: 0 }),
    makeAccount({ id: 'a_null', quotaRemaining: null }),
    makeAccount({ id: 'a_cool', cooldownUntil: new Date(NOW + 3600e3).toISOString() }),
    makeAccount({ id: 'a_off', enabled: false }),
    makeAccount({ id: 'a_other', platform: 'zhipu' }),
  ];
  const picked = S.selectCandidates(accounts, { platform: 'deepseek', rules: { rotation: 'leastUsed' }, nowMs: NOW });
  assert.deepEqual(picked.map((a) => a.id), ['a_null']);
});

test('scheduler: leastUsed order with id tiebreak; priority keeps insertion order; preferred first', () => {
  const accounts = [
    makeAccount({ id: 'a_b', callCount: 5 }),
    makeAccount({ id: 'a_a', callCount: 5 }),
    makeAccount({ id: 'a_c', callCount: 1 }),
  ];
  const least = S.selectCandidates(accounts, { platform: 'deepseek', rules: { rotation: 'leastUsed' }, nowMs: NOW });
  assert.deepEqual(least.map((a) => a.id), ['a_c', 'a_a', 'a_b']);
  const prio = S.selectCandidates(accounts, { platform: 'deepseek', rules: { rotation: 'priority' }, nowMs: NOW });
  assert.deepEqual(prio.map((a) => a.id), ['a_b', 'a_a', 'a_c']);
  const pref = S.selectCandidates(accounts, { platform: 'deepseek', rules: { rotation: 'leastUsed', preferredAccountId: 'a_b' }, nowMs: NOW });
  assert.equal(pref[0].id, 'a_b');
});

test('scheduler: roundRobin rotates by cursor', () => {
  const accounts = [makeAccount({ id: 'a1' }), makeAccount({ id: 'a2' }), makeAccount({ id: 'a3' })];
  const r0 = S.selectCandidates(accounts, { platform: 'deepseek', rules: { rotation: 'roundRobin' }, nowMs: NOW, rrCursor: 0 });
  const r1 = S.selectCandidates(accounts, { platform: 'deepseek', rules: { rotation: 'roundRobin' }, nowMs: NOW, rrCursor: 1 });
  assert.deepEqual(r0.map((a) => a.id), ['a1', 'a2', 'a3']);
  assert.deepEqual(r1.map((a) => a.id), ['a2', 'a3', 'a1']);
});

test('pinnedCheck: fail-closed cases', () => {
  assert.equal(S.pinnedCheck(null, 'zhipu', null, NOW).ok, false);
  assert.match(S.pinnedCheck(makeAccount({ enabled: false }), 'deepseek', null, NOW).reason, /已停用/);
  assert.match(S.pinnedCheck(makeAccount({ platform: 'zhipu' }), 'deepseek', null, NOW).reason, /平台不匹配/);
  assert.match(S.pinnedCheck(makeAccount({ quotaRemaining: 0 }), 'deepseek', null, NOW).reason, /额度已用完/);
  assert.match(S.pinnedCheck(makeAccount({ platform: 'doubao', region: 'US' }), 'doubao', null, NOW).reason, /地区不匹配/);
  assert.equal(S.pinnedCheck(makeAccount({}), 'deepseek', null, NOW).ok, true);
});

test('classifyError + cooldowns', () => {
  assert.equal(S.classifyError(new S.ProviderError('x', 429)), 'quota');
  assert.equal(S.classifyError(new S.ProviderError('Insufficient Balance', 402)), 'quota');
  assert.equal(S.classifyError(new S.ProviderError('x', 401)), 'auth');
  assert.equal(S.classifyError(new S.ProviderError('x', 503)), 'transient');
  assert.equal(S.classifyError(new S.ProviderError('content rejected', 400)), 'provider');
  const resetAt = new Date(NOW + 2 * 3600e3).toISOString();
  assert.equal(S.cooldownUntilFor('quota', { quotaResetAt: resetAt }, NOW), resetAt);
  assert.equal(S.cooldownUntilFor('quota', {}, NOW), new Date(NOW + 6 * 3600e3).toISOString());
  assert.equal(S.cooldownUntilFor('auth', {}, NOW), new Date(NOW + 24 * 3600e3).toISOString());
});

// ---------------------------------------------------------------------------
// 生成执行：额度冷却换号、降级、固定账号、缺密钥
// ---------------------------------------------------------------------------
test('executeJob: quota error cools down first account and succeeds on next', async () => {
  const accounts = [
    makeAccount({ id: 'a_first', name: '先试的', callCount: 0, platform: 'workbuddy', credentialRef: 'WORKBUDDY_API_KEY' }),
    makeAccount({ id: 'a_second', name: '后备的', callCount: 1, platform: 'workbuddy', credentialRef: 'WORKBUDDY_API_KEY' }),
  ];
  const store = makeStore(null, { accounts });
  let calls = 0;
  const fetchImpl = fakeFetch({
    chat: () => {
      calls++;
      return calls === 1
        ? jsonResponse(429, { error: { message: 'rate limit' } })
        : jsonResponse(200, { choices: [{ message: { content: '第二号的结果' } }] });
    },
  });
  const job = S.createJob(store, 'n_seed_1');
  const done = await S.executeJob(store, job.id, fastOpts(fetchImpl));
  assert.equal(done.status, 'success');
  assert.equal(done.attempts, 2);
  assert.deepEqual(done.accountIdsTried, ['a_first', 'a_second']);
  const after = store.load('accounts', S.seedAccounts()).accounts;
  const first = after.find((a) => a.id === 'a_first');
  assert.equal(first.quotaRemaining, 0);
  assert.ok(Date.parse(first.cooldownUntil) > NOW);
  assert.equal(first.failureCount, 1);
  const node = S.loadCanvasOf(store).nodes.find((n) => n.id === 'n_seed_1');
  assert.equal(node.result, '第二号的结果');
  assert.equal(node.status, 'success');
});

test('executeJob: video only Dola Seedance, dreamina platform runs Dola not zhipu', async () => {
  // 用户定：视频只走 Dola；节点写 dreamina 也强制 Dola（fakeFetch 的 Dola 网关路由返回成功）
  const store = makeStore();
  const canvas = S.loadCanvasOf(store);
  const video = canvas.nodes.find((n) => n.id === 'n_seed_3');
  video.content = JSON.stringify({ platform: 'dreamina' });
  video.prompt = '雨夜酒吧对峙';
  S.saveCanvasOf(store, null, canvas);
  const job = S.createJob(store, 'n_seed_3');
  const done = await S.executeJob(store, job.id, fastOpts(fakeFetch()));
  assert.equal(done.status, 'success');
  assert.equal(done.platform, 'dola');
  assert.ok(!done.degradedFrom);
  assert.match(done.result, /^\/api\/outputs\/dola-video_.*\.mp4$/);
});

test('executeJob: pinned disabled account fails closed without rotation', async () => {
  const store = makeStore();
  const canvas = S.loadCanvasOf(store);
  canvas.nodes.push({
    id: 'n_acc', nodeType: 'account', title: '账号', position: { x: 0, y: 0 },
    size: { width: 300, height: 220 }, prompt: '',
    content: JSON.stringify({ accountId: 'a_seed_zhipu' }), status: 'idle', result: null, error: null,
  });
  canvas.edges.push({ id: 'e_acc', source: 'n_acc', target: 'n_seed_3' });
  S.saveCanvasOf(store, null, canvas);
  const accountsData = store.load('accounts', S.seedAccounts());
  accountsData.accounts.find((a) => a.id === 'a_seed_zhipu').enabled = false;
  store.save('accounts', accountsData);
  const job = S.createJob(store, 'n_seed_3');
  const done = await S.executeJob(store, job.id, fastOpts(fakeFetch()));
  assert.equal(done.status, 'failed');
  assert.match(done.error, /指定账号不可用/);
  assert.equal(done.attempts, 0);
});

test('executeJob: missing key fails with clear reason', async () => {
  const store = makeStore();
  const job = S.createJob(store, 'n_seed_1');
  const done = await S.executeJob(store, job.id, { fetchImpl: fakeFetch(), sleep: async () => {}, env: {}, nowMs: NOW });
  assert.equal(done.status, 'failed');
  assert.match(done.error, /未配置密钥/);
  assert.match(done.error, /DEEPSEEK_API_KEY/);
  assert.match(done.error, /ZHIPU_API_KEY/);
  const node = S.loadCanvasOf(store).nodes.find((n) => n.id === 'n_seed_1');
  assert.equal(node.status, 'failed');
  assert.equal(node.result, null);
});

// 文本免费兜底：DeepSeek 失败/无钥匙 -> 智谱 glm-4-flash（按 URL 路由的假 fetch）
function textRouteFetch(deepseekReply, zhipuReply, seen) {
  return async (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (seen) seen.push({ url, model: body.model });
    if (url.includes('api.deepseek.com') || url.includes('127.0.0.1:8788')) return deepseekReply(body);
    if (url.includes('open.bigmodel.cn')) return zhipuReply(body);
    return jsonResponse(404, { error: { message: 'unknown url' } });
  };
}
const zhipuOk = () => jsonResponse(200, { choices: [{ message: { content: '智谱免费文本结果' } }] });

test('executeJob: text falls back to zhipu glm-4-flash when workbuddy deepseek fails', async () => {
  const store = makeStore();
  const seen = [];
  const fetchImpl = textRouteFetch(
    () => jsonResponse(402, { error: { message: 'Insufficient Balance' } }),
    zhipuOk,
    seen,
  );
  const job = S.createJob(store, 'n_seed_1');
  const done = await S.executeJob(store, job.id, fastOpts(fetchImpl));
  assert.equal(done.status, 'success');
  assert.equal(done.degradedFrom, 'workbuddy');
  assert.equal(done.result, '智谱免费文本结果');
  const zhipuCall = seen.find((s) => s.url.includes('open.bigmodel.cn'));
  assert.ok(zhipuCall, 'zhipu endpoint called');
  assert.equal(zhipuCall.model, 'glm-4-flash');
  const node = S.loadCanvasOf(store).nodes.find((n) => n.id === 'n_seed_1');
  assert.equal(node.result, '智谱免费文本结果');
  assert.equal(node.status, 'success');
});

test('executeJob: text uses zhipu free path when deepseek key missing but zhipu key set', async () => {
  const store = makeStore();
  const seen = [];
  const fetchImpl = textRouteFetch(
    () => jsonResponse(401, { error: { message: 'deepseek should not be called without key' } }),
    zhipuOk,
    seen,
  );
  const job = S.createJob(store, 'n_seed_1');
  const done = await S.executeJob(store, job.id, { fetchImpl, sleep: async () => {}, env: { ZHIPU_API_KEY: 'test-key' }, nowMs: NOW });
  assert.equal(done.status, 'success');
  assert.equal(done.result, '智谱免费文本结果');
  assert.ok(!seen.some((s) => s.url.includes('api.deepseek.com')), 'deepseek not called without key');
});

test('executeJob: text fails honestly when deepseek and zhipu both fail', async () => {
  const store = makeStore();
  const fetchImpl = textRouteFetch(
    () => jsonResponse(402, { error: { message: 'Insufficient Balance' } }),
    () => jsonResponse(500, { error: { message: 'zhipu down' } }),
  );
  const job = S.createJob(store, 'n_seed_1');
  const done = await S.executeJob(store, job.id, fastOpts(fetchImpl));
  assert.equal(done.status, 'failed');
  assert.match(done.error, /文本路由链全部失败/);
  assert.match(done.error, /zhipu：/);
  const node = S.loadCanvasOf(store).nodes.find((n) => n.id === 'n_seed_1');
  assert.equal(node.status, 'failed');
  assert.equal(node.result, null);
});

test('executeJob: pinned workbuddy account failure does not degrade to zhipu (fail-closed)', async () => {
  const store = makeStore();
  const canvas = S.loadCanvasOf(store);
  canvas.nodes.push({
    id: 'n_acc_ds', nodeType: 'account', title: '账号', position: { x: 0, y: 0 },
    size: { width: 300, height: 220 }, prompt: '',
    content: JSON.stringify({ accountId: 'a_seed_workbuddy' }), status: 'idle', result: null, error: null,
  });
  canvas.edges.push({ id: 'e_acc_ds', source: 'n_acc_ds', target: 'n_seed_1' });
  S.saveCanvasOf(store, null, canvas);
  const seen = [];
  const fetchImpl = textRouteFetch(
    () => jsonResponse(402, { error: { message: 'Insufficient Balance' } }),
    zhipuOk,
    seen,
  );
  const job = S.createJob(store, 'n_seed_1');
  const done = await S.executeJob(store, job.id, fastOpts(fetchImpl));
  assert.equal(done.status, 'failed');
  assert.match(done.error, /指定账号调用失败/);
  assert.ok(!seen.some((s) => s.url.includes('open.bigmodel.cn')), 'zhipu not called for pinned failure');
});

test('executeJob: GPU platform queues honestly', async () => {
  const store = makeStore();
  const canvas = S.loadCanvasOf(store);
  const img = canvas.nodes.find((n) => n.id === 'n_seed_2');
  img.content = JSON.stringify({ platform: 'kaggle' });
  img.prompt = '一张图';
  S.saveCanvasOf(store, null, canvas);
  const job = S.createJob(store, 'n_seed_2');
  const done = await S.executeJob(store, job.id, fastOpts(fakeFetch()));
  assert.equal(done.status, 'queued');
  assert.match(done.reason, /GPU 后端待接入/);
});

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------
test('masking: list never contains secrets; hasCredential from env', () => {
  const account = makeAccount({ credential: 'RAW-SECRET', apiKey: 'RAW2' });
  const masked = S.maskAccount(account, { DEEPSEEK_API_KEY: 'x' });
  assert.equal(masked.credential, undefined);
  assert.equal(masked.apiKey, undefined);
  assert.equal(masked.hasCredential, true);
  assert.equal(S.maskAccount(account, {}).hasCredential, false);
  const model = S.maskModel({ id: 'm1', provider: 'deepseek', credentialRef: 'DEEPSEEK_API_KEY', apiKey: 'RAW' }, {});
  assert.equal(model.apiKey, undefined);
  assert.equal(model.hasCredential, false);
});

test('account update: blank credentialRef keeps old; clearCredential clears', () => {
  const existing = makeAccount({ credentialRef: 'OLD_ENV' });
  const kept = S.sanitizeAccountInput({ credentialRef: '' }, existing);
  assert.equal(kept.credentialRef, 'OLD_ENV');
  const cleared = S.sanitizeAccountInput({ clearCredential: true }, existing);
  assert.equal(cleared.credentialRef, '');
  const replaced = S.sanitizeAccountInput({ credentialRef: 'NEW_ENV' }, existing);
  assert.equal(replaced.credentialRef, 'NEW_ENV');
});

// ---------------------------------------------------------------------------
// 上游聚合 / id 权威 / 拓扑
// ---------------------------------------------------------------------------
test('upstreamText: storyboard description+台词, compress, text result||prompt', () => {
  const canvas = {
    nodes: [
      { id: 'sb', nodeType: 'storyboard', prompt: '', result: null, content: JSON.stringify({ shotNumber: 1, description: '女主坐在吧台边', dialogue: '你走吧', durationSeconds: 5 }) },
      { id: 'cp', nodeType: 'compress', prompt: '', result: null, content: JSON.stringify({ compressedText: '压缩后' }) },
      { id: 'tx', nodeType: 'text', prompt: '原提示词', result: '生成结果', content: '{}' },
      { id: 'v', nodeType: 'video', prompt: '', result: null, content: '{}' },
    ],
    edges: [
      { id: 'e1', source: 'sb', target: 'v' },
      { id: 'e2', source: 'cp', target: 'v' },
      { id: 'e3', source: 'tx', target: 'v' },
    ],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const text = S.upstreamText(canvas, 'v');
  assert.match(text, /女主坐在吧台边 台词：你走吧/);
  assert.match(text, /压缩后/);
  assert.match(text, /生成结果/);
  assert.equal(S.upstreamStoryboardDuration(canvas, 'v'), 5);
});

test('id authority: tmp ids replaced uniquely, edges remapped, stable on resave', () => {
  const input = {
    nodes: [
      { id: 'tmp_a', nodeType: 'text', title: 'A', position: { x: 0, y: 0 }, prompt: 'p' },
      { id: 'tmp_b', nodeType: 'video', title: 'B', position: { x: 10, y: 0 } },
      { id: 'tmp_a', nodeType: 'text', title: 'dup', position: { x: 0, y: 0 } },
    ],
    edges: [{ id: 'tmp_e', source: 'tmp_a', target: 'tmp_b' }, { id: 'tmp_e2', source: 'tmp_a', target: 'ghost' }],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
  };
  const { canvas, idMap, droppedEdges } = S.sanitizeCanvas(input, { counters: {} });
  const ids = canvas.nodes.map((n) => n.id);
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.every((id) => id.startsWith('n_')));
  assert.equal(canvas.edges.length, 1);
  assert.equal(droppedEdges, 1);
  assert.equal(canvas.edges[0].source, idMap.tmp_a);
  const again = S.sanitizeCanvas(S.publicCanvas(canvas), canvas);
  assert.deepEqual(again.canvas.nodes.map((n) => n.id), ids);
});

test('topoOrder: diamond order and cycle detection', () => {
  const edges = [
    { source: 'a', target: 'b' }, { source: 'a', target: 'c' },
    { source: 'b', target: 'd' }, { source: 'c', target: 'd' },
  ];
  const { order, cycle } = S.topoOrder(['a', 'b', 'c', 'd'], edges);
  assert.equal(order[0], 'a');
  assert.equal(order[3], 'd');
  assert.deepEqual(cycle, []);
  const cyc = S.topoOrder(['x', 'y'], [{ source: 'x', target: 'y' }, { source: 'y', target: 'x' }]);
  assert.deepEqual(cyc.cycle.sort(), ['x', 'y']);
});

// ---------------------------------------------------------------------------
// 许愿：校验、提示词、执行、撤销
// ---------------------------------------------------------------------------
test('validatePlan: bad refs dropped with reasons; ref chain valid', () => {
  const canvas = S.seedCanvas();
  const { actions, dropped } = S.validatePlan([
    { type: 'createNode', nodeType: 'storyboard', title: '分镜', ref: 'sb1', storyboard: { shotNumber: 1, description: '画面', dialogue: '台词', durationSeconds: 5 } },
    { type: 'createNode', nodeType: 'video', title: '视频', ref: 'v1' },
    { type: 'connectNodes', sourceRef: 'sb1', targetRef: 'v1' },
    { type: 'connectNodes', sourceRef: 'sb1', targetRef: 'sb1' },
    { type: 'setNodePrompt', nodeRef: 'ghost', prompt: 'x' },
    { type: 'triggerGeneration', nodeRef: 'sb1' },
    { type: 'triggerGeneration', nodeRef: 'v1' },
    { type: 'flyToMoon' },
  ], canvas);
  assert.equal(actions.length, 4);
  assert.equal(dropped.length, 4);
  assert.ok(dropped.some((d) => /连到自己/.test(d.reason)));
  assert.ok(dropped.some((d) => /不存在的节点/.test(d.reason)));
  assert.ok(dropped.some((d) => /不支持生成/.test(d.reason)));
  assert.ok(dropped.some((d) => /未知动作/.test(d.reason)));
});

test('planning prompt carries defaultFrameCount and systemPrompt; parser handles fences', () => {
  const prompt = S.buildPlanningPrompt(S.seedCanvas(), '做个视频', { defaultFrameCount: 6, systemPrompt: '多用近景' }, [], []);
  assert.match(prompt, /默认分镜帧数：6/);
  assert.match(prompt, /多用近景/);
  assert.match(prompt, /n_seed_1/);
  const parsed = S.parsePlanText('```json\n{"actions":[{"type":"createNode"}]}\n```');
  assert.equal(parsed.length, 1);
  assert.throws(() => S.parsePlanText('没有 json'), /未返回可解析/);
});

test('wish end-to-end: plan -> execute -> storyboard feeds video -> undo restores', async () => {
  const store = makeStore();
  const before = S.loadCanvasOf(store);
  const plan = {
    actions: [
      { type: 'createNode', nodeType: 'storyboard', title: '分镜一', ref: 'sb1', storyboard: { shotNumber: 1, description: '雨夜酒吧全景', dialogue: '别走', durationSeconds: 5, groupId: 'g1' } },
      { type: 'createNode', nodeType: 'video', title: '成片', ref: 'v1' },
      { type: 'connectNodes', sourceRef: 'sb1', targetRef: 'v1' },
      { type: 'triggerGeneration', nodeRef: 'v1' },
    ],
  };
  let videoPrompt = '';
  const fetchImpl = fakeFetch({
    planner: () => jsonResponse(200, { choices: [{ message: { content: JSON.stringify(plan) } }] }),
    videoSubmit: (body) => { videoPrompt = body.prompt; return jsonResponse(200, { id: 't9' }); },
  });
  const wish = S.createWish(store, '做一个分镜转视频', 'auto');
  const done = await S.planWish(store, wish.id, fastOpts(fetchImpl));
  assert.equal(done.status, 'completed');
  const canvas = S.loadCanvasOf(store);
  assert.equal(canvas.nodes.length, before.nodes.length + 2);
  const sb = canvas.nodes.find((n) => n.nodeType === 'storyboard' && n.title === '分镜一');
  assert.equal(JSON.parse(sb.content).description, '雨夜酒吧全景');
  const video = canvas.nodes.find((n) => n.title === '成片');
  assert.match(video.result, /^\/api\/outputs\/dola-video_.*\.mp4$/);
  assert.match(videoPrompt, /雨夜酒吧全景 台词：别走/);
  assert.ok(canvas.edges.some((e) => e.source === sb.id && e.target === video.id));

  S.undoWish(store, wish.id);
  const restored = S.loadCanvasOf(store);
  assert.equal(restored.nodes.length, before.nodes.length);
  assert.equal(restored.edges.length, before.edges.length);
});

test('wish confirm mode waits, then executes on confirm path', async () => {
  const store = makeStore();
  const plan = { actions: [{ type: 'createNode', nodeType: 'text', title: '新文本', ref: 't1', prompt: '写一句台词' }] };
  const fetchImpl = fakeFetch({
    planner: () => jsonResponse(200, { choices: [{ message: { content: JSON.stringify(plan) } }] }),
  });
  const wish = S.createWish(store, '加个文本节点', 'confirm');
  const planned = await S.planWish(store, wish.id, fastOpts(fetchImpl));
  assert.equal(planned.status, 'awaitingConfirm');
  assert.equal(S.loadCanvasOf(store).nodes.length, 4);
  const executed = await S.executeWish(store, wish.id, fastOpts(fetchImpl));
  assert.equal(executed.status, 'completed');
  assert.equal(S.loadCanvasOf(store).nodes.length, 5);
});

// ---------------------------------------------------------------------------
// 许愿大脑：Muse 直连桥 / Muse API / 聊天直达 / 新动作
// ---------------------------------------------------------------------------
test('bridge: planWish waits in awaitingPlan; pending context complete; bridge plan executes', async () => {
  const store = makeStore(null, null, { plannerPriority: ['muse-bridge', 'deepseek'], bridgeTimeoutSec: 120 });
  const wish = S.createWish(store, '加一个文本节点并生成', 'auto');
  const waiting = await S.planWish(store, wish.id, { fetchImpl: fakeFetch(), env: ENV, nowMs: NOW });
  assert.equal(waiting.status, 'awaitingPlan');
  assert.equal(waiting.plannerStage, 'muse-bridge');
  assert.equal(Date.parse(waiting.planDeadline), NOW + 120 * 1000);
  assert.ok(waiting.plannerLog.some((l) => l.planner === 'muse-bridge' && l.event === 'awaiting'));

  const ctx = S.buildPendingContext(store, waiting);
  assert.equal(ctx.wish.text, '加一个文本节点并生成');
  assert.ok(ctx.canvas.nodes.some((n) => n.id === 'n_seed_1'));
  assert.ok(ctx.canvas.edges.length >= 3);
  assert.ok(ctx.accounts.some((a) => a.id === 'a_seed_zhipu'));
  assert.ok(ctx.models.some((m) => m.provider === 'deepseek'));
  assert.equal(ctx.settings.defaultFrameCount, 6);
  assert.match(ctx.actionVocabulary, /deleteNode/);
  assert.match(ctx.actionVocabulary, /autoLayout/);
  assert.match(ctx.planningPrompt, /加一个文本节点并生成/);
  assert.ok(!JSON.stringify(ctx).includes('test-key')); // 上下文不带密钥

  const done = await S.submitBridgePlan(store, wish.id, [
    { type: 'createNode', nodeType: 'text', title: '桥建的文本', ref: 't1', prompt: '写一句台词' },
    { type: 'triggerGeneration', nodeRef: 't1' },
  ], fastOpts(fakeFetch()));
  assert.equal(done.status, 'completed');
  assert.equal(done.plannerUsed, 'Muse 直连');
  assert.ok(done.plannerLog.some((l) => l.planner === 'muse-bridge' && l.event === 'planned'));
  const node = S.loadCanvasOf(store).nodes.find((n) => n.title === '桥建的文本');
  assert.equal(node.result, '生成结果文本');
  await assert.rejects(() => S.submitBridgePlan(store, wish.id, [], fastOpts(fakeFetch())), /不在等待/);
  assert.throws(() => S.failBridgeWish(store, wish.id, '迟到的失败报告', fastOpts(fakeFetch())), /不能再标记规划失败/);
  assert.equal(store.load('jobs', { wishes: [] }).wishes.find((w) => w.id === wish.id).status, 'completed');
});

test('wish routing: 新建意图补 createProject、点名已有项目补 switchProject、已有项目动作不重复补', () => {
  const store = makeStore(null, null, {});
  const projects = S.loadProjects(store).projects;
  const first = projects[0];
  const other = { id: 'p_other', name: '雨夜打斗', createdAt: '', updatedAt: '', cover: null };
  const data = S.loadProjects(store); data.projects.push(other); store.save('projects', data);
  const base = [{ type: 'createNode', nodeType: 'text', title: 'x', prompt: 'y' }];
  const w1 = { text: '新建一个画布叫雪夜，做一张图', projectId: first.id };
  const r1 = S.ensureProjectRouting(store, w1, base.slice());
  assert.equal(r1[0].type, 'createProject');
  assert.equal(r1[0].name, '雪夜');
  const w2 = { text: '在雨夜打斗里加一个文本节点', projectId: first.id };
  const r2 = S.ensureProjectRouting(store, w2, base.slice());
  assert.equal(r2[0].type, 'switchProject');
  assert.equal(r2[0].projectId, 'p_other');
  const w3 = { text: '新建项目做图', projectId: first.id };
  const r3 = S.ensureProjectRouting(store, w3, [{ type: 'createProject', name: '已有' }].concat(base));
  assert.equal(r3.filter((a) => a.type === 'createProject').length, 1);
  const w4 = { text: '把标题改一下', projectId: first.id };
  assert.deepEqual(S.ensureProjectRouting(store, w4, base.slice()), base);
});

test('bridge: timeout falls back to deepseek with log trail', async () => {
  const store = makeStore(null, null, { plannerPriority: ['muse-bridge', 'muse-api', 'deepseek'], bridgeTimeoutSec: 30 });
  const wish = S.createWish(store, '加个文本节点', 'confirm');
  await S.planWish(store, wish.id, { fetchImpl: fakeFetch(), env: ENV, nowMs: NOW });
  // 未超时：检查不动它
  assert.equal(await S.checkBridgeTimeouts(store, { fetchImpl: fakeFetch(), env: ENV, nowMs: NOW + 1000 }), 0);
  const plan = { actions: [{ type: 'createNode', nodeType: 'text', title: '兜底建的', ref: 't1', prompt: 'x' }] };
  const fetchImpl = fakeFetch({
    planner: () => jsonResponse(200, { choices: [{ message: { content: JSON.stringify(plan) } }] }),
  });
  const advanced = await S.checkBridgeTimeouts(store, { fetchImpl, env: ENV, nowMs: NOW + 31000 });
  assert.equal(advanced, 1);
  const after = store.load('jobs', S.seedJobs()).wishes.find((w) => w.id === wish.id);
  assert.equal(after.status, 'awaitingConfirm');
  assert.equal(after.plannerUsed, 'DeepSeek');
  assert.ok(after.plannerLog.some((l) => l.event === 'timeout'));
  assert.ok(after.plannerLog.some((l) => l.planner === 'muse-api' && l.event === 'skipped'));
  assert.ok(after.plannerLog.some((l) => l.planner === 'deepseek' && l.event === 'planned'));
});

test('planner priority order: muse-api skipped when unconfigured; deepseek-first never waits', async () => {
  const plan = { actions: [{ type: 'createNode', nodeType: 'text', title: '顺序节点', ref: 't1', prompt: 'x' }] };
  const fetchImpl = fakeFetch({
    planner: () => jsonResponse(200, { choices: [{ message: { content: JSON.stringify(plan) } }] }),
  });
  const store1 = makeStore(null, null, { plannerPriority: ['muse-api', 'deepseek'] });
  const w1 = S.createWish(store1, '加节点', 'confirm');
  const done1 = await S.planWish(store1, w1.id, { fetchImpl, env: ENV, nowMs: NOW });
  assert.equal(done1.plannerUsed, 'DeepSeek');
  assert.deepEqual(done1.plannerLog.map((l) => l.planner + ':' + l.event), ['muse-api:skipped', 'deepseek:planned']);

  const store2 = makeStore(null, null, { plannerPriority: ['deepseek', 'muse-bridge'] });
  const w2 = S.createWish(store2, '加节点', 'confirm');
  const done2 = await S.planWish(store2, w2.id, { fetchImpl, env: ENV, nowMs: NOW });
  assert.equal(done2.status, 'awaitingConfirm'); // 没有进入 awaitingPlan
  assert.equal(done2.plannerUsed, 'DeepSeek');
  assert.ok(!done2.plannerLog.some((l) => l.event === 'awaiting'));
});

test('muse-api planner: configured env routes to muse-spark chat completions', async () => {
  const store = makeStore(null, null, { plannerPriority: ['muse-api', 'deepseek'] });
  const plan = { actions: [{ type: 'createNode', nodeType: 'text', title: 'API 建的', ref: 't1', prompt: 'x' }] };
  let seenUrl = '';
  let seenModel = '';
  const fetchImpl = async (url, options) => {
    seenUrl = url;
    seenModel = JSON.parse(options.body).model;
    return jsonResponse(200, { choices: [{ message: { content: JSON.stringify(plan) } }] });
  };
  const wish = S.createWish(store, '加节点', 'confirm');
  const done = await S.planWish(store, wish.id, { fetchImpl, env: { MUSE_API_BASE: 'http://localhost:18610/v1', MUSE_API_KEY: 'k' }, nowMs: NOW });
  assert.equal(done.plannerUsed, 'Muse 账号 API');
  assert.equal(seenUrl, 'http://localhost:18610/v1/chat/completions');
  assert.equal(seenModel, 'muse-spark');
});

test('chat-direct plan: createWishFromPlan executes with plannerUsed muse-chat', async () => {
  const store = makeStore();
  const done = await S.createWishFromPlan(store, '把分镜1改名', 'auto', [
    { type: 'setNodeTitle', nodeId: 'n_seed_4', title: '开场分镜' },
  ], fastOpts(fakeFetch()));
  assert.equal(done.status, 'completed');
  assert.equal(done.plannerUsed, 'Muse（聊天直达）');
  assert.ok(done.plannerLog.some((l) => l.event === 'direct'));
  const node = S.loadCanvasOf(store).nodes.find((n) => n.id === 'n_seed_4');
  assert.equal(node.title, '开场分镜');
});

test('deleteNode + deleteEdge execute; undo restores node and edges', async () => {
  const store = makeStore();
  const before = S.loadCanvasOf(store);
  const done = await S.createWishFromPlan(store, '删掉生参考图节点和分镜连线', 'auto', [
    { type: 'deleteEdge', edgeId: 'e_seed_3' },
    { type: 'deleteNode', nodeId: 'n_seed_2' },
    { type: 'setNodeTitle', nodeId: 'n_seed_2', title: '不该生效' },
  ], fastOpts(fakeFetch()));
  assert.equal(done.status, 'completed');
  const canvas = S.loadCanvasOf(store);
  assert.ok(!canvas.nodes.some((n) => n.id === 'n_seed_2'));
  assert.ok(!canvas.edges.some((e) => e.source === 'n_seed_2' || e.target === 'n_seed_2'));
  assert.ok(!canvas.edges.some((e) => e.id === 'e_seed_3'));
  assert.equal(canvas.edges.length, 0); // e_seed_1/e_seed_2 随节点删除，e_seed_3 被显式删
  assert.ok(done.results.some((r) => r.actionType === 'setNodeTitle' && r.outcome === 'skipped')); // 删后引用被校验丢弃

  S.undoWish(store, done.id);
  const restored = S.loadCanvasOf(store);
  assert.equal(restored.nodes.length, before.nodes.length);
  assert.equal(restored.edges.length, before.edges.length);
  assert.ok(restored.nodes.some((n) => n.id === 'n_seed_2'));
  assert.ok(restored.edges.some((e) => e.id === 'e_seed_3'));
});

test('autoLayout: layered positions with zero overlap, undo restores', async () => {
  const store = makeStore();
  const canvas = S.loadCanvasOf(store);
  canvas.nodes.forEach((n) => { n.position = { x: 100, y: 100 }; }); // 全部叠在一起
  S.saveCanvasOf(store, null, canvas);
  const done = await S.createWishFromPlan(store, '整理画布', 'auto', [
    { type: 'autoLayout' },
  ], fastOpts(fakeFetch()));
  assert.equal(done.status, 'completed');
  const after = S.loadCanvasOf(store);
  const rects = after.nodes.map((n) => ({ id: n.id, x1: n.position.x, y1: n.position.y, x2: n.position.x + n.size.width, y2: n.position.y + n.size.height }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      const overlap = a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
      assert.equal(overlap, false, a.id + ' 与 ' + b.id + ' 重叠');
    }
  }
  // 分层：上游文本节点在视频节点左侧
  const text = after.nodes.find((n) => n.id === 'n_seed_1');
  const video = after.nodes.find((n) => n.id === 'n_seed_3');
  assert.ok(text.position.x < video.position.x);
  S.undoWish(store, done.id);
  const restored = S.loadCanvasOf(store);
  assert.ok(restored.nodes.every((n) => n.position.x === 100 && n.position.y === 100));
});

test('settings sanitize: legacy plannerPriority migrates to planners; bridgeTimeoutSec clamped', () => {
  const s = S.sanitizeAgentSettings({ plannerPriority: ['deepseek', 'bogus', 'deepseek', 'muse-bridge'], bridgeTimeoutSec: 99999 }, null);
  assert.deepEqual(s.planners.map((p) => p.id), ['deepseek', 'muse-bridge', 'surething', 'workbuddy', 'subq', 'kado', 'muse-api', 'zhipu-glm', 'openai', 'claude', 'gemini']);
  assert.deepEqual(s.planners.filter((p) => p.enabled).map((p) => p.id), ['deepseek', 'muse-bridge']);
  assert.equal(s.plannerPriority, undefined);
  assert.equal(s.bridgeTimeoutSec, 3600);
  const s2 = S.sanitizeAgentSettings({ plannerPriority: [] }, null);
  assert.deepEqual(s2.planners.map((p) => p.id), ['muse-bridge', 'muse-api', 'zhipu-glm', 'deepseek', 'surething', 'workbuddy', 'subq', 'kado', 'openai', 'claude', 'gemini']);
  assert.deepEqual(s2.planners.filter((p) => p.enabled).map((p) => p.id), ['muse-bridge', 'muse-api', 'zhipu-glm', 'deepseek']);
  assert.equal(s2.bridgeTimeoutSec, 120);
  // 已存旧设置（只有 plannerPriority）读时迁移
  const s3 = S.sanitizeAgentSettings(null, { plannerPriority: ['deepseek'] });
  assert.deepEqual(s3.planners.filter((p) => p.enabled).map((p) => p.id), ['deepseek']);
  // 种子：十一项预置，强脑力链 Muse 直连→SureThing→WorkBuddy→SubQ→Kado→Muse 账号→智谱→DeepSeek 官方，均启用
  const seed = S.seedModels().agentSettings.planners;
  assert.equal(seed.length, 11);
  assert.deepEqual(seed.filter((p) => p.enabled).map((p) => p.id), ['surething', 'workbuddy', 'subq', 'kado', 'muse-api', 'zhipu-glm', 'deepseek', 'muse-bridge']);
  const st = seed.find((p) => p.id === 'surething');
  assert.equal(st.model, 'claude-sonnet-5-5');
  assert.ok(st.baseUrl.endsWith('/surething/v1'));
  assert.equal(seed.find((p) => p.id === 'subq').model, 'subq-savant-1.4');
  assert.ok(seed.find((p) => p.id === 'kado').baseUrl.endsWith('/kado/v1'));
  assert.ok(seed.findIndex((p) => p.id === 'zhipu-glm') < seed.findIndex((p) => p.id === 'deepseek'));
});

// ---------------------------------------------------------------------------
// 可配置大脑列表：自定义 API / 自动切换 / 全失败 / 校验 / 脱敏 / 连通测试
// ---------------------------------------------------------------------------
const PLAN_ONE = { actions: [{ type: 'createNode', nodeType: 'text', title: '大脑建的', ref: 't1', prompt: 'x' }] };
const planReply = () => jsonResponse(200, { choices: [{ message: { content: JSON.stringify(PLAN_ONE) } }] });

test('planners: custom api planner routes to its baseUrl/model with bearer key', async () => {
  const store = makeStore(null, null, {
    planners: [{ id: 'custom1', kind: 'api', label: '自定义大脑', baseUrl: 'http://mock.local/v1', model: 'mock-model', credentialRef: 'CUSTOM_KEY', enabled: true }],
  });
  let seenUrl = '';
  let seenModel = '';
  let seenAuth = '';
  const fetchImpl = async (url, options) => {
    seenUrl = url;
    seenModel = JSON.parse(options.body).model;
    seenAuth = options.headers.Authorization;
    return planReply();
  };
  const wish = S.createWish(store, '加节点', 'confirm');
  const done = await S.planWish(store, wish.id, { fetchImpl, env: { CUSTOM_KEY: 'ck-123' }, nowMs: NOW });
  assert.equal(done.plannerUsed, '自定义大脑');
  assert.equal(done.plannerStage, 'custom1');
  assert.equal(seenUrl, 'http://mock.local/v1/chat/completions');
  assert.equal(seenModel, 'mock-model');
  assert.equal(seenAuth, 'Bearer ck-123');
});

test('planners: first api 500 / parse failure switches to next planner', async () => {
  const store = makeStore(null, null, {
    planners: [
      { id: 'bad500', kind: 'api', label: '坏大脑', baseUrl: 'http://bad.local/v1', model: 'm1', credentialRef: 'K1', enabled: true },
      { id: 'garbled', kind: 'api', label: '乱码大脑', baseUrl: 'http://garbled.local/v1', model: 'm2', credentialRef: 'K2', enabled: true },
      { id: 'good', kind: 'api', label: '好大脑', baseUrl: 'http://good.local/v1', model: 'm3', credentialRef: 'K3', enabled: true },
    ],
  });
  const fetchImpl = async (url) => {
    if (url.includes('bad.local')) return jsonResponse(500, { error: { message: 'boom' } });
    if (url.includes('garbled.local')) return jsonResponse(200, { choices: [{ message: { content: '不是 JSON' } }] });
    return planReply();
  };
  const wish = S.createWish(store, '加节点', 'confirm');
  const done = await S.planWish(store, wish.id, { fetchImpl, env: { K1: 'a', K2: 'b', K3: 'c' }, nowMs: NOW });
  assert.equal(done.status, 'awaitingConfirm');
  assert.equal(done.plannerUsed, '好大脑');
  assert.deepEqual(done.plannerLog.map((l) => l.planner + ':' + l.event), ['bad500:failed', 'garbled:failed', 'good:planned']);
  assert.deepEqual(done.plannerLog.map((l) => l.label), ['坏大脑', '乱码大脑', '好大脑']);
});

test('planners: all fail -> wish failed with complete log trail', async () => {
  const store = makeStore(null, null, {
    planners: [
      { id: 'bad500', kind: 'api', label: '坏大脑', baseUrl: 'http://bad.local/v1', model: 'm1', credentialRef: 'K1', enabled: true },
      { id: 'nokey', kind: 'api', label: '无密钥大脑', baseUrl: 'http://nokey.local/v1', model: 'm2', credentialRef: 'MISSING_KEY', enabled: true },
      { id: 'off', kind: 'api', label: '停用大脑', baseUrl: 'http://off.local/v1', model: 'm3', credentialRef: 'K3', enabled: false },
    ],
  });
  const fetchImpl = async () => jsonResponse(503, { error: { message: 'down' } });
  const wish = S.createWish(store, '加节点', 'confirm');
  const done = await S.planWish(store, wish.id, { fetchImpl, env: { K1: 'a', K3: 'c' }, nowMs: NOW });
  assert.equal(done.status, 'failed');
  assert.match(done.error, /所有大脑都失败了/);
  assert.match(done.error, /坏大脑/);
  assert.match(done.error, /无密钥大脑/);
  assert.deepEqual(done.plannerLog.map((l) => l.planner + ':' + l.event), ['bad500:failed', 'nokey:skipped']);
  assert.equal(done.plannerUsed, null);
});

test('planners: save validation rejects invalid items', () => {
  assert.throws(() => S.sanitizeAgentSettings({ planners: [{ id: 'x', kind: 'api', label: 'X', baseUrl: 'ftp://bad', model: 'm', credentialRef: 'K', enabled: true }] }, null), /baseUrl/);
  assert.throws(() => S.sanitizeAgentSettings({ planners: [{ id: 'x', kind: 'api', label: 'X', baseUrl: 'not a url', model: 'm', credentialRef: 'K', enabled: true }] }, null), /baseUrl/);
  assert.throws(() => S.sanitizeAgentSettings({ planners: [{ id: 'x', kind: 'api', label: 'X', baseUrl: 'https://ok.local/v1', model: '', credentialRef: 'K', enabled: true }] }, null), /model/);
  assert.throws(() => S.sanitizeAgentSettings({ planners: [{ id: 'x', kind: 'magic', label: 'X', enabled: true }] }, null), /kind/);
  assert.throws(() => S.sanitizeAgentSettings({
    planners: [
      { id: 'dup', kind: 'api', label: 'A', baseUrl: 'https://a.local/v1', model: 'm', credentialRef: 'K', enabled: true },
      { id: 'dup', kind: 'api', label: 'B', baseUrl: 'https://b.local/v1', model: 'm', credentialRef: 'K', enabled: true },
    ],
  }, null), /重复/);
  assert.throws(() => S.sanitizeAgentSettings({ planners: [{ id: 'x', kind: 'api', label: 'X', baseUrl: 'https://ok.local/v1', model: 'm', credentialRef: 'bad ref!', enabled: true }] }, null), /credentialRef/);
  // 合法保存：bridge 项的 baseUrl/model 被清空
  const ok = S.sanitizeAgentSettings({ planners: [{ id: 'b1', kind: 'bridge', label: '我的直连', baseUrl: 'https://x.local', model: 'm', credentialRef: 'K', enabled: true }] }, null);
  assert.equal(ok.planners[0].baseUrl, '');
  assert.equal(ok.planners[0].model, '');
});

test('planners: public settings carry hasCredential only, never secret values', () => {
  const pub = S.publicAgentSettings(S.seedModels().agentSettings, { DEEPSEEK_API_KEY: 'SECRET-VALUE-1', MUSE_API_KEY: 'SECRET-VALUE-2' });
  const text = JSON.stringify(pub);
  assert.ok(!text.includes('SECRET-VALUE-1'));
  assert.ok(!text.includes('SECRET-VALUE-2'));
  const byId = {};
  for (const p of pub.planners) byId[p.id] = p;
  assert.equal(byId.deepseek.hasCredential, true);
  assert.equal(byId.deepseek.credentialRef, 'DEEPSEEK_API_KEY');
  assert.equal(byId['muse-api'].hasCredential, true);
  assert.equal(byId.openai.hasCredential, false);
  assert.equal(byId['muse-bridge'].hasCredential, false);
  assert.equal(byId.claude.baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(byId.gemini.model, 'gemini-2.5-flash');
});

test('planners: test endpoint logic ok / fail sanitized / bridge', async () => {
  const store = makeStore(null, null, {
    planners: [
      { id: 'b1', kind: 'bridge', label: '直连', baseUrl: '', model: '', credentialRef: '', enabled: true },
      { id: 'a1', kind: 'api', label: 'API 大脑', baseUrl: 'http://mock.local/v1', model: 'm', credentialRef: 'TK', enabled: true },
    ],
  });
  const bridge = await S.testPlanner(store, 'b1', { env: {} });
  assert.equal(bridge.ok, true);
  assert.equal(bridge.kind, 'bridge');
  let seenBody = null;
  const okFetch = async (url, options) => { seenBody = JSON.parse(options.body); return jsonResponse(200, { choices: [{ message: { content: 'pong' } }] }); };
  const ok = await S.testPlanner(store, 'a1', { fetchImpl: okFetch, env: { TK: 'tk-secret' } });
  assert.equal(ok.ok, true);
  assert.equal(typeof ok.latencyMs, 'number');
  assert.equal(seenBody.max_tokens, 8);
  const failFetch = async () => jsonResponse(500, { error: { code: 'server_error', message: 'internal detail tk-secret should not leak' } });
  const fail = await S.testPlanner(store, 'a1', { fetchImpl: failFetch, env: { TK: 'tk-secret' } });
  assert.equal(fail.ok, false);
  assert.match(fail.error, /HTTP 500/);
  assert.ok(!fail.error.includes('tk-secret'));
  assert.ok(!fail.error.includes('should not leak'));
  const noKey = await S.testPlanner(store, 'a1', { fetchImpl: okFetch, env: {} });
  assert.equal(noKey.ok, false);
  assert.match(noKey.error, /TK/);
  await assert.rejects(() => S.testPlanner(store, 'ghost', { env: {} }), /大脑不存在/);
});

// ---------------------------------------------------------------------------
// 鉴权
// ---------------------------------------------------------------------------
test('access token gate', () => {
  assert.equal(S.isAuthorized({ headers: { 'x-access-token': 'test-token' } }), true);
  assert.equal(S.isAuthorized({ headers: { 'x-access-token': 'wrong' } }), false);
  assert.equal(S.isAuthorized({ headers: {} }), false);
});

test('refineDolaPrompt: 无密钥时原样返回；带参考图不优化；有密钥时用文本模型改写', async () => {
  const noKey = await S.refineDolaPrompt('image', { prompt: '一个女孩在雨里' }, { env: {} });
  assert.equal(noKey, '一个女孩在雨里');
  const withRef = await S.refineDolaPrompt('video', { prompt: '她回头看镜头', referenceImage: 'data:image/png;base64,xx' }, { env: { ZHIPU_API_KEY: 'k' } });
  assert.equal(withRef, '她回头看镜头');
  const plan = { prompt: '一个女孩在雨里' };
  const fakeFetch = async (url, init) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: '雨夜街头，一名黑长直发年轻女子撑伞回望镜头，霓虹倒影，电影感光影' } }] }),
  });
  const refined = await S.refineDolaPrompt('image', plan, { env: { ZHIPU_API_KEY: 'k' }, fetchImpl: fakeFetch });
  assert.match(refined, /雨夜街头/);
  assert.equal(plan.originalPrompt, '一个女孩在雨里');
  const failFetch = async () => { throw new Error('net down'); };
  const fallback = await S.refineDolaPrompt('image', { prompt: '原提示词保留' }, { env: { ZHIPU_API_KEY: 'k' }, fetchImpl: failFetch });
  assert.equal(fallback, '原提示词保留');
});

test('settings backfill: strong-brain planners inserted in preset order only when configured', () => {
  const existing = { planners: [
    { id: 'muse-bridge', kind: 'bridge', label: 'Muse 直连', baseUrl: '', model: '', credentialRef: '', enabled: true },
    { id: 'workbuddy', kind: 'api', label: 'WorkBuddy DeepSeek（免费）', baseUrl: 'http://wb.test', model: 'deepseek-v4.1-flash', credentialRef: 'WORKBUDDY_API_KEY', enabled: true },
    { id: 'zhipu-glm', kind: 'api', label: '智谱 GLM（免费）', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', credentialRef: 'ZHIPU_API_KEY', enabled: true },
  ] };
  // 未配置密钥：不补
  delete process.env.SURETHING_API_KEY; delete process.env.SUBQ_API_KEY; delete process.env.KADO_API_KEY;
  const s1 = S.sanitizeAgentSettings(null, JSON.parse(JSON.stringify(existing)));
  assert.deepEqual(s1.planners.map((p) => p.id), ['muse-bridge', 'workbuddy', 'zhipu-glm']);
  // 已配置：按预置顺序补入且启用
  process.env.SURETHING_API_KEY = 'test-key'; process.env.SUBQ_API_KEY = 'test-key'; process.env.KADO_API_KEY = 'test-key';
  try {
    const s2 = S.sanitizeAgentSettings(null, JSON.parse(JSON.stringify(existing)));
    assert.deepEqual(s2.planners.map((p) => p.id), ['surething', 'muse-bridge', 'workbuddy', 'subq', 'kado', 'zhipu-glm']);
    assert.ok(s2.planners.find((p) => p.id === 'surething').enabled);
  } finally {
    delete process.env.SURETHING_API_KEY; delete process.env.SUBQ_API_KEY; delete process.env.KADO_API_KEY;
  }
});
