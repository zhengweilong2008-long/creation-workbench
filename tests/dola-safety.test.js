// Dola 额度安全与统一调度：幂等去重 / 重试上限 / kill-switch / 额度预检与账本 /
// 连续链划分 / 锚点包注入 / 多账号并行派发 / 结果回传保护 / 启动恢复 / 智谱额度恢复
// 全部用 mock 网关验证，禁止真实 Dola 生成。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../server.js');

const ENV = { DOLA_GATEWAY_URL: 'http://gw.test' };

function node(id, nodeType, over) {
  return Object.assign({
    id, nodeType, title: id, position: { x: 0, y: 0 },
    size: { width: 264, height: 148 }, prompt: '', content: '{}',
    status: 'idle', result: null, error: null,
  }, over || {});
}

function dolaAccount(id, over) {
  return Object.assign({
    id, name: id, platform: 'dola', credentialKind: 'apiKey', credentialRef: 'DOLA_GATEWAY_URL',
    region: 'DE', exitId: '', enabled: true, quotaRemaining: null, quotaResetAt: null, cooldownUntil: null,
    callCount: 0, successCount: 0, failureCount: 0, lastUsedAt: null, note: '',
  }, over || {});
}

function makeStore(canvasOver, accountsList) {
  const canvas = Object.assign({
    nodes: [], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  }, canvasOver || {});
  const accounts = S.seedAccounts();
  if (accountsList) accounts.accounts = accountsList;
  return S.createMemoryStore({
    canvas, accounts, models: S.seedModels(), jobs: S.seedJobs(), assets: S.seedAssets(),
  });
}

function tmpOutputs() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cw-dola-safe-'));
}

// 假 Dola 网关：记录提交、并发峰值、会话键；可配置失败模式
function fakeGateway(opts) {
  const o = opts || {};
  const state = { submits: [], active: 0, maxActive: 0, pollFails: 0 };
  const fetchImpl = async (url, options) => {
    const u = String(url);
    if (u.includes('/v1/images/generations') || u.includes('/v1/videos/generations')) {
      const body = JSON.parse(options.body || '{}');
      state.submits.push(body);
      if (o.submitNetworkError) throw new Error('socket hang up');
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      const taskId = 'task-' + state.submits.length;
      setTimeout(() => { state.active -= 1; }, o.taskMs === undefined ? 40 : o.taskMs);
      return { ok: true, status: 202, text: async () => JSON.stringify({ id: taskId }) };
    }
    if (u.includes('/v1/tasks/')) {
      if (o.pollFailOnce && state.pollFails < 1) { state.pollFails += 1; throw new Error('ECONNRESET'); }
      if (o.taskFail) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'fail', error: o.taskFail }) };
      }
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ status: 'success', file: 'img.png', model: 'Seedream 5.0 Pro', media_count: 4, session: 'chat-1' }),
      };
    }
    if (u.includes('/files/')) {
      const buf = Buffer.from('89504e470d0a1a0a', 'hex');
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    if (u.includes('/chat/completions')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '改写后的提示词内容' } }] }) };
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: 'unknown' }) };
  };
  return { fetchImpl, state };
}

const fastOpts = (fetchImpl, extra) => Object.assign({
  fetchImpl, env: ENV, outputsDir: tmpOutputs(), pollMs: 5, accountGapMs: 0, deadlineMs: 60000,
}, extra || {});

test('幂等：同节点同提示词重复 createJob 返回同一任务，不新建', () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [dolaAccount('d1')]);
  const j1 = S.createJob(store, 'i1', null, null, { manual: true });
  const j2 = S.createJob(store, 'i1', null, null, { manual: true });
  assert.equal(j2.id, j1.id);
  assert.equal(j2._deduped, true);
  assert.equal(store.load('jobs', S.seedJobs()).jobs.length, 1);
});

test('幂等：成功后 30 分钟内同提示词手动生成直接返回原结果', async () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [dolaAccount('d1')]);
  const gw = fakeGateway();
  const j1 = S.createJob(store, 'i1', null, null, { manual: true });
  const done = await S.executeJob(store, j1.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'success');
  const j2 = S.createJob(store, 'i1', null, null, { manual: true });
  assert.equal(j2.id, j1.id);
  assert.equal(j2._dedupedSuccess, true);
  assert.equal(gw.state.submits.length, 1, '没有第二次提交');
});

test('失败重试复用同一任务 id 且上限 2 次，超限明确报错', async () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [dolaAccount('d1')]);
  const gw = fakeGateway({ taskFail: 'dola-content-refused' });
  const j1 = S.createJob(store, 'i1', null, null, { manual: true });
  let done = await S.executeJob(store, j1.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'failed');
  const j2 = S.createJob(store, 'i1', null, null, { manual: true });
  assert.equal(j2.id, j1.id, '复用同一任务 id');
  assert.equal(j2.retryCount, 1);
  done = await S.executeJob(store, j2.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'failed');
  const j3 = S.createJob(store, 'i1', null, null, { manual: true });
  assert.equal(j3.retryCount, 2);
  done = await S.executeJob(store, j3.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'failed');
  assert.throws(() => S.createJob(store, 'i1', null, null, { manual: true }), /已停止自动重试/);
  assert.equal(gw.state.submits.length, 3, '初次+2 次重试，共 3 次提交');
});

test('kill-switch：DOLA_DISABLED 时 executeJob 直接失败且零提交', async () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [dolaAccount('d1')]);
  const gw = fakeGateway();
  const job = S.createJob(store, 'i1', null, null, { manual: true });
  const done = await S.executeJob(store, job.id, fastOpts(gw.fetchImpl, { env: { DOLA_GATEWAY_URL: 'http://gw.test', DOLA_DISABLED: '1' } }));
  assert.equal(done.status, 'failed');
  assert.match(done.error, /kill-switch/);
  assert.equal(gw.state.submits.length, 0);
});

test('额度预检：账本到顶拦截不提交；成功按实际张数记账', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const full = dolaAccount('d1', { dolaQuota: { date: today, imageUsed: 15, videoUsed: 0 } });
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [full]);
  const gw = fakeGateway();
  const job = S.createJob(store, 'i1', null, null, { manual: true });
  const done = await S.executeJob(store, job.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'failed');
  assert.match(done.error, /额度已达上限/);
  assert.equal(gw.state.submits.length, 0, '预检拦截，零提交');

  const store2 = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [dolaAccount('d1')]);
  const gw2 = fakeGateway();
  const job2 = S.createJob(store2, 'i1', null, null, { manual: true });
  const done2 = await S.executeJob(store2, job2.id, fastOpts(gw2.fetchImpl));
  assert.equal(done2.status, 'success');
  assert.equal(done2.quotaUnits, 4, '按网关 media_count 记实际消耗');
  assert.equal(done2.modelLabel, 'Seedream 5.0 Pro');
  const acc = store2.load('accounts', S.seedAccounts()).accounts.find((a) => a.id === 'd1');
  assert.equal(acc.dolaQuota.imageUsed, 4);
  const cnode = S.loadCanvasOf(store2, done2.projectId).nodes.find((n) => n.id === 'i1');
  assert.equal(S.parseContent(cnode).modelUsed, 'Seedream 5.0 Pro', '节点记录实际模型');
});

test('提交结果未知（网络断开）不换号重提', async () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] },
    [dolaAccount('d1'), dolaAccount('d2')]);
  const gw = fakeGateway({ submitNetworkError: true });
  const job = S.createJob(store, 'i1', null, null, { manual: true });
  const done = await S.executeJob(store, job.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'failed');
  assert.match(done.error, /提交结果未知/);
  assert.equal(gw.state.submits.length, 1, '只提交一次，没有换第二个账号重提');
});

test('轮询瞬时失败不判失败、不重提', async () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [dolaAccount('d1')]);
  const gw = fakeGateway({ pollFailOnce: true });
  const job = S.createJob(store, 'i1', null, null, { manual: true });
  const done = await S.executeJob(store, job.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'success');
  assert.equal(gw.state.submits.length, 1);
});

test('连续链划分：同组分镜同链、独立分镜异链、视频继承分镜链', () => {
  const canvas = {
    nodes: [
      node('sb1', 'storyboard', { content: '{"groupId":"sceneA"}' }),
      node('sb2', 'storyboard', { content: '{"groupId":"sceneA"}' }),
      node('sb3', 'storyboard', { content: '{"groupId":"sceneB"}' }),
      node('v1', 'video'),
      node('i9', 'image'),
    ],
    edges: [{ id: 'e1', source: 'sb1', target: 'v1' }],
    groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const byId = Object.fromEntries(canvas.nodes.map((n) => [n.id, n]));
  assert.equal(S.chainKeyForNode(canvas, byId.sb1), S.chainKeyForNode(canvas, byId.sb2));
  assert.notEqual(S.chainKeyForNode(canvas, byId.sb1), S.chainKeyForNode(canvas, byId.sb3));
  assert.equal(S.chainKeyForNode(canvas, byId.v1), S.chainKeyForNode(canvas, byId.sb1));
  assert.equal(S.chainKeyForNode(canvas, byId.i9), 'node:i9');
});

test('多账号并行：两条链并行派发、会话键按链区分、链钉住账号', async () => {
  const canvas = {
    nodes: [
      node('sb1', 'storyboard', { content: '{"groupId":"sceneA","description":"雨夜屋顶"}' }),
      node('sb2', 'storyboard', { content: '{"groupId":"sceneB","description":"白天街道"}' }),
      node('i1', 'image', { prompt: '屋顶对峙', content: '{"platform":"dola"}' }),
      node('i2', 'image', { prompt: '街道行人', content: '{"platform":"dola"}' }),
    ],
    edges: [
      { id: 'e1', source: 'sb1', target: 'i1' },
      { id: 'e2', source: 'sb2', target: 'i2' },
    ],
    groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas, [dolaAccount('d1'), dolaAccount('d2')]);
  const gw = fakeGateway({ taskMs: 60 });
  const j1 = S.createJob(store, 'i1', null, null, { manual: true });
  const j2 = S.createJob(store, 'i2', null, null, { manual: true });
  assert.notEqual(j1.chainKey, j2.chainKey);
  const [done1, done2] = await Promise.all([
    S.executeJob(store, j1.id, fastOpts(gw.fetchImpl)),
    S.executeJob(store, j2.id, fastOpts(gw.fetchImpl)),
  ]);
  assert.equal(done1.status, 'success');
  assert.equal(done2.status, 'success');
  assert.equal(gw.state.submits.length, 2);
  const keys = gw.state.submits.map((b) => b.session_key).sort();
  assert.notEqual(keys[0], keys[1], '不同链不同 Dola 会话');
  assert.ok(keys[0].includes('sb:sceneA') || keys[1].includes('sb:sceneA'));
  assert.ok(gw.state.submits.every((b) => b.idempotency_key), '提交带幂等键');
  assert.ok(gw.state.submits.every((b) => b.model === 'seedream-auto'), '未明确选模型时提交 auto，跟随 Dola 当前选择');
  const pid = done1.projectId;
  assert.ok(S.getChainPin(store, pid, j1.chainKey), '链 A 已钉账号');
  assert.ok(S.getChainPin(store, pid, j2.chainKey), '链 B 已钉账号');
});

test('锚点包注入：风格/设定进提示词、无自带参考图时用角色锚点图', async () => {
  const canvas = {
    nodes: [
      node('style1', 'text', { title: '风格锁定', prompt: '3D国漫半写实，瓷白皮肤', content: '{"role":"style"}' }),
      node('ref1', 'upload', { title: '角色定妆图', result: 'https://example.com/ref.png', content: '{"role":"anchor","mediaType":"image"}' }),
      node('i1', 'image', { prompt: '蓝衣女子拔剑', content: '{"platform":"dola"}' }),
    ],
    edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas, [dolaAccount('d1')]);
  const gw = fakeGateway();
  const job = S.createJob(store, 'i1', null, null, { manual: true });
  const done = await S.executeJob(store, job.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'success');
  const body = gw.state.submits[0];
  assert.match(body.prompt, /锚点包/);
  assert.match(body.prompt, /3D国漫半写实/);
  assert.ok(body.ref_image_url || body.ref_image_data_url, '锚点角色图作为参考图提交');
  assert.ok(done.anchorPack && done.anchorPack.refNodeIds.includes('ref1'));
});

test('结果回传保护：过期全量保存不覆盖服务端已写回的结果', async () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [dolaAccount('d1')]);
  const gw = fakeGateway();
  const job = S.createJob(store, 'i1', null, null, { manual: true });
  const done = await S.executeJob(store, job.id, fastOpts(gw.fetchImpl));
  assert.equal(done.status, 'success');
  const pid = done.projectId;
  const existing = S.loadCanvasOf(store, pid);
  const result = existing.nodes[0].result;
  assert.ok(result);
  // 模拟前端过期保存：节点 status idle、无 result
  const stale = JSON.parse(JSON.stringify(existing));
  stale.nodes[0].status = 'idle';
  stale.nodes[0].result = null;
  const { canvas } = S.sanitizeCanvas(stale, existing);
  assert.equal(canvas.nodes[0].result, result, '结果保留');
  assert.equal(canvas.nodes[0].status, 'success');
  assert.equal(S.parseContent(canvas.nodes[0]).modelUsed, 'Seedream 5.0 Pro');
});

test('孤儿结果：节点已删时成功结果写 orphan 日志不静默丢', async () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: '一只猫', content: '{"platform":"dola"}' })] }, [dolaAccount('d1')]);
  const job = S.createJob(store, 'i1', null, null, { manual: true });
  const plan = S.planGeneration(store, S.loadCanvasOf(store, job.projectId).nodes[0], 'image', job.projectId);
  // 删节点
  const canvas = S.loadCanvasOf(store, job.projectId);
  canvas.nodes = [];
  S.saveCanvasOf(store, job.projectId, canvas);
  const done = S.succeedJob(store, job, plan, '/api/outputs/x.png', 'd1', {});
  assert.equal(done.status, 'success');
  assert.equal(done.orphanResult, '/api/outputs/x.png');
  assert.ok(done.attemptLog.some((a) => a.outcome === 'orphan-result'));
});

test('启动恢复：running 任务标失败、节点置失败', () => {
  const store = makeStore({ nodes: [node('i1', 'image', { prompt: 'x', status: 'running' })] }, [dolaAccount('d1')]);
  const job = S.createJob(store, 'i1', null, null, { manual: true });
  S.updateJob(store, job.id, { status: 'running' });
  const n = S.recoverInterruptedJobs(store);
  assert.equal(n, 1);
  const after = store.load('jobs', S.seedJobs()).jobs.find((j) => j.id === job.id);
  assert.equal(after.status, 'failed');
  assert.match(after.error, /服务重启/);
  const cnode = S.loadCanvasOf(store, job.projectId).nodes[0];
  assert.equal(cnode.status, 'failed');
});

test('智谱额度恢复：quota 卡 0 且冷却已过期的账号重新可用', () => {
  const now = Date.now();
  const acc = {
    id: 'z1', name: 'z', platform: 'zhipu', enabled: true, region: '',
    quotaRemaining: 0, quotaResetAt: null,
    cooldownUntil: new Date(now - 1000).toISOString(),
    callCount: 0, successCount: 0, failureCount: 0,
  };
  assert.equal(S.quotaExhausted(acc, now), false, '冷却过期视为已恢复');
  assert.equal(S.accountUsable(acc, 'zhipu', null, now), true);
  const manualZero = Object.assign({}, acc, { cooldownUntil: null });
  assert.equal(S.quotaExhausted(manualZero, now), true, '手动设 0 无冷却仍排除');
  const future = Object.assign({}, acc, { quotaResetAt: new Date(now + 3600000).toISOString(), cooldownUntil: null });
  assert.equal(S.quotaExhausted(future, now), true, '未到重置时间仍耗尽');
});

test('上传校验：HEIC 明确报错、jpg 别名放行', () => {
  assert.throws(
    () => S.saveDataUrlUpload({ dataUrl: 'data:image/heic;base64,' + Buffer.from('x').toString('base64') }, { outputsDir: tmpOutputs() }),
    /HEIC/,
  );
  const ok = S.saveDataUrlUpload({ dataUrl: 'data:image/jpg;base64,' + Buffer.from('jpeg-bytes').toString('base64') }, { outputsDir: tmpOutputs() });
  assert.equal(ok.mediaType, 'image');
});

test('失败只重跑失败段：许愿波次中一条链失败不影响另一条链', async () => {
  const canvas = {
    nodes: [
      node('i1', 'image', { prompt: '会失败的图', content: '{"platform":"dola"}' }),
      node('i2', 'image', { prompt: '会成功的图', content: '{"platform":"dola"}' }),
    ],
    edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas, [dolaAccount('d1'), dolaAccount('d2')]);
  const gw = fakeGateway();
  const origFetch = gw.fetchImpl;
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/v1/images/generations')) {
      const body = JSON.parse(options.body || '{}');
      if ((body.prompt || '').includes('会失败')) {
        gw.state.submits.push(body);
        return { ok: true, status: 202, text: async () => JSON.stringify({ id: 'task-fail' }) };
      }
    }
    if (String(url).includes('/v1/tasks/task-fail')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'fail', error: 'dola-content-refused' }) };
    }
    return origFetch(url, options);
  };
  const wish = S.createWish(store, '两张图', 'auto', null);
  S.acceptPlan(store, wish.id, [
    { type: 'triggerGeneration', nodeId: 'i1' },
    { type: 'triggerGeneration', nodeId: 'i2' },
  ], 'test');
  const done = await S.executeWish(store, wish.id, fastOpts(fetchImpl));
  const byTarget = Object.fromEntries(done.results.filter((r) => r.actionType === 'triggerGeneration').map((r) => [r.targetNodeId, r.outcome]));
  assert.equal(byTarget.i1, 'failed');
  assert.equal(byTarget.i2, 'success', '另一条链不受影响');
});

test('运行全部：已有成功结果的段不重跑，只派未完成段', async () => {
  const canvas = {
    nodes: [
      node('i1', 'image', { prompt: '已完成的图', content: '{"platform":"dola"}', status: 'success', result: '/api/outputs/done.png' }),
      node('i2', 'image', { prompt: '待生成的图', content: '{"platform":"dola"}' }),
    ],
    edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  const store = makeStore(canvas, [dolaAccount('d1')]);
  const gw = fakeGateway();
  const started = S.dispatchProject(store, null, fastOpts(gw.fetchImpl));
  assert.equal(started.length, 1, '只派 1 个未完成段');
  // 等 setImmediate 派发的任务跑完
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(gw.state.submits.length, 1);
  assert.match(gw.state.submits[0].prompt, /待生成的图/);
});
