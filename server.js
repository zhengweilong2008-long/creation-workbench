// 创作工作台 — 零依赖 Node.js 服务（视频 + 生图 + 无限画布，三合一）
// 视频/生图区只做记录与跟踪（video.json / image.json，行为不变）。
// 画布区（canvas.json / accounts.json / models.json / jobs.json）：
// 节点连线编排 + 账号池统一调度 + 服务端真实生成（DeepSeek 文本、智谱生图/生视频）
// + 许愿代理（规划/确认/执行/撤销）。密钥只从环境变量读，数据文件里只存环境变量名。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || __dirname;
const FILES = {
  video: process.env.VIDEO_DATA_FILE || path.join(DATA_DIR, 'video.json'),
  image: process.env.IMAGE_DATA_FILE || path.join(DATA_DIR, 'image.json'),
  canvas: process.env.CANVAS_DATA_FILE || path.join(DATA_DIR, 'canvas.json'),
  accounts: process.env.ACCOUNTS_DATA_FILE || path.join(DATA_DIR, 'accounts.json'),
  models: process.env.MODELS_DATA_FILE || path.join(DATA_DIR, 'models.json'),
  jobs: process.env.JOBS_DATA_FILE || path.join(DATA_DIR, 'jobs.json'),
};
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 10 * 1024 * 1024; // 10MB（画布可能带参考图 data URL）
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';

// ---------------------------------------------------------------------------
// 常量与枚举
// ---------------------------------------------------------------------------
const NODE_TYPES = ['text', 'image', 'video', 'model', 'compress', 'storyboard', 'account'];
const NODE_TYPE_LABELS = {
  text: '文本提示词', image: '参考图像', video: 'AI 视频生成', model: '模型 / LLM',
  compress: '文本压缩', storyboard: '分镜脚本', account: '账号',
};
const NODE_DEFAULT_SIZE = {
  text: { width: 300, height: 196 }, image: { width: 300, height: 300 },
  video: { width: 340, height: 380 }, model: { width: 320, height: 260 },
  compress: { width: 320, height: 300 }, storyboard: { width: 360, height: 340 },
  account: { width: 300, height: 220 },
};
const NODE_STATUSES = ['idle', 'running', 'success', 'failed'];
const GENERATABLE = ['text', 'model', 'compress', 'image', 'video'];
const PLATFORMS = ['muse', 'doubao', 'dreamina', 'zhipu', 'deepseek', 'kaggle', 'modelscope', 'colab', 'other'];
const PROVIDERS = ['deepseek', 'zhipu', 'openai', 'anthropic', 'muse', 'dreamina'];
// 地区绑定平台：账号 region 必须落在允许集内（一个账号固定一个出口地区，不来回换）
const PLATFORM_ALLOWED_REGIONS = {
  doubao: ['JP', 'DE'], dola: ['JP', 'DE'],
  muse: ['US', 'SG', 'CA'], dreamina: ['US', 'SG', 'CA'],
};
const GPU_PLATFORMS = ['kaggle', 'modelscope', 'colab'];
const LOGIN_STUB_PLATFORMS = ['doubao', 'dreamina', 'muse'];
const DEFAULT_ENV_BY_PLATFORM = { deepseek: 'DEEPSEEK_API_KEY', zhipu: 'ZHIPU_API_KEY' };
const DEFAULT_ENV_BY_PROVIDER = {
  deepseek: 'DEEPSEEK_API_KEY', zhipu: 'ZHIPU_API_KEY',
  openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY',
};
// 降级映射：视频类主平台全军覆没时，一次性降级到智谱 CogVideoX
const VIDEO_FALLBACK = { dreamina: 'zhipu', doubao: 'zhipu', muse: 'zhipu' };
const COMPRESSION_LEVELS = ['concise', 'standard', 'minimal'];
const COMPRESSION_INSTRUCTIONS = {
  concise: '把下面这段文字压缩到原文约六成长度，保留全部关键信息、数字与专有名词，语句通顺。',
  standard: '把下面这段文字压缩到原文约四成长度，保留核心信息、关键数字与专有名词，语句通顺。',
  minimal: '把下面这段文字压缩成一句话，只保留最核心的信息。',
};

// ---------------------------------------------------------------------------
// 存储层：文件存储（原子写）与内存存储（测试用），接口一致
// ---------------------------------------------------------------------------
function atomicWriteJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function createFileStore(files) {
  return {
    load(name, fallback) {
      try {
        return JSON.parse(fs.readFileSync(files[name], 'utf8'));
      } catch (e) {
        return JSON.parse(JSON.stringify(fallback));
      }
    },
    save(name, data) { atomicWriteJson(files[name], data); },
    exists(name) { return fs.existsSync(files[name]); },
  };
}

function createMemoryStore(initial) {
  const data = {};
  for (const k of Object.keys(initial || {})) data[k] = JSON.parse(JSON.stringify(initial[k]));
  return {
    load(name, fallback) {
      return data[name] !== undefined ? JSON.parse(JSON.stringify(data[name])) : JSON.parse(JSON.stringify(fallback));
    },
    save(name, value) { data[name] = JSON.parse(JSON.stringify(value)); },
    exists(name) { return data[name] !== undefined; },
    _data: data,
  };
}

// 旧视频/生图区沿用原读写函数（行为不变）
function readState(section) {
  try {
    return JSON.parse(fs.readFileSync(FILES[section], 'utf8'));
  } catch (e) {
    return { projects: [] };
  }
}

function writeState(section, state) {
  atomicWriteJson(FILES[section], state);
}

// ---------------------------------------------------------------------------
// 默认种子数据（文件不存在时写入；只存环境变量名，永不存密钥值）
// ---------------------------------------------------------------------------
function seedCanvas() {
  return {
    nodes: [
      {
        id: 'n_seed_1', nodeType: 'text', title: '写分镜提示词',
        position: { x: 60, y: 120 }, size: { width: 300, height: 196 },
        prompt: '雨夜霓虹酒吧，女主坐在吧台边冷眼看着倒地的男人，写一段 10 秒视频的分镜提示词',
        content: '{}', status: 'idle', result: null, error: null,
      },
      {
        id: 'n_seed_2', nodeType: 'image', title: '生参考图',
        position: { x: 440, y: 120 }, size: { width: 300, height: 300 },
        prompt: '', content: '{}', status: 'idle', result: null, error: null,
      },
      {
        id: 'n_seed_3', nodeType: 'video', title: '图生视频',
        position: { x: 820, y: 120 }, size: { width: 340, height: 380 },
        prompt: '', content: JSON.stringify({ platform: 'zhipu' }),
        status: 'idle', result: null, error: null,
      },
      {
        id: 'n_seed_4', nodeType: 'storyboard', title: '分镜 1',
        position: { x: 440, y: 500 }, size: { width: 360, height: 340 },
        prompt: '',
        content: JSON.stringify({
          shotNumber: 1, description: '全景：雨夜酒吧，女主坐在吧台边，男人倒在地上',
          dialogue: '', durationSeconds: 5, referenceImage: null, groupId: 'seed',
        }),
        status: 'idle', result: null, error: null,
      },
    ],
    edges: [
      { id: 'e_seed_1', source: 'n_seed_1', target: 'n_seed_2' },
      { id: 'e_seed_2', source: 'n_seed_2', target: 'n_seed_3' },
      { id: 'e_seed_3', source: 'n_seed_4', target: 'n_seed_3' },
    ],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
    counters: {},
  };
}

function seedAccounts() {
  const base = {
    credentialKind: 'apiKey', region: '', exitId: '', enabled: true,
    quotaRemaining: null, quotaResetAt: null, cooldownUntil: null,
    callCount: 0, successCount: 0, failureCount: 0, lastUsedAt: null, note: '',
  };
  return {
    accounts: [
      Object.assign({}, base, { id: 'a_seed_deepseek', name: 'DeepSeek 默认账号', platform: 'deepseek', credentialRef: 'DEEPSEEK_API_KEY' }),
      Object.assign({}, base, { id: 'a_seed_zhipu', name: '智谱默认账号', platform: 'zhipu', credentialRef: 'ZHIPU_API_KEY' }),
      Object.assign({}, base, { id: 'a_seed_kaggle', name: 'Kaggle（wilmazhang）', platform: 'kaggle', credentialKind: 'platformLogin', credentialRef: '', note: 'GPU 后端待接入（Muse 驱动）' }),
      Object.assign({}, base, { id: 'a_seed_modelscope', name: '魔搭 ModelScope（Williamlong）', platform: 'modelscope', credentialKind: 'platformLogin', credentialRef: '', note: 'GPU 后端待接入（Muse 驱动）' }),
      Object.assign({}, base, { id: 'a_seed_colab', name: 'Colab（主号 Drive）', platform: 'colab', credentialKind: 'platformLogin', credentialRef: '', note: 'GPU 后端待接入（Muse 驱动）；待手机点连接确认 GPU' }),
      Object.assign({}, base, { id: 'a_seed_doubao', name: '豆包（登录态池）', platform: 'doubao', credentialKind: 'platformLogin', credentialRef: '', region: 'JP', note: '登录态后端待接入（Muse 驱动）' }),
      Object.assign({}, base, { id: 'a_seed_agnes', name: 'Agnes', platform: 'other', credentialKind: 'platformLogin', credentialRef: '', note: '后端待接入（Muse 驱动）' }),
    ],
    schedulerRules: { preferredAccountId: null, rotation: 'leastUsed' },
    rrCursor: 0,
    counters: {},
  };
}

function seedModels() {
  return {
    models: [
      { id: 'm_seed_deepseek', provider: 'deepseek', displayName: 'DeepSeek Flash', modelName: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', credentialRef: 'DEEPSEEK_API_KEY', enabled: true },
      { id: 'm_seed_zhipu_image', provider: 'zhipu', displayName: '智谱 CogView-3-Flash（生图）', modelName: 'cogview-3-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true },
      { id: 'm_seed_zhipu_video', provider: 'zhipu', displayName: '智谱 CogVideoX-Flash（生视频）', modelName: 'cogvideox-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true },
      { id: 'm_seed_zhipu_chat', provider: 'zhipu', displayName: '智谱 GLM-4-Flash（文本）', modelName: 'glm-4-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true },
    ],
    agentSettings: { modelId: 'm_seed_deepseek', defaultMode: 'confirm', defaultFrameCount: 6, systemPrompt: '' },
    counters: {},
  };
}

function seedJobs() {
  return { jobs: [], wishes: [], counters: {} };
}

const SEEDS = { canvas: seedCanvas, accounts: seedAccounts, models: seedModels, jobs: seedJobs };

function ensureDataFiles(store) {
  for (const name of Object.keys(SEEDS)) {
    if (!store.exists(name)) store.save(name, SEEDS[name]());
  }
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------
function nowIso(nowMs) { return new Date(nowMs === undefined ? Date.now() : nowMs).toISOString(); }

function randSuffix() { return crypto.randomBytes(3).toString('hex'); }

// 服务端统一发 id：计数器持久化在所属数据文件里，禁止客户端自造正式 id
function nextId(data, prefix) {
  data.counters = data.counters || {};
  data.counters[prefix] = (data.counters[prefix] || 0) + 1;
  return prefix + '_' + data.counters[prefix].toString(36) + '_' + randSuffix();
}

function clampNum(v, min, max, dflt) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

function asStr(v, maxLen) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return maxLen ? s.slice(0, maxLen) : s;
}

function parseContent(node) {
  if (!node || !node.content) return {};
  if (typeof node.content === 'object') return node.content;
  try {
    const parsed = JSON.parse(node.content);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function serializeContent(obj) { return JSON.stringify(obj || {}); }

function findNode(canvas, id) { return (canvas.nodes || []).find((n) => n.id === id) || null; }

function upstreamNodes(canvas, nodeId) {
  const ids = (canvas.edges || []).filter((e) => e.target === nodeId).map((e) => e.source);
  return ids.map((id) => findNode(canvas, id)).filter(Boolean);
}

// 上游文本聚合（单一表示：分镜只读 content JSON）
// storyboard -> description + 台词行；compress -> compressedText；text/model -> result||prompt
function upstreamText(canvas, nodeId) {
  return upstreamNodes(canvas, nodeId)
    .filter((n) => ['text', 'model', 'compress', 'storyboard'].includes(n.nodeType))
    .map((n) => {
      if (n.nodeType === 'compress') return parseContent(n).compressedText || '';
      if (n.nodeType === 'storyboard') {
        const f = parseContent(n);
        return [f.description || '', f.dialogue ? '台词：' + f.dialogue : ''].filter(Boolean).join(' ');
      }
      return n.result || n.prompt || '';
    })
    .filter(Boolean)
    .join('\n');
}

function upstreamImage(canvas, nodeId) {
  for (const n of upstreamNodes(canvas, nodeId)) {
    if (n.nodeType === 'image') {
      const c = parseContent(n);
      const url = n.result || c.imageUrl || c.imageDataUrl || null;
      if (url) return url;
    }
    if (n.nodeType === 'storyboard') {
      const ref = parseContent(n).referenceImage;
      if (ref) return ref;
    }
  }
  return null;
}

function upstreamStoryboardDuration(canvas, nodeId) {
  for (const n of upstreamNodes(canvas, nodeId)) {
    if (n.nodeType === 'storyboard') {
      const d = parseContent(n).durationSeconds;
      if (typeof d === 'number' && d > 0) return d;
    }
  }
  return null;
}

// 直连上游账号节点 -> 固定账号 id（只认直连，不穿透）
function findPinnedAccountId(canvas, nodeId) {
  for (const n of upstreamNodes(canvas, nodeId)) {
    if (n.nodeType === 'account') {
      const accountId = parseContent(n).accountId;
      if (accountId) return accountId;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 画布清洗：服务端 id 权威。tmp_ 前缀的客户端临时 id 一律换成服务端 id 并回 idMap
// ---------------------------------------------------------------------------
function sanitizeNode(raw, canvasData, idMap, usedIds) {
  const nodeType = NODE_TYPES.includes(raw && raw.nodeType) ? raw.nodeType : 'text';
  let id = raw && typeof raw.id === 'string' ? raw.id : '';
  if (!id || id.startsWith('tmp_') || usedIds.has(id)) {
    const fresh = nextId(canvasData, 'n');
    if (id) idMap[id] = fresh;
    id = fresh;
  }
  usedIds.add(id);
  const size = NODE_DEFAULT_SIZE[nodeType];
  let content = '{}';
  if (raw && typeof raw.content === 'string') content = raw.content;
  else if (raw && raw.content && typeof raw.content === 'object') content = serializeContent(raw.content);
  return {
    id,
    nodeType,
    title: asStr(raw && raw.title, 200) || NODE_TYPE_LABELS[nodeType],
    position: {
      x: clampNum(raw && raw.position && raw.position.x, -100000, 100000, 0),
      y: clampNum(raw && raw.position && raw.position.y, -100000, 100000, 0),
    },
    size: {
      width: clampNum(raw && raw.size && raw.size.width, 120, 1600, size.width),
      height: clampNum(raw && raw.size && raw.size.height, 80, 1600, size.height),
    },
    prompt: asStr(raw && raw.prompt, 20000),
    content,
    status: NODE_STATUSES.includes(raw && raw.status) ? raw.status : 'idle',
    result: raw && raw.result !== null && raw.result !== undefined ? asStr(raw.result, 200000) : null,
    error: raw && raw.error !== null && raw.error !== undefined ? asStr(raw.error, 2000) : null,
  };
}

function sanitizeCanvas(input, existing) {
  const canvasData = {
    nodes: [], edges: [],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
    counters: (existing && existing.counters) || {},
  };
  const idMap = {};
  const usedIds = new Set();
  const rawNodes = input && Array.isArray(input.nodes) ? input.nodes : [];
  canvasData.nodes = rawNodes.map((n) => sanitizeNode(n, canvasData, idMap, usedIds));
  const nodeIds = new Set(canvasData.nodes.map((n) => n.id));
  const seenEdge = new Set();
  let droppedEdges = 0;
  const rawEdges = input && Array.isArray(input.edges) ? input.edges : [];
  for (const e of rawEdges) {
    if (!e) { droppedEdges++; continue; }
    const source = idMap[e.source] || e.source;
    const target = idMap[e.target] || e.target;
    if (!nodeIds.has(source) || !nodeIds.has(target) || source === target) { droppedEdges++; continue; }
    const key = source + '->' + target;
    if (seenEdge.has(key)) { droppedEdges++; continue; }
    seenEdge.add(key);
    let id = typeof e.id === 'string' ? e.id : '';
    if (!id || id.startsWith('tmp_') || usedIds.has(id)) id = nextId(canvasData, 'e');
    usedIds.add(id);
    canvasData.edges.push({ id, source, target });
  }
  const vp = (input && input.viewport) || {};
  canvasData.viewport = {
    offsetX: clampNum(vp.offsetX, -1000000, 1000000, 0),
    offsetY: clampNum(vp.offsetY, -1000000, 1000000, 0),
    zoom: clampNum(vp.zoom, 0.25, 2.5, 1),
  };
  return { canvas: canvasData, idMap, droppedEdges };
}

function publicCanvas(canvasData) {
  return { nodes: canvasData.nodes, edges: canvasData.edges, viewport: canvasData.viewport };
}

// ---------------------------------------------------------------------------
// 账号 / 模型：脱敏与更新（所有返回值都脱敏；留空保持原值；显式清除标记）
// ---------------------------------------------------------------------------
const ACCOUNT_FIELDS = ['name', 'platform', 'credentialKind', 'credentialRef', 'region', 'exitId', 'enabled', 'quotaRemaining', 'quotaResetAt', 'note'];
const MODEL_FIELDS = ['provider', 'displayName', 'modelName', 'baseUrl', 'credentialRef', 'enabled'];

function maskAccount(account, env) {
  const e = env || process.env;
  const out = {};
  for (const k of Object.keys(account)) {
    if (k === 'credential' || k === 'apiKey' || k === 'cookie' || k === 'token') continue; // 防御：永不回传秘密字段
    out[k] = account[k];
  }
  out.hasCredential = !!(account.credentialRef && e[account.credentialRef]);
  return out;
}

function maskModel(model, env) {
  const e = env || process.env;
  const out = {};
  for (const k of Object.keys(model)) {
    if (k === 'credential' || k === 'apiKey' || k === 'cookie' || k === 'token') continue;
    out[k] = model[k];
  }
  out.hasCredential = !!(model.credentialRef && e[model.credentialRef]);
  return out;
}

function sanitizeAccountInput(raw, existing) {
  const out = existing ? Object.assign({}, existing) : {
    id: '', name: '', platform: 'other', credentialKind: 'apiKey', credentialRef: '',
    region: '', exitId: '', enabled: true, quotaRemaining: null, quotaResetAt: null,
    cooldownUntil: null, callCount: 0, successCount: 0, failureCount: 0, lastUsedAt: null, note: '',
  };
  if (!raw || typeof raw !== 'object') return out;
  for (const f of ACCOUNT_FIELDS) {
    if (raw[f] === undefined) continue;
    if (f === 'credentialRef') {
      // 留空表示不修改已保存的凭据引用；clearCredential:true 才显式清除
      if (raw.clearCredential === true) out.credentialRef = '';
      else if (asStr(raw.credentialRef).trim() !== '') out.credentialRef = asStr(raw.credentialRef, 100).trim();
      continue;
    }
    if (f === 'platform') out.platform = PLATFORMS.includes(raw.platform) ? raw.platform : out.platform;
    else if (f === 'credentialKind') out.credentialKind = raw.credentialKind === 'platformLogin' ? 'platformLogin' : 'apiKey';
    else if (f === 'enabled') out.enabled = raw.enabled !== false;
    else if (f === 'quotaRemaining') out.quotaRemaining = raw.quotaRemaining === null || raw.quotaRemaining === '' ? null : Math.max(0, Math.floor(clampNum(raw.quotaRemaining, 0, 1e9, 0)));
    else if (f === 'quotaResetAt') out.quotaResetAt = raw.quotaResetAt ? asStr(raw.quotaResetAt, 64) : null;
    else out[f] = asStr(raw[f], f === 'note' ? 500 : 200);
  }
  if (raw.clearCredential === true) out.credentialRef = '';
  out.region = asStr(out.region, 8).toUpperCase();
  return out;
}

function sanitizeModelInput(raw, existing) {
  const out = existing ? Object.assign({}, existing) : {
    id: '', provider: 'deepseek', displayName: '', modelName: '', baseUrl: '', credentialRef: '', enabled: true,
  };
  if (!raw || typeof raw !== 'object') return out;
  for (const f of MODEL_FIELDS) {
    if (raw[f] === undefined) continue;
    if (f === 'credentialRef') {
      if (raw.clearCredential === true) out.credentialRef = '';
      else if (asStr(raw.credentialRef).trim() !== '') out.credentialRef = asStr(raw.credentialRef, 100).trim();
      continue;
    }
    if (f === 'provider') out.provider = PROVIDERS.includes(raw.provider) ? raw.provider : out.provider;
    else if (f === 'enabled') out.enabled = raw.enabled !== false;
    else out[f] = asStr(raw[f], 300);
  }
  if (raw.clearCredential === true) out.credentialRef = '';
  return out;
}

function sanitizeAgentSettings(raw, existing) {
  const out = Object.assign({ modelId: null, defaultMode: 'confirm', defaultFrameCount: 6, systemPrompt: '' }, existing || {});
  if (!raw || typeof raw !== 'object') return out;
  if (raw.modelId !== undefined) out.modelId = raw.modelId ? asStr(raw.modelId, 100) : null;
  if (raw.defaultMode !== undefined) out.defaultMode = raw.defaultMode === 'auto' ? 'auto' : 'confirm';
  if (raw.defaultFrameCount !== undefined) out.defaultFrameCount = Math.floor(clampNum(raw.defaultFrameCount, 1, 30, 6));
  if (raw.systemPrompt !== undefined) out.systemPrompt = asStr(raw.systemPrompt, 4000);
  return out;
}

function sanitizeSchedulerRules(raw, existing) {
  const out = Object.assign({ preferredAccountId: null, rotation: 'leastUsed' }, existing || {});
  if (!raw || typeof raw !== 'object') return out;
  if (raw.preferredAccountId !== undefined) out.preferredAccountId = raw.preferredAccountId ? asStr(raw.preferredAccountId, 100) : null;
  if (raw.rotation !== undefined) out.rotation = ['leastUsed', 'priority', 'roundRobin'].includes(raw.rotation) ? raw.rotation : 'leastUsed';
  return out;
}

// ---------------------------------------------------------------------------
// HTTP 基础
// ---------------------------------------------------------------------------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function serveFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
}

function readBody(req, res, cb) {
  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { res.writeHead(413); res.end('Body too large'); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    try {
      const text = Buffer.concat(chunks).toString('utf8');
      cb(text ? JSON.parse(text) : {});
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'JSON 解析失败: ' + e.message });
    }
  });
}

function isAuthorized(req) {
  if (!ACCESS_TOKEN) return true;
  const given = req.headers['x-access-token'] || '';
  const a = Buffer.from(String(given));
  const b = Buffer.from(ACCESS_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireAuth(req, res) {
  if (['POST', 'PUT', 'DELETE'].includes(req.method) && !isAuthorized(req)) {
    sendJson(res, 401, { ok: false, error: '需要访问令牌：请在请求头带 x-access-token' });
    return false;
  }
  return true;
}

function handleState(req, res, section) {
  if (req.method === 'GET') {
    return sendJson(res, 200, readState(section));
  }
  readBody(req, res, (state) => {
    if (!state || !Array.isArray(state.projects)) {
      return sendJson(res, 400, { ok: false, error: 'state.projects 必须是数组' });
    }
    writeState(section, state);
    sendJson(res, 200, { ok: true });
  });
}

// ---------------------------------------------------------------------------
// 路由（画布区 API）
// ---------------------------------------------------------------------------
const store = createFileStore(FILES);
ensureDataFiles(store);

function loadCanvas() { return store.load('canvas', seedCanvas()); }
function loadAccounts() { return store.load('accounts', seedAccounts()); }
function loadModels() { return store.load('models', seedModels()); }
function loadJobs() { return store.load('jobs', seedJobs()); }

function handleCanvasState(req, res) {
  if (req.method === 'GET') return sendJson(res, 200, publicCanvas(loadCanvas()));
  if (req.method === 'POST') {
    return readBody(req, res, (body) => {
      const existing = loadCanvas();
      const { canvas, idMap, droppedEdges } = sanitizeCanvas(body, existing);
      store.save('canvas', canvas);
      sendJson(res, 200, { ok: true, idMap, droppedEdges, state: publicCanvas(canvas) });
    });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleAccounts(req, res, id) {
  const data = loadAccounts();
  if (req.method === 'GET' && !id) {
    return sendJson(res, 200, { ok: true, accounts: data.accounts.map((a) => maskAccount(a)) });
  }
  if (req.method === 'POST' && !id) {
    return readBody(req, res, (body) => {
      const fresh = loadAccounts();
      const account = sanitizeAccountInput(body, null);
      account.id = nextId(fresh, 'a');
      if (!account.name) account.name = '未命名账号';
      fresh.accounts.push(account);
      store.save('accounts', fresh);
      sendJson(res, 200, { ok: true, account: maskAccount(account) });
    });
  }
  if (req.method === 'PUT' && id) {
    return readBody(req, res, (body) => {
      const fresh = loadAccounts();
      const idx = fresh.accounts.findIndex((a) => a.id === id);
      if (idx < 0) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      fresh.accounts[idx] = sanitizeAccountInput(body, fresh.accounts[idx]);
      store.save('accounts', fresh);
      sendJson(res, 200, { ok: true, account: maskAccount(fresh.accounts[idx]) });
    });
  }
  if (req.method === 'DELETE' && id) {
    const fresh = loadAccounts();
    const before = fresh.accounts.length;
    fresh.accounts = fresh.accounts.filter((a) => a.id !== id);
    if (fresh.accounts.length === before) return sendJson(res, 404, { ok: false, error: '账号不存在' });
    store.save('accounts', fresh);
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleModels(req, res, id) {
  const data = loadModels();
  if (req.method === 'GET' && !id) {
    return sendJson(res, 200, { ok: true, models: data.models.map((m) => maskModel(m)) });
  }
  if (req.method === 'POST' && !id) {
    return readBody(req, res, (body) => {
      const fresh = loadModels();
      const model = sanitizeModelInput(body, null);
      model.id = nextId(fresh, 'm');
      if (!model.displayName) model.displayName = model.modelName || '未命名模型';
      fresh.models.push(model);
      store.save('models', fresh);
      sendJson(res, 200, { ok: true, model: maskModel(model) });
    });
  }
  if (req.method === 'PUT' && id) {
    return readBody(req, res, (body) => {
      const fresh = loadModels();
      const idx = fresh.models.findIndex((m) => m.id === id);
      if (idx < 0) return sendJson(res, 404, { ok: false, error: '模型不存在' });
      fresh.models[idx] = sanitizeModelInput(body, fresh.models[idx]);
      store.save('models', fresh);
      sendJson(res, 200, { ok: true, model: maskModel(fresh.models[idx]) });
    });
  }
  if (req.method === 'DELETE' && id) {
    const fresh = loadModels();
    const before = fresh.models.length;
    fresh.models = fresh.models.filter((m) => m.id !== id);
    if (fresh.models.length === before) return sendJson(res, 404, { ok: false, error: '模型不存在' });
    store.save('models', fresh);
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleSchedulerRules(req, res) {
  if (req.method === 'GET') {
    return sendJson(res, 200, { ok: true, rules: loadAccounts().schedulerRules });
  }
  if (req.method === 'POST') {
    return readBody(req, res, (body) => {
      const fresh = loadAccounts();
      fresh.schedulerRules = sanitizeSchedulerRules(body, fresh.schedulerRules);
      store.save('accounts', fresh);
      sendJson(res, 200, { ok: true, rules: fresh.schedulerRules });
    });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleAgentSettings(req, res) {
  if (req.method === 'GET') {
    return sendJson(res, 200, { ok: true, settings: loadModels().agentSettings });
  }
  if (req.method === 'POST') {
    return readBody(req, res, (body) => {
      const fresh = loadModels();
      fresh.agentSettings = sanitizeAgentSettings(body, fresh.agentSettings);
      store.save('models', fresh);
      sendJson(res, 200, { ok: true, settings: fresh.agentSettings });
    });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

// ---------------------------------------------------------------------------
// 调度器 v2：地区匹配 + 额度 + 冷却 + 健康，固定账号 fail-closed
// ---------------------------------------------------------------------------
class ProviderError extends Error {
  constructor(message, status, kind) {
    super(message);
    this.status = status || 0;
    this.kind = kind || null;
  }
}

function classifyError(err) {
  if (err && err.kind) return err.kind;
  const status = (err && err.status) || 0;
  const msg = String((err && err.message) || err || '').toLowerCase();
  if (status === 429 || /quota|rate.?limit|额度|insufficient balance|余额不足|too many requests/.test(msg)) return 'quota';
  if (status === 401 || status === 403 || /unauthorized|invalid api key|鉴权|authentication/.test(msg)) return 'auth';
  if (status >= 500 || status === 0 || /fetch failed|network|econn|etimedout|socket|timeout|超时/.test(msg)) return 'transient';
  return 'provider';
}

function cooldownUntilFor(kind, account, nowMs) {
  if (kind === 'quota') {
    const reset = account && account.quotaResetAt ? Date.parse(account.quotaResetAt) : NaN;
    return nowIso(Number.isFinite(reset) && reset > nowMs ? reset : nowMs + 6 * 3600 * 1000);
  }
  if (kind === 'auth') return nowIso(nowMs + 24 * 3600 * 1000);
  return nowIso(nowMs + 5 * 60 * 1000); // transient / provider：短冷却
}

function regionOk(account, platform, taskRegion) {
  const allowed = PLATFORM_ALLOWED_REGIONS[platform];
  if (allowed) {
    if (!allowed.includes(account.region)) return false;
    if (taskRegion && account.region !== taskRegion) return false;
    return true;
  }
  if (taskRegion && account.region && account.region !== taskRegion) return false;
  return true;
}

function accountUsable(account, platform, taskRegion, nowMs) {
  if (!account.enabled) return false;
  if (account.platform !== platform) return false;
  if (!regionOk(account, platform, taskRegion)) return false;
  if (account.quotaRemaining !== null && account.quotaRemaining !== undefined && account.quotaRemaining <= 0) return false;
  if (account.cooldownUntil && Date.parse(account.cooldownUntil) > nowMs) return false;
  return true;
}

function selectCandidates(accounts, opts) {
  const nowMs = opts.nowMs === undefined ? Date.now() : opts.nowMs;
  const tried = opts.tried || [];
  const rules = opts.rules || { preferredAccountId: null, rotation: 'leastUsed' };
  let pool = (accounts || []).filter((a) => accountUsable(a, opts.platform, opts.region || null, nowMs) && !tried.includes(a.id));
  if (rules.rotation === 'leastUsed') {
    pool = pool.slice().sort((x, y) => (x.callCount - y.callCount) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  } else if (rules.rotation === 'roundRobin' && pool.length > 1) {
    const start = ((opts.rrCursor || 0) % pool.length + pool.length) % pool.length;
    pool = pool.slice(start).concat(pool.slice(0, start));
  }
  // priority：保持账号池插入顺序
  if (rules.preferredAccountId) {
    const idx = pool.findIndex((a) => a.id === rules.preferredAccountId);
    if (idx > 0) {
      const [pref] = pool.splice(idx, 1);
      pool.unshift(pref);
    }
  }
  return pool;
}

// 固定账号校验：缺失/停用/平台不匹配/地区不匹配/额度耗尽/冷却中一律 fail-closed，绝不静默换号
function pinnedCheck(account, platform, taskRegion, nowMs) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  if (!account) return { ok: false, reason: '指定账号不存在（可能已被删除）' };
  if (!account.enabled) return { ok: false, reason: '指定账号「' + account.name + '」已停用' };
  if (account.platform !== platform) return { ok: false, reason: '指定账号平台不匹配（账号是 ' + account.platform + '，任务需要 ' + platform + '）' };
  if (!regionOk(account, platform, taskRegion)) return { ok: false, reason: '指定账号出口地区不匹配（账号地区 ' + (account.region || '未设置') + '）' };
  if (account.quotaRemaining !== null && account.quotaRemaining !== undefined && account.quotaRemaining <= 0) return { ok: false, reason: '指定账号「' + account.name + '」额度已用完' };
  if (account.cooldownUntil && Date.parse(account.cooldownUntil) > now) return { ok: false, reason: '指定账号「' + account.name + '」冷却中（至 ' + account.cooldownUntil + '）' };
  return { ok: true };
}

function recordAttempt(store, accountId, success, nowMs, errKind) {
  const data = store.load('accounts', seedAccounts());
  const account = data.accounts.find((a) => a.id === accountId);
  if (!account) return;
  account.callCount += 1;
  account.lastUsedAt = nowIso(nowMs);
  if (success) {
    account.successCount += 1;
    if (account.quotaRemaining !== null && account.quotaRemaining !== undefined) {
      account.quotaRemaining = Math.max(0, account.quotaRemaining - 1);
    }
  } else {
    account.failureCount += 1;
    if (errKind) account.cooldownUntil = cooldownUntilFor(errKind, account, nowMs);
    if (errKind === 'quota') account.quotaRemaining = 0;
  }
  store.save('accounts', data);
}

// ---------------------------------------------------------------------------
// 供应商适配器（服务端调用；密钥只从环境变量读）
// ---------------------------------------------------------------------------
function defaultSleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function httpJson(fetchImpl, url, options) {
  let res;
  try {
    res = await fetchImpl(url, options);
  } catch (e) {
    throw new ProviderError('网络请求失败：' + e.message, 0, 'transient');
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 非 JSON 响应 */ }
  if (!res.ok) {
    const msg = (json && json.error && (json.error.message || json.error.code)) || (json && json.message) || text.slice(0, 200) || ('HTTP ' + res.status);
    throw new ProviderError('供应商返回错误（HTTP ' + res.status + '）：' + msg, res.status);
  }
  return json;
}

async function chatCompletion(opts) {
  const { fetchImpl, provider, baseUrl, modelName, apiKey, prompt } = opts;
  if (provider === 'anthropic') {
    const json = await httpJson(fetchImpl, (baseUrl || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: modelName || 'claude-sonnet-4-5', max_tokens: 2048, messages: [{ role: 'user', content: prompt }] }),
    });
    const text = json && json.content && json.content[0] && json.content[0].text;
    if (!text) throw new ProviderError('供应商未返回文本内容', 200, 'provider');
    return text;
  }
  let base = baseUrl || '';
  if (!base) {
    if (provider === 'deepseek') base = 'https://api.deepseek.com';
    else if (provider === 'zhipu') base = 'https://open.bigmodel.cn/api/paas/v4';
    else throw new ProviderError('该模型未配置 baseUrl，无法调用', 0, 'provider');
  }
  const model = modelName || (provider === 'deepseek' ? 'deepseek-flash' : provider === 'zhipu' ? 'glm-4-flash' : '');
  const json = await httpJson(fetchImpl, base.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
  });
  const text = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!text) throw new ProviderError('供应商未返回文本内容', 200, 'provider');
  return text;
}

async function zhipuImage(opts) {
  const base = (opts.baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
  const json = await httpJson(opts.fetchImpl, base + '/images/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.apiKey },
    body: JSON.stringify({ model: opts.modelName || 'cogview-3-flash', prompt: opts.prompt }),
  });
  const url = json && json.data && json.data[0] && json.data[0].url;
  if (!url) throw new ProviderError('智谱生图未返回图片链接', 200, 'provider');
  return url;
}

async function zhipuVideo(opts) {
  const base = (opts.baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.apiKey };
  const body = { model: opts.modelName || 'cogvideox-flash', prompt: opts.prompt };
  if (opts.imageUrl && /^https?:\/\//.test(opts.imageUrl)) body.image_url = opts.imageUrl;
  if (opts.durationSeconds) body.duration = opts.durationSeconds >= 8 ? 10 : 5;
  const submit = await httpJson(opts.fetchImpl, base + '/videos/generations', {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const taskId = submit && (submit.id || (submit.data && submit.data.id));
  if (!taskId) throw new ProviderError('智谱视频提交未返回任务 id', 200, 'provider');
  const pollMs = opts.pollMs || 5000;
  const deadlineMs = opts.deadlineMs || 5 * 60 * 1000;
  const sleep = opts.sleep || defaultSleep;
  const started = Date.now();
  for (;;) {
    await sleep(pollMs);
    const elapsed = Date.now() - started;
    if (opts.onProgress) opts.onProgress(Math.min(90, Math.floor((elapsed / deadlineMs) * 90)));
    const json = await httpJson(opts.fetchImpl, base + '/async-result/' + encodeURIComponent(taskId), { method: 'GET', headers });
    const status = json && json.task_status;
    if (status === 'SUCCESS') {
      const url = json.video_result && json.video_result[0] && json.video_result[0].url;
      if (!url) throw new ProviderError('智谱视频完成但未返回链接', 200, 'provider');
      return url;
    }
    if (status === 'FAIL') throw new ProviderError('智谱视频生成失败', 200, 'provider');
    if (elapsed > deadlineMs) throw new ProviderError('智谱视频生成超时（5 分钟未完成）', 0, 'transient');
  }
}

function resolveKey(account, model, platform, provider, env) {
  const e = env || process.env;
  const refs = [
    account && account.credentialRef,
    model && model.credentialRef,
    DEFAULT_ENV_BY_PLATFORM[platform],
    DEFAULT_ENV_BY_PROVIDER[provider],
  ].filter(Boolean);
  for (const ref of refs) {
    if (e[ref]) return { key: e[ref], ref };
  }
  return { key: '', ref: refs[0] || '' };
}

function providerPlatform(provider) {
  if (provider === 'deepseek') return 'deepseek';
  if (provider === 'zhipu') return 'zhipu';
  if (provider === 'muse') return 'muse';
  if (provider === 'dreamina') return 'dreamina';
  return 'other';
}

function pickModel(models, predicate) {
  return models.find((m) => m.enabled && predicate(m)) || null;
}

// 生成计划：平台/供应商/模型/提示词/参考图/时长/地区，全部从画布与配置推导
function planGeneration(store, node, kind) {
  const canvas = store.load('canvas', seedCanvas());
  const modelsData = store.load('models', seedModels());
  const models = modelsData.models;
  const content = parseContent(node);
  const plan = {
    kind, platform: 'zhipu', provider: 'zhipu', model: null,
    prompt: '', referenceImage: null, durationSeconds: null,
    region: content.region || null, sourceText: '',
  };
  if (kind === 'text' || kind === 'model') {
    plan.model = (content.modelId && models.find((m) => m.id === content.modelId))
      || pickModel(models, (m) => m.provider === 'deepseek');
    plan.provider = plan.model ? plan.model.provider : 'deepseek';
    plan.platform = providerPlatform(plan.provider);
    plan.prompt = node.prompt || upstreamText(canvas, node.id);
  } else if (kind === 'compress') {
    plan.model = (content.modelId && models.find((m) => m.id === content.modelId))
      || pickModel(models, (m) => m.provider === 'deepseek');
    plan.provider = plan.model ? plan.model.provider : 'deepseek';
    plan.platform = providerPlatform(plan.provider);
    plan.sourceText = (content.sourceText && content.sourceText.trim()) ? content.sourceText : upstreamText(canvas, node.id);
    const level = COMPRESSION_LEVELS.includes(content.compressionLevel) ? content.compressionLevel : 'standard';
    plan.prompt = COMPRESSION_INSTRUCTIONS[level] + '\n只输出压缩后的文字，不要解释。\n\n' + plan.sourceText;
  } else if (kind === 'image') {
    plan.platform = content.platform || 'zhipu';
    plan.model = (content.modelId && models.find((m) => m.id === content.modelId))
      || pickModel(models, (m) => m.provider === 'zhipu' && /cogview/i.test(m.modelName || ''));
    plan.provider = plan.model ? plan.model.provider : 'zhipu';
    plan.prompt = node.prompt || upstreamText(canvas, node.id);
  } else if (kind === 'video') {
    plan.platform = content.platform || 'zhipu';
    plan.model = (content.videoModelId && models.find((m) => m.id === content.videoModelId))
      || pickModel(models, (m) => m.provider === 'zhipu' && /cogvideo/i.test(m.modelName || ''));
    plan.provider = plan.model ? plan.model.provider : 'zhipu';
    plan.prompt = node.prompt || upstreamText(canvas, node.id);
    plan.referenceImage = upstreamImage(canvas, node.id);
    plan.durationSeconds = upstreamStoryboardDuration(canvas, node.id);
  }
  return plan;
}

function jobKindForNode(node, kindOverride) {
  if (['text', 'image', 'video', 'compress'].includes(kindOverride)) return kindOverride;
  if (node.nodeType === 'text') return 'text';
  if (node.nodeType === 'model') return 'model';
  if (node.nodeType === 'compress') return 'compress';
  if (node.nodeType === 'image') return 'image';
  if (node.nodeType === 'video') return 'video';
  return null;
}

function updateNode(store, nodeId, mutate) {
  const canvas = store.load('canvas', seedCanvas());
  const node = findNode(canvas, nodeId);
  if (!node) return null;
  mutate(node);
  store.save('canvas', canvas);
  return node;
}

function updateJob(store, jobId, patch) {
  const data = store.load('jobs', seedJobs());
  const job = data.jobs.find((j) => j.id === jobId);
  if (!job) return null;
  Object.assign(job, patch, { updatedAt: nowIso() });
  store.save('jobs', data);
  return job;
}

function createJob(store, nodeId, kindOverride) {
  const canvas = store.load('canvas', seedCanvas());
  const node = findNode(canvas, nodeId);
  if (!node) throw new ProviderError('节点不存在', 404, 'provider');
  const kind = jobKindForNode(node, kindOverride);
  if (!kind || !GENERATABLE.includes(node.nodeType)) throw new ProviderError('该节点类型不支持生成', 400, 'provider');
  const plan = planGeneration(store, node, kind);
  const data = store.load('jobs', seedJobs());
  const job = {
    id: nextId(data, 'j'), nodeId, kind, platform: plan.platform,
    status: 'queued', progress: 0, attempts: 0, accountIdsTried: [],
    accountId: null, attemptLog: [], result: null, error: null,
    reason: null, degradedFrom: null, createdAt: nowIso(), updatedAt: nowIso(),
  };
  data.jobs.push(job);
  store.save('jobs', data);
  updateNode(store, nodeId, (n) => { n.status = 'running'; n.error = null; });
  return job;
}

async function runAdapter(plan, apiKey, opts, onProgress) {
  const fetchImpl = opts.fetchImpl || fetch;
  const model = plan.model || {};
  if (plan.kind === 'text' || plan.kind === 'model' || plan.kind === 'compress') {
    if (plan.provider === 'muse' || plan.provider === 'dreamina') {
      throw new ProviderError('该供应商暂未接入真实生成（待 Muse 驱动）', 0, 'provider');
    }
    return chatCompletion({
      fetchImpl, provider: plan.provider, baseUrl: model.baseUrl,
      modelName: model.modelName, apiKey, prompt: plan.prompt,
    });
  }
  if (plan.kind === 'image') {
    if (plan.platform !== 'zhipu') throw new ProviderError('该平台生图暂未接入真实生成', 0, 'provider');
    return zhipuImage({ fetchImpl, baseUrl: model.baseUrl, modelName: model.modelName, apiKey, prompt: plan.prompt });
  }
  if (plan.kind === 'video') {
    if (plan.platform !== 'zhipu') throw new ProviderError('该平台生视频暂未接入真实生成', 0, 'provider');
    return zhipuVideo({
      fetchImpl, baseUrl: model.baseUrl, modelName: model.modelName, apiKey,
      prompt: plan.prompt, imageUrl: plan.referenceImage, durationSeconds: plan.durationSeconds,
      pollMs: opts.pollMs, deadlineMs: opts.deadlineMs, sleep: opts.sleep, onProgress,
    });
  }
  throw new ProviderError('未知生成类型', 0, 'provider');
}

function failJob(store, job, reason) {
  updateJob(store, job.id, { status: 'failed', progress: 100, error: reason });
  updateNode(store, job.nodeId, (n) => { n.status = 'failed'; n.error = reason; });
  return store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
}

function succeedJob(store, job, plan, result, accountId) {
  updateJob(store, job.id, { status: 'success', progress: 100, result, accountId, error: null });
  updateNode(store, job.nodeId, (n) => {
    n.status = 'success';
    n.error = null;
    n.result = result;
    if (plan.kind === 'compress') {
      const c = parseContent(n);
      c.compressedText = result;
      c.originalLength = (plan.sourceText || '').length;
      c.resultLength = result.length;
      n.content = serializeContent(c);
    }
    if (plan.kind === 'video') {
      const c = parseContent(n);
      const freshJob = store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
      if (freshJob && freshJob.degradedFrom) c.accountNotice = '主平台不可用，已降级到智谱生成';
      else if (freshJob && freshJob.attempts > 1) c.accountNotice = '已自动切换账号重试成功';
      else delete c.accountNotice;
      n.content = serializeContent(c);
    }
  });
  return store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
}

// 一次生成尝试序列：固定账号 fail-closed；否则按调度顺序逐个尝试，失败换号整任务重跑
async function attemptSequence(store, job, plan, pinnedId, opts, isDegrade) {
  const nowMs = opts.nowMs === undefined ? Date.now() : opts.nowMs;
  const accountsData = store.load('accounts', seedAccounts());
  const accounts = accountsData.accounts;
  const rules = accountsData.schedulerRules;
  let candidates;
  if (pinnedId && !isDegrade) {
    const account = accounts.find((a) => a.id === pinnedId) || null;
    const chk = pinnedCheck(account, plan.platform, plan.region, nowMs);
    if (!chk.ok) return { ok: false, pinned: true, reason: '指定账号不可用：' + chk.reason };
    candidates = [account];
  } else {
    const freshJob = store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
    candidates = selectCandidates(accounts, {
      platform: plan.platform, region: plan.region, rules,
      tried: freshJob ? freshJob.accountIdsTried : [], nowMs, rrCursor: accountsData.rrCursor,
    });
    if (rules.rotation === 'roundRobin' && candidates.length > 0) {
      const fresh = store.load('accounts', seedAccounts());
      fresh.rrCursor = (fresh.rrCursor || 0) + 1;
      store.save('accounts', fresh);
    }
  }
  if (candidates.length === 0) {
    const anyPlatform = accounts.some((a) => a.platform === plan.platform);
    return {
      ok: false,
      reason: anyPlatform
        ? '没有可用的 ' + plan.platform + ' 账号（可能额度用完、冷却中、已停用或地区不匹配）'
        : '账号池里没有 ' + plan.platform + ' 平台的账号',
    };
  }
  let lastError = null;
  let sawNoKey = null;
  for (const account of candidates) {
    const keyInfo = resolveKey(account, plan.model, plan.platform, plan.provider, opts.env);
    if (!keyInfo.key) {
      sawNoKey = keyInfo.ref;
      const data = store.load('jobs', seedJobs());
      const j = data.jobs.find((x) => x.id === job.id);
      j.attemptLog.push({ accountId: account.id, accountName: account.name, outcome: 'no-key', reason: '未配置密钥：环境变量 ' + (keyInfo.ref || '（无）') + ' 为空' });
      j.updatedAt = nowIso();
      store.save('jobs', data);
      continue;
    }
    const data = store.load('jobs', seedJobs());
    const j = data.jobs.find((x) => x.id === job.id);
    j.attempts += 1;
    j.accountIdsTried.push(account.id);
    j.accountId = account.id;
    j.status = 'running';
    j.progress = Math.max(j.progress, 10);
    j.updatedAt = nowIso();
    store.save('jobs', data);
    try {
      const result = await runAdapter(plan, keyInfo.key, opts, (p) => {
        updateJob(store, job.id, { progress: Math.max(10, p) });
      });
      recordAttempt(store, account.id, true, opts.nowMs === undefined ? Date.now() : opts.nowMs, null);
      const d2 = store.load('jobs', seedJobs());
      const j2 = d2.jobs.find((x) => x.id === job.id);
      j2.attemptLog.push({ accountId: account.id, accountName: account.name, outcome: 'success', reason: '' });
      store.save('jobs', d2);
      return { ok: true, result, accountId: account.id };
    } catch (err) {
      const kind = classifyError(err);
      recordAttempt(store, account.id, false, opts.nowMs === undefined ? Date.now() : opts.nowMs, kind);
      const d2 = store.load('jobs', seedJobs());
      const j2 = d2.jobs.find((x) => x.id === job.id);
      j2.attemptLog.push({ accountId: account.id, accountName: account.name, outcome: kind, reason: err.message });
      store.save('jobs', d2);
      lastError = err;
      if (pinnedId && !isDegrade) {
        return { ok: false, pinned: true, reason: '指定账号调用失败：' + err.message };
      }
    }
  }
  const triedJob = store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
  const triedNames = (triedJob ? triedJob.attemptLog : []).map((a) => a.accountName + '（' + a.outcome + '）').join('、');
  if (sawNoKey && !lastError) {
    return { ok: false, reason: '未配置密钥：请在服务端环境变量设置 ' + sawNoKey + ' 后重试' };
  }
  return {
    ok: false,
    reason: '所有可用账号都失败了' + (triedNames ? '（已试：' + triedNames + '）' : '') + (lastError ? '；最后错误：' + lastError.message : ''),
  };
}

async function executeJob(store, jobId, opts) {
  const o = opts || {};
  const data = store.load('jobs', seedJobs());
  const job = data.jobs.find((j) => j.id === jobId);
  if (!job) return null;
  if (['success', 'failed'].includes(job.status)) return job;
  const canvas = store.load('canvas', seedCanvas());
  const node = findNode(canvas, job.nodeId);
  if (!node) return failJob(store, job, '节点已被删除');
  const plan = planGeneration(store, node, job.kind);

  // GPU / 登录态平台：诚实排队，等 Muse 驱动（第二阶段）
  if (GPU_PLATFORMS.includes(plan.platform)) {
    updateJob(store, job.id, { status: 'queued', reason: 'GPU 后端待接入（Muse 驱动）' });
    updateNode(store, job.nodeId, (n) => { n.status = 'running'; n.error = 'GPU 后端待接入（Muse 驱动），任务已排队'; });
    return store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
  }
  if (LOGIN_STUB_PLATFORMS.includes(plan.platform) || plan.provider === 'muse' || plan.provider === 'dreamina') {
    updateJob(store, job.id, { status: 'queued', reason: '平台登录态后端待接入（Muse 驱动）' });
    updateNode(store, job.nodeId, (n) => { n.status = 'running'; n.error = '平台登录态后端待接入（Muse 驱动），任务已排队'; });
    return store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
  }
  if (plan.kind === 'compress' && !plan.sourceText.trim()) {
    return failJob(store, job, '没有可压缩的文本：请填写原文或连接上游节点');
  }
  if (plan.kind !== 'compress' && !plan.prompt.trim()) {
    return failJob(store, job, '提示词为空：请填写节点提示词或连接上游节点');
  }

  updateJob(store, job.id, { status: 'running', progress: 5, platform: plan.platform });
  const pinnedId = findPinnedAccountId(canvas, job.nodeId);
  let res = await attemptSequence(store, job, plan, pinnedId, o, false);
  if (res.ok) return succeedJob(store, job, plan, res.result, res.accountId);

  // 降级：视频主平台全灭 -> 一次性降级智谱（固定账号不降级，fail-closed）
  if (!res.pinned && plan.kind === 'video' && VIDEO_FALLBACK[plan.platform]) {
    const fallbackPlatform = VIDEO_FALLBACK[plan.platform];
    const modelsData = store.load('models', seedModels());
    const fallbackPlan = Object.assign({}, plan, {
      platform: fallbackPlatform, provider: 'zhipu',
      model: pickModel(modelsData.models, (m) => m.provider === 'zhipu' && /cogvideo/i.test(m.modelName || '')),
    });
    updateJob(store, job.id, { degradedFrom: plan.platform });
    const res2 = await attemptSequence(store, job, fallbackPlan, null, o, true);
    if (res2.ok) return succeedJob(store, job, fallbackPlan, res2.result, res2.accountId);
    return failJob(store, job, res.reason + '；降级到智谱也失败：' + res2.reason);
  }
  return failJob(store, job, res.reason);
}

function handleGenerate(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  return readBody(req, res, (body) => {
    try {
      const job = createJob(store, asStr(body.nodeId, 100), body.kind);
      sendJson(res, 200, { ok: true, jobId: job.id, job });
      setImmediate(() => {
        executeJob(store, job.id).catch((e) => {
          try { failJob(store, job, '生成执行异常：' + e.message); } catch (e2) { /* 忽略 */ }
        });
      });
    } catch (e) {
      sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  });
}

function handleJobs(req, res, id) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  const data = loadJobs();
  if (id) {
    const job = data.jobs.find((j) => j.id === id);
    if (!job) return sendJson(res, 404, { ok: false, error: '任务不存在' });
    return sendJson(res, 200, { ok: true, job });
  }
  return sendJson(res, 200, { ok: true, jobs: data.jobs.slice(-50).reverse() });
}

// __ROUTES_EXTRA__

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = url.pathname;

  if (!requireAuth(req, res)) return;

  if (req.method === 'GET' && pathname === '/') {
    return serveFile(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, time: new Date().toISOString() });
  }
  if (pathname === '/api/video/state') return handleState(req, res, 'video');
  if (pathname === '/api/image/state') return handleState(req, res, 'image');
  if (pathname === '/api/canvas/state') return handleCanvasState(req, res);
  if (pathname === '/api/accounts') return handleAccounts(req, res, null);
  let m = pathname.match(/^\/api\/accounts\/([^/]+)$/);
  if (m) return handleAccounts(req, res, decodeURIComponent(m[1]));
  if (pathname === '/api/models') return handleModels(req, res, null);
  m = pathname.match(/^\/api\/models\/([^/]+)$/);
  if (m) return handleModels(req, res, decodeURIComponent(m[1]));
  if (pathname === '/api/scheduler/rules') return handleSchedulerRules(req, res);
  if (pathname === '/api/agent/settings') return handleAgentSettings(req, res);
  if (pathname === '/api/generate') return handleGenerate(req, res);
  if (pathname === '/api/jobs') return handleJobs(req, res, null);
  m = pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (m) return handleJobs(req, res, decodeURIComponent(m[1]));
  // __ROUTES_DISPATCH__
  res.writeHead(404);
  res.end('Not found');
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('创作工作台已启动: http://' + HOST + ':' + PORT + ' (视频 ' + FILES.video + ' / 生图 ' + FILES.image + ' / 画布 ' + FILES.canvas + ')');
  });
}

// __EXPORTS__
module.exports = {
  createFileStore, createMemoryStore, seedCanvas, seedAccounts, seedModels, seedJobs,
  nextId, parseContent, serializeContent, findNode, upstreamNodes, upstreamText,
  upstreamImage, upstreamStoryboardDuration, findPinnedAccountId,
  sanitizeCanvas, sanitizeNode, publicCanvas,
  maskAccount, maskModel, sanitizeAccountInput, sanitizeModelInput,
  sanitizeAgentSettings, sanitizeSchedulerRules, isAuthorized,
  NODE_TYPES, PLATFORMS, PROVIDERS, PLATFORM_ALLOWED_REGIONS, GENERATABLE,
  ProviderError, classifyError, cooldownUntilFor, regionOk, accountUsable,
  selectCandidates, pinnedCheck, recordAttempt, resolveKey,
  chatCompletion, zhipuImage, zhipuVideo, planGeneration, jobKindForNode,
  createJob, executeJob, attemptSequence, updateNode, updateJob,
};
