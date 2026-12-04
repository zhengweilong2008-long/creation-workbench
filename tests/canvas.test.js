// Canvas v2 单元测试：调度、脱敏、许愿校验、分镜聚合、id 权威、生成/降级/撤销全链（假 fetch）
process.env.ACCESS_TOKEN = 'test-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../server.js');

const NOW = Date.parse('2026-12-04T12:00:00Z');
const ENV = { DEEPSEEK_API_KEY: 'test-key', ZHIPU_API_KEY: 'test-key' };

function makeAccount(over) {
  return Object.assign({
    id: 'a1', name: '账号一', platform: 'deepseek', credentialKind: 'apiKey',
    credentialRef: 'DEEPSEEK_API_KEY', region: '', exitId: '', enabled: true,
    quotaRemaining: null, quotaResetAt: null, cooldownUntil: null,
    callCount: 0, successCount: 0, failureCount: 0, lastUsedAt: null, note: '',
  }, over || {});
}

function makeStore(canvasOver, accountsOver) {
  const canvas = Object.assign(S.seedCanvas(), canvasOver || {});
  const accounts = S.seedAccounts();
  if (accountsOver) Object.assign(accounts, accountsOver);
  return S.createMemoryStore({
    canvas, accounts, models: S.seedModels(), jobs: S.seedJobs(),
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
    makeAccount({ id: 'a_first', name: '先试的', callCount: 0 }),
    makeAccount({ id: 'a_second', name: '后备的', callCount: 1 }),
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
  const node = store.load('canvas', S.seedCanvas()).nodes.find((n) => n.id === 'n_seed_1');
  assert.equal(node.result, '第二号的结果');
  assert.equal(node.status, 'success');
});

test('executeJob: video degrade dreamina -> zhipu records degradedFrom', async () => {
  const store = makeStore();
  const canvas = store.load('canvas', S.seedCanvas());
  const video = canvas.nodes.find((n) => n.id === 'n_seed_3');
  video.content = JSON.stringify({ platform: 'dreamina' });
  video.prompt = '雨夜酒吧对峙';
  store.save('canvas', canvas);
  const job = S.createJob(store, 'n_seed_3');
  const done = await S.executeJob(store, job.id, fastOpts(fakeFetch()));
  assert.equal(done.status, 'success');
  assert.equal(done.degradedFrom, 'dreamina');
  assert.equal(done.result, 'https://example.com/v.mp4');
  const node = store.load('canvas', S.seedCanvas()).nodes.find((n) => n.id === 'n_seed_3');
  assert.match(JSON.parse(node.content).accountNotice, /降级/);
});

test('executeJob: pinned disabled account fails closed without rotation', async () => {
  const store = makeStore();
  const canvas = store.load('canvas', S.seedCanvas());
  canvas.nodes.push({
    id: 'n_acc', nodeType: 'account', title: '账号', position: { x: 0, y: 0 },
    size: { width: 300, height: 220 }, prompt: '',
    content: JSON.stringify({ accountId: 'a_seed_zhipu' }), status: 'idle', result: null, error: null,
  });
  canvas.edges.push({ id: 'e_acc', source: 'n_acc', target: 'n_seed_3' });
  store.save('canvas', canvas);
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
});

test('executeJob: GPU platform queues honestly', async () => {
  const store = makeStore();
  const canvas = store.load('canvas', S.seedCanvas());
  const img = canvas.nodes.find((n) => n.id === 'n_seed_2');
  img.content = JSON.stringify({ platform: 'kaggle' });
  img.prompt = '一张图';
  store.save('canvas', canvas);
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
  const before = store.load('canvas', S.seedCanvas());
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
  const canvas = store.load('canvas', S.seedCanvas());
  assert.equal(canvas.nodes.length, before.nodes.length + 2);
  const sb = canvas.nodes.find((n) => n.nodeType === 'storyboard' && n.title === '分镜一');
  assert.equal(JSON.parse(sb.content).description, '雨夜酒吧全景');
  const video = canvas.nodes.find((n) => n.title === '成片');
  assert.equal(video.result, 'https://example.com/v.mp4');
  assert.match(videoPrompt, /雨夜酒吧全景 台词：别走/);
  assert.ok(canvas.edges.some((e) => e.source === sb.id && e.target === video.id));

  S.undoWish(store, wish.id);
  const restored = store.load('canvas', S.seedCanvas());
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
  assert.equal(store.load('canvas', S.seedCanvas()).nodes.length, 4);
  const executed = await S.executeWish(store, wish.id, fastOpts(fetchImpl));
  assert.equal(executed.status, 'completed');
  assert.equal(store.load('canvas', S.seedCanvas()).nodes.length, 5);
});

// ---------------------------------------------------------------------------
// 鉴权
// ---------------------------------------------------------------------------
test('access token gate', () => {
  assert.equal(S.isAuthorized({ headers: { 'x-access-token': 'test-token' } }), true);
  assert.equal(S.isAuthorized({ headers: { 'x-access-token': 'wrong' } }), false);
  assert.equal(S.isAuthorized({ headers: {} }), false);
});
