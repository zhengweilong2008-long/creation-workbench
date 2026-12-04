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
};
