// 许愿循环自主：多轮快照决策 / 看图验收不过只重做该节点 / 上限停下问用户 / 回答后恢复
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../server.js');

const ENV = { WORKBUDDY_GATEWAY_URL: 'http://wb.test', WORKBUDDY_API_KEY: 'wbk', ZHIPU_API_KEY: 'zk', ANT_LING_API_KEY: 'ak' };
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-loop-out-'));

function makeStore(settingsOver) {
  const models = S.seedModels();
  models.agentSettings.planners = [{ id: 'workbuddy', kind: 'api', label: 'WorkBuddy DeepSeek（免费）', baseUrl: 'http://wb.test', model: 'deepseek-v4.1-flash', credentialRef: 'WORKBUDDY_API_KEY', enabled: true }];
  if (settingsOver) models.agentSettings = Object.assign({}, models.agentSettings, settingsOver);
  return S.createMemoryStore({
    canvas: { nodes: [], edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {} },
    accounts: S.seedAccounts(), models, jobs: S.seedJobs(), assets: S.seedAssets(),
  });
}

function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj), headers: { get: () => 'application/json' } };
}
function chatReply(content) {
  return jsonResponse(200, { choices: [{ message: { content } }] });
}

// scenario: { qa: [verdict...], decisions: [decision...] }
function mockFetch(scenario, counters) {
  return async (url, init) => {
    const u = String(url);
    if (u.includes('wb.test/chat/completions')) {
      const body = JSON.parse(init.body);
      const content = body.messages[0].content;
      if (Array.isArray(content)) { // 看图验收
        counters.qa++;
        const v = scenario.qa[Math.min(counters.qa - 1, scenario.qa.length - 1)];
        return chatReply(JSON.stringify(v));
      }
      if (String(content).includes('循环决策')) {
        counters.decision++;
        const d = scenario.decisions[Math.min(counters.decision - 1, scenario.decisions.length - 1)];
        return chatReply(JSON.stringify(d));
      }
      // 初始规划
      return chatReply(JSON.stringify({ actions: [
        { type: 'createNode', nodeType: 'image', ref: 'img1', title: '橘猫图', prompt: '橘猫坐在窗台上，无文字', platform: 'zhipu' },
        { type: 'triggerGeneration', nodeRef: 'img1' },
      ] }));
    }
    if (u.includes('/images/generations')) {
      counters.image++;
      return jsonResponse(200, { data: [{ url: 'http://img.test/a.png' }] });
    }
    if (u === 'http://img.test/a.png') {
      const buf = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    return jsonResponse(404, { error: { message: 'unknown url ' + u } });
  };
}

function opts(fetchImpl) {
  return { fetchImpl, env: ENV, sleep: async () => {}, pollMs: 1, deadlineMs: 60000, accountGapMs: 0, outputsDir: OUT };
}

test('wish loop: QA fail asks user (no auto-regen), answer regenerates only that node', async () => {
  const store = makeStore();
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = mockFetch({
    qa: [
      { pass: false, issues: ['画面出现了文字'], fixPrompt: '橘猫坐在窗台上看雨，画面干净无任何文字' },
      { pass: true, issues: [], fixPrompt: '' },
    ],
    decisions: [{ done: true, summary: '图已验收通过' }],
  }, counters);
  const wish = S.createWish(store, '做一张橘猫图', 'auto', null);
  const paused = await S.planWish(store, wish.id, opts(fetchImpl));
  assert.equal(paused.status, 'needsUser', '验收不过停下问用户，不自动烧额度重生');
  assert.equal(counters.image, 1, '问用户前只生成了原图 1 次');
  assert.ok(String(paused.question).includes('画面出现了文字'));
  assert.ok(paused.pendingQaRetry && paused.pendingQaRetry.fixPrompt.includes('无任何文字'));
  const data = store.load('jobs', S.seedJobs());
  const w = data.wishes.find((x) => x.id === wish.id);
  w.userAnswers = (w.userAnswers || []).concat(['重生']);
  w.question = null; w.status = 'executing';
  store.save('jobs', data);
  const done = await S.executeWish(store, wish.id, Object.assign(opts(fetchImpl), { resume: true }));
  assert.equal(done.status, 'completed');
  assert.equal(counters.image, 2, '用户发话后才重生，共 2 次生成');
  assert.equal(counters.qa, 2, '验收+复验共 2 次');
  const node = S.loadCanvasOf(store).nodes.find((n) => n.nodeType === 'image');
  assert.equal(node.prompt, '橘猫坐在窗台上看雨，画面干净无任何文字');
  assert.equal(node.status, 'success');
  assert.ok(String(node.result).startsWith('/api/outputs/'), '智谱产物落盘 outputs');
  const results = done.results;
  assert.ok(results.some((r) => r.actionType === 'qa' && r.outcome === 'failed'));
  assert.ok(results.some((r) => r.actionType === 'qa-retry' && r.outcome === 'success'));
  assert.ok(results.some((r) => r.actionType === 'loop-done'));
});

test('wish loop: askUser pauses, answer resumes to done', async () => {
  const store = makeStore();
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = mockFetch({
    qa: [{ pass: true, issues: [], fixPrompt: '' }],
    decisions: [{ askUser: '要横屏还是竖屏？' }, { done: true, summary: '按用户回复完成' }],
  }, counters);
  const wish = S.createWish(store, '做一张橘猫图', 'auto', null);
  const paused = await S.planWish(store, wish.id, opts(fetchImpl));
  assert.equal(paused.status, 'needsUser');
  assert.equal(paused.question, '要横屏还是竖屏？');
  const data = store.load('jobs', S.seedJobs());
  const w = data.wishes.find((x) => x.id === wish.id);
  w.userAnswers = (w.userAnswers || []).concat(['横屏']);
  w.question = null; w.status = 'executing';
  store.save('jobs', data);
  const done = await S.executeWish(store, wish.id, Object.assign(opts(fetchImpl), { resume: true }));
  assert.equal(done.status, 'completed');
});

test('wish loop: round cap stops and asks user', async () => {  const store = makeStore({ maxWishRounds: 1, maxWishGenerations: 8 });
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = mockFetch({
    qa: [{ pass: true, issues: [], fixPrompt: '' }],
    decisions: [{ actions: [{ type: 'createNode', nodeType: 'text', ref: 't1', title: '补充文本', prompt: '再补一段' }] }],
  }, counters);
  const wish = S.createWish(store, '做一张橘猫图并配文', 'auto', null);
  const done = await S.planWish(store, wish.id, opts(fetchImpl));
  assert.equal(done.status, 'needsUser');
  assert.ok(String(done.question).includes('上限'));
});

test('storyboard-only wish: media generation triggers stripped, storyboard kept', () => {
  const actions = [
    { type: 'createNode', nodeType: 'storyboard', ref: 'sb1', title: '分镜1' },
    { type: 'createNode', nodeType: 'image', ref: 'img1', title: '图1' },
    { type: 'triggerGeneration', nodeRef: 'sb1' },
    { type: 'triggerGeneration', nodeRef: 'img1' },
  ];
  const r = S.stripStoryboardGeneration({ text: '帮我把这个剧本拆成分镜' }, actions, { nodes: [] });
  assert.equal(r.actions.filter((a) => a.type === 'triggerGeneration').length, 1);
  assert.equal(r.actions.find((a) => a.type === 'triggerGeneration').nodeRef, 'sb1');
  assert.equal(r.dropped.length, 1);
  const r2 = S.stripStoryboardGeneration({ text: '拆成分镜并生成视频成片' }, actions, { nodes: [] });
  assert.equal(r2.actions.filter((a) => a.type === 'triggerGeneration').length, 2, '明确说生成时不剥');
});

test('chainDownstream: storyboard completion does not auto-generate downstream image without pipeline chain', async () => {
  const store = makeStore();
  const canvas = {
    nodes: [
      { id: 'sb1', nodeType: 'storyboard', title: '分镜1', prompt: '', content: '{"shotNumber":1,"description":"雨夜","durationSeconds":5}', position: { x: 0, y: 0 }, size: { width: 264, height: 148 }, status: 'success', result: '分镜文本', error: null },
      { id: 'img1', nodeType: 'image', title: '图1', prompt: '雨夜', content: '{"platform":"zhipu"}', position: { x: 300, y: 0 }, size: { width: 264, height: 148 }, status: 'idle', result: null, error: null },
    ],
    edges: [{ id: 'e1', source: 'sb1', target: 'img1' }],
    groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  S.saveCanvasOf(store, null, canvas);
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = mockFetch({ qa: [{ pass: true }], decisions: [{ done: true }] }, counters);
  const chained = S.chainDownstream(store, { id: 'j_sb', nodeId: 'sb1', projectId: null, chainId: null }, null, opts(fetchImpl));
  assert.deepEqual(chained, [], '分镜完成不自动生成下游图');
  assert.equal(counters.image, 0);
  const chained2 = S.chainDownstream(store, { id: 'j_sb2', nodeId: 'sb1', projectId: null, chainId: 'root:sb1' }, null, opts(fetchImpl));
  assert.equal(chained2.length, 1, '显式流水线（运行全部）才接力生成');
});

test('storyboard-only wish end-to-end: downstream image stays ungenerated until explicit run', async () => {
  const store = makeStore();
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('wb.test/chat/completions')) {
      const body = JSON.parse(init.body);
      const content = body.messages[0].content;
      if (Array.isArray(content)) return chatReply(JSON.stringify({ pass: true, issues: [], fixPrompt: '' }));
      if (String(content).includes('循环决策')) return chatReply(JSON.stringify({ done: true, summary: '分镜已分好' }));
      if (String(content).includes('画布创作代理')) {
        return chatReply(JSON.stringify({ actions: [
          { type: 'createNode', nodeType: 'storyboard', ref: 'sb1', title: '分镜1', storyboard: { shotNumber: 1, description: '雨夜街道', durationSeconds: 5 } },
          { type: 'createNode', nodeType: 'image', ref: 'img1', title: '镜头图1', prompt: '雨夜街道', platform: 'zhipu' },
          { type: 'connectNodes', sourceRef: 'sb1', targetRef: 'img1' },
          { type: 'triggerGeneration', nodeRef: 'sb1' },
          { type: 'triggerGeneration', nodeRef: 'img1' },
        ] }));
      }
      return chatReply('分镜文本已生成');
    }
    if (u.includes('/images/generations')) { counters.image++; return jsonResponse(200, { data: [{ url: 'http://img.test/a.png' }] }); }
    if (u === 'http://img.test/a.png') {
      const buf = Buffer.from([137, 80, 78, 71]);
      return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    return jsonResponse(404, { error: { message: 'unknown url ' + u } });
  };
  const wish = S.createWish(store, '帮我把这个剧本拆成分镜', 'auto', null);
  const done = await S.planWish(store, wish.id, opts(fetchImpl));
  assert.equal(done.status, 'completed');
  const canvas = S.loadCanvasOf(store);
  const img = canvas.nodes.find((n) => n.nodeType === 'image');
  assert.ok(img, '图片节点已排好');
  assert.equal(img.status, 'idle', '分镜建好后下游图片保持未生成');
  assert.equal(img.result, null);
  assert.equal(counters.image, 0, '没有花任何生图调用');
  const jobs = store.load('jobs', S.seedJobs()).jobs;
  assert.equal(jobs.filter((j) => j.nodeId === img.id).length, 0, '下游没有生成任务');
  // 用户明确运行全部后才生成
  const started = S.dispatchProject(store, null, opts(fetchImpl));
  assert.ok(started.length >= 1, '运行全部显式触发后才派发');
  for (let i = 0; i < 50; i++) {
    const n = S.loadCanvasOf(store).nodes.find((x) => x.id === img.id);
    if (n.status === 'success') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(S.loadCanvasOf(store).nodes.find((x) => x.id === img.id).status, 'success');
  assert.equal(counters.image, 1);
});

test('qa compares against anchor reference images for consistency drift', async () => {
  const store = makeStore();
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const refPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
  const canvas = {
    nodes: [
      { id: 'a1', nodeType: 'image', title: '角色锚点', prompt: '', content: JSON.stringify({ role: 'anchor' }), position: { x: 0, y: 0 }, size: { width: 264, height: 148 }, status: 'success', result: refPng, error: null },
      { id: 'img1', nodeType: 'image', title: '镜头图', prompt: '蓝衣少女站在屋顶', content: '{}', position: { x: 300, y: 0 }, size: { width: 264, height: 148 }, status: 'success', result: png, error: null },
    ],
    edges: [], groups: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, counters: {},
  };
  S.saveCanvasOf(store, null, canvas);
  const jobs = S.seedJobs();
  jobs.jobs.push({ id: 'j_qa1', nodeId: 'img1', projectId: null, kind: 'image', status: 'success', anchorPack: { refNodeIds: ['a1'], style: false, summaryChars: 0 } });
  store.save('jobs', jobs);
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = JSON.parse(init.body);
    return chatReply(JSON.stringify({ pass: false, issues: ['发型与参考图不一致'], fixPrompt: '蓝衣少女站在屋顶，黑长直发，与参考图同一人' }));
  };
  const node = S.loadCanvasOf(store).nodes.find((n) => n.id === 'img1');
  const verdict = await S.qaNodeMedia(store, node, opts(fetchImpl));
  assert.equal(verdict.pass, false);
  const parts = seen.messages[0].content;
  assert.equal(parts.filter((p) => p.type === 'image_url').length, 2, '生成图+锚点参考图一起发给看图模型');
  assert.ok(parts.some((p) => p.type === 'text' && p.text.includes('与参考图对比一致性')));
});

test('wish replies: brain writes ack, progress and summary replies', async () => {
  const store = makeStore();
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('wb.test/chat/completions')) {
      const body = JSON.parse(init.body);
      const content = body.messages[0].content;
      if (Array.isArray(content)) { counters.qa++; return chatReply(JSON.stringify({ pass: true, issues: [], fixPrompt: '' })); }
      if (String(content).includes('循环决策')) {
        counters.decision++;
        if (counters.decision === 1) return chatReply(JSON.stringify({ actions: [{ type: 'createNode', nodeType: 'text', ref: 't1', title: '配文', prompt: '一句配文' }], reply: '橘猫图生成好了、粗检没问题，我再补一个配文节点。' }));
        return chatReply(JSON.stringify({ done: true, summary: '全部完成', reply: '橘猫图和配文都好了，粗检未发现明显问题，没有剩下的了。' }));
      }
      return chatReply(JSON.stringify({ reply: '听懂了，做一张橘猫图，预计花 1 张图片额度。', actions: [
        { type: 'createNode', nodeType: 'image', ref: 'img1', title: '橘猫图', prompt: '橘猫坐在窗台上，无文字', platform: 'zhipu' },
        { type: 'triggerGeneration', nodeRef: 'img1' },
      ] }));
    }
    if (u.includes('/images/generations')) { counters.image++; return jsonResponse(200, { data: [{ url: 'http://img.test/a.png' }] }); }
    if (u === 'http://img.test/a.png') {
      const buf = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    return jsonResponse(404, { error: { message: 'unknown url ' + u } });
  };
  const wish = S.createWish(store, '做一张橘猫图并配文', 'auto', null);
  const done = await S.planWish(store, wish.id, opts(fetchImpl));
  assert.equal(done.status, 'completed');
  const replies = done.replies || [];
  assert.deepEqual(replies.map((r) => r.kind), ['ack', 'progress', 'summary'], '四类回话时机中的接单/进展/总结齐全');
  assert.equal(replies[0].text, '听懂了，做一张橘猫图，预计花 1 张图片额度。', '接单回话由大脑自己写（含额度预估）');
  assert.equal(replies[1].text, '橘猫图生成好了、粗检没问题，我再补一个配文节点。', '每轮进展回话由大脑自己写');
  assert.equal(replies[2].text, '橘猫图和配文都好了，粗检未发现明显问题，没有剩下的了。', '总结回话由大脑自己写');
  assert.ok(replies.every((r) => r.planner), '每条回话记明出自哪个大脑');
});

test('wish replies: QA fail question is brain-written, fallback ack when brain omits reply', async () => {
  const store = makeStore();
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = mockFetch({
    qa: [{ pass: false, issues: ['画面出现了文字'], fixPrompt: '橘猫坐在窗台上看雨，画面干净无任何文字' }],
    decisions: [{ askUser: '图生出来了，但我看图发现画面里有文字。你回复「重生」我就改提示词重生这一张，或者回复「就这样」保留。', reply: '验收没过，我先停下问你，不会自己烧额度重生。' }],
  }, counters);
  const wish = S.createWish(store, '做一张橘猫图', 'auto', null);
  const paused = await S.planWish(store, wish.id, opts(fetchImpl));
  assert.equal(paused.status, 'needsUser');
  assert.ok(String(paused.question).startsWith('图生出来了'), '卡住提问文案由大脑自己写，不是模板');
  const replies = paused.replies || [];
  assert.equal(replies[0].kind, 'ack');
  assert.ok(replies[0].text.includes('生成 1 次'), '大脑没写回话时用事实兜底（含生成次数）');
  const ask = replies.find((r) => r.kind === 'ask');
  assert.ok(ask && ask.text.startsWith('图生出来了'), '提问进对话回话列表');
  assert.equal(counters.image, 1, '提问前没有自动重生');
});

test('qa criteria include style-drift check against reference images', async () => {
  const store = makeStore();
  const canvas = S.loadCanvasOf(store);
  canvas.nodes = [
    { id: 'a1', nodeType: 'image', title: '蓝衣少女定妆', prompt: '黑长直发，蓝衣金纹，真人写实', content: JSON.stringify({ role: 'anchor' }), position: { x: 0, y: 0 }, size: { width: 264, height: 148 }, status: 'success', result: 'data:image/png;base64,ANCHOR', error: null },
    { id: 'i1', nodeType: 'image', title: '图1', prompt: '蓝衣少女拔剑', content: '{}', position: { x: 300, y: 0 }, size: { width: 264, height: 148 }, status: 'success', result: 'data:image/png;base64,RESULT', error: null },
  ];
  canvas.edges = [{ id: 'e1', source: 'a1', target: 'i1' }];
  S.saveCanvasOf(store, null, canvas);
  let visionPrompt = '';
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const parts = body.messages[0].content;
    visionPrompt = parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
    return chatReply(JSON.stringify({ pass: false, issues: ['画风漂移：真人写实变成了插画感'], fixPrompt: '蓝衣少女拔剑，真人写实' }));
  };
  const verdict = await S.qaNodeMedia(store, canvas.nodes[1], { fetchImpl, env: ENV });
  assert.ok(visionPrompt.includes('画风一致性'), '粗检标准含画风一致性检查项');
  assert.ok(visionPrompt.includes('画风漂移'), '粗检要求写明画风漂移');
  assert.equal(verdict.pass, false);
  assert.ok(verdict.issues[0].includes('画风漂移'), '画风漂移判不过并报告');
});

test('brain session: discussion reply lands in message stream without actions or generation', async () => {
  const store = makeStore();
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('wb.test/chat/completions')) {
      return chatReply(JSON.stringify({ reply: '我建议分三段：屋顶对峙、交手、收尾。每段十秒，切点落在动作转换处，脸最稳。你点头我再建节点。', actions: [] }));
    }
    if (u.includes('/images/generations')) { counters.image++; return jsonResponse(200, { data: [{ url: 'http://img.test/a.png' }] }); }
    return jsonResponse(404, { error: { message: 'unknown ' + u } });
  };
  const wish = S.createWish(store, '这个雨夜打斗分几段好？先商量一下', 'auto', null);
  const done = await S.planWish(store, wish.id, opts(fetchImpl));
  assert.equal(done.status, 'completed', '纯讨论直接完成，不进循环');
  assert.equal(counters.image, 0, '讨论不花生成额度');
  assert.equal(S.loadCanvasOf(store).nodes.length, 0, '讨论不建节点');
  const session = S.brainSessionOf(store, wish.projectId);
  assert.equal(session.messages.length, 2, '会话流：用户消息+大脑回话');
  assert.equal(session.messages[0].role, 'user');
  assert.equal(session.messages[1].role, 'brain');
  assert.equal(session.messages[1].kind, 'ack');
  assert.ok(session.messages[1].text.includes('分三段'), '大脑在会话里讨论方案');
  assert.ok(session.messages[1].planner, '回话记明大脑');
  assert.equal(session.wishes.length, 1, '会话带许愿执行卡数据');
  const other = S.brainSessionOf(store, 'p_nonexistent');
  assert.equal(other.messages.length, 0, '会话按项目分开存');
});

test('brain session: agreed action lands on canvas and session keeps full history', async () => {
  const store = makeStore();
  const counters = { qa: 0, decision: 0, image: 0 };
  const fetchImpl = mockFetch({
    qa: [{ pass: true, issues: [], fixPrompt: '' }],
    decisions: [{ done: true, summary: '完成', reply: '橘猫图好了。' }],
  }, counters);
  const wish = S.createWish(store, '做一张橘猫图', 'auto', null);
  const done = await S.planWish(store, wish.id, opts(fetchImpl));
  assert.equal(done.status, 'completed');
  const node = S.loadCanvasOf(store).nodes.find((n) => n.nodeType === 'image');
  assert.ok(node && node.status === 'success', '对话里定的事落到画布动作');
  const session = S.brainSessionOf(store, wish.projectId);
  const kinds = session.messages.filter((m) => m.role === 'brain').map((m) => m.kind);
  assert.deepEqual(kinds, ['ack', 'summary'], '接单与总结回话都在会话历史里');
  assert.equal(session.wishes[0].id, wish.id);
  assert.ok(session.wishes[0].results.length > 0, '执行卡带动作日志');
  // 历史可重读：再次取会话内容一致
  const again = S.brainSessionOf(store, wish.projectId);
  assert.deepEqual(again.messages.map((m) => m.id), session.messages.map((m) => m.id), '打开页面能看到历史');
});
