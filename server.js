// 创作工作台 — 零依赖 Node.js 服务（视频 + 生图 + 无限画布，三合一）
// 视频/生图区只做记录与跟踪（video.json / image.json，行为不变）。
// 画布区（canvas.json / accounts.json / models.json / jobs.json）：
// 节点连线编排 + 账号池统一调度 + 服务端真实生成（DeepSeek 文本、智谱生图/生视频）
// + 许愿代理（规划/确认/执行/撤销）。密钥只从环境变量读，数据文件里只存环境变量名。
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFile } = require('child_process');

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
  projects: process.env.PROJECTS_DATA_FILE || path.join(DATA_DIR, 'projects.json'),
  assets: process.env.ASSETS_DATA_FILE || path.join(DATA_DIR, 'assets.json'),
  brain: process.env.BRAIN_DATA_FILE || path.join(DATA_DIR, 'brain.json'),
  relay: process.env.RELAY_DATA_FILE || path.join(DATA_DIR, 'relay.json'),
};
// 多项目画布：canvases/<projectId>.json；合成/音频产物：outputs/
const CANVASES_DIR = process.env.CANVASES_DIR || path.join(DATA_DIR, 'canvases');
const OUTPUTS_DIR = process.env.OUTPUTS_DIR || path.join(DATA_DIR, 'outputs');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 20 * 1024 * 1024; // 20MB（手机原图 base64 后约 1.37 倍，10MB 会误杀 8MB 照片；前端另做压缩）
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';

// ---------------------------------------------------------------------------
// 常量与枚举
// ---------------------------------------------------------------------------
const NODE_TYPES = ['text', 'image', 'video', 'model', 'compress', 'storyboard', 'account', 'audio', 'compose', 'upload'];
const NODE_TYPE_LABELS = {
  text: '文本提示词', image: '参考图像', video: 'AI 视频生成', model: '模型 / LLM',
  compress: '文本压缩', storyboard: '分镜脚本', account: '账号',
  audio: '音频生成', compose: '视频合成', upload: '上传素材',
};
/* default node sizes scaled x1.3 (user 2026-12-05) */
const NODE_DEFAULT_SIZE = {
  text: { width: 300, height: 196 }, image: { width: 300, height: 300 },
  video: { width: 340, height: 380 }, model: { width: 320, height: 260 },
  compress: { width: 320, height: 300 }, storyboard: { width: 360, height: 340 },
  account: { width: 300, height: 220 },
  audio: { width: 300, height: 160 }, compose: { width: 360, height: 300 },
  upload: { width: 300, height: 260 },
};
const NODE_STATUSES = ['idle', 'running', 'success', 'failed'];
const GENERATABLE = ['text', 'model', 'compress', 'image', 'video', 'audio', 'compose'];
const NODE_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'];
const GROUP_COLORS = ['pink', 'purple', 'blue', 'cyan', 'green', 'yellow', 'orange', 'coral', 'gray'];
const ASSET_TYPES = ['image', 'video', 'audio', 'text'];
const ASSET_PRESET_TAGS = ['人物', '场景', '物品', '风格', '音效', '3D-BOX'];
const ASSET_MAX_BYTES = 8 * 1024 * 1024;
// 上下游分支矩阵（成片管线）：源类型 -> 合法下游类型。upload 按媒体类型另算。
// 分支用途：视频->视频=续接（喂尾帧）、视频->文本=反推、图片->视频=图生视频、视频/音频->合成=拼成片。
// LibTV 网页实测校准（2026-12-05，实际拉线）：音频->图片/文本拒连、视频->图片拒连、
// 视频->音频可连（提取音轨）、图片/音频/文本->分镜可连、视频->分镜拒连（最终实测 9 次全拒+菜单禁用）、合成->视频/文本/图片/音频/分镜拒连、
// 合成->合成可连（成片续接）。图片->音频可连（网页实测能连，2026-12-05 用户裁定跟 LibTV 一样改成能连，音频面板显示图片参考）。分镜上游=文本/图片/音频；分镜产出保留图片/视频/文本。音频->音频可连（音色参考，最终实测）；成环在连线时拒连（最终实测两节点环与长环均拒）。
const CONNECTION_MATRIX = {
  text: ['image', 'video', 'audio', 'storyboard', 'text', 'model', 'compress'],
  storyboard: ['image', 'video', 'text'],
  image: ['video', 'image', 'compose', 'text', 'model', 'storyboard', 'audio'],
  video: ['video', 'text', 'audio', 'compose'],
  audio: ['video', 'compose', 'storyboard', 'audio'],
  compose: ['compose'],
  account: ['image', 'video', 'audio', 'text'],
  model: ['text'],
  compress: ['text'],
  upload: [],
};
const UPLOAD_DOWNSTREAM = {
  image: ['video', 'image', 'text', 'compose', 'model', 'storyboard', 'audio'],
  video: ['compose', 'video', 'text'],
  audio: ['compose', 'video', 'storyboard', 'audio'],
};
const BRANCH_LABELS = {
  'video>video': '续接下一段', 'video>text': '反推描述', 'video>audio': '提取音轨', 'video>compose': '拼成片',
  'image>video': '图生视频', 'image>image': '图生图', 'image>text': '看图说话', 'image>compose': '作封面', 'image>model': '看图输入', 'image>storyboard': '参考定镜', 'image>audio': '图片参考配乐',
  'text>image': '文生图', 'text>video': '文生视频', 'text>audio': '配音', 'text>storyboard': '拆分镜', 'text>text': '续写', 'text>model': '输入模型', 'text>compress': '压缩文本',
  'storyboard>image': '逐镜参考图', 'storyboard>video': '逐镜生成', 'storyboard>text': '台词',
  'audio>video': '加音轨', 'audio>compose': '进成片音轨', 'audio>storyboard': '台词定镜', 'audio>audio': '音色参考',
  'compose>compose': '成片续接',
  'account>image': '固定账号', 'account>video': '固定账号', 'account>audio': '固定账号', 'account>text': '固定账号',
  'model>text': '模型输出', 'compress>text': '压缩后',
};
const PLATFORMS = ['dola', 'muse', 'doubao', 'dreamina', 'zhipu', 'deepseek', 'kaggle', 'modelscope', 'colab', 'other'];
const PROVIDERS = ['dola', 'deepseek', 'zhipu', 'openai', 'anthropic', 'muse', 'dreamina', 'antling', 'workbuddy'];
// 地区绑定平台：账号 region 必须落在允许集内（一个账号固定一个出口地区，不来回换）
const PLATFORM_ALLOWED_REGIONS = {
  doubao: ['JP', 'DE'], dola: ['JP', 'DE'],
  muse: ['US', 'SG', 'CA'], dreamina: ['US', 'SG', 'CA'],
};
const GPU_PLATFORMS = ['kaggle', 'modelscope', 'colab'];
const LOGIN_STUB_PLATFORMS = ['doubao', 'dreamina', 'muse'];
const DEFAULT_ENV_BY_PLATFORM = { deepseek: 'DEEPSEEK_API_KEY', zhipu: 'ZHIPU_API_KEY', dola: 'DOLA_GATEWAY_URL' };
const DEFAULT_ENV_BY_PROVIDER = {
  deepseek: 'DEEPSEEK_API_KEY', zhipu: 'ZHIPU_API_KEY', dola: 'DOLA_GATEWAY_URL',
  openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY',
  antling: 'ANT_LING_API_KEY', workbuddy: 'WORKBUDDY_API_KEY',
};
// 视频只走 Dola Seedance（用户定）：无智谱兜底，Dola 不可用时明确报错
const VIDEO_FALLBACK = {};
const DOLA_GATEWAY_DEFAULT = 'http://127.0.0.1:18080';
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
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function createFileStore(files) {
  function resolveFile(name) {
    if (name.startsWith('canvas:')) {
      const id = name.slice('canvas:'.length);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('非法项目 id');
      return path.join(CANVASES_DIR, id + '.json');
    }
    if (!files[name]) throw new Error('存储未注册: ' + name + '（先在 FILES 里登记，禁止静默丢数据）');
    return files[name];
  }
  return {
    load(name, fallback) {
      const file = resolveFile(name);
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (e) {
        return JSON.parse(JSON.stringify(fallback)); // 文件不存在：正常回退种子
      }
      try {
        return JSON.parse(text);
      } catch (e) {
        // 文件损坏：隔离原文件留证并打日志，绝不静默回退后被下一次保存覆盖成空数据
        const quarantine = file + '.corrupt-' + Date.now();
        try { fs.renameSync(file, quarantine); } catch (e2) { /* 隔离失败也要继续 */ }
        console.error('[data-corrupt] ' + file + ' 解析失败，已隔离到 ' + quarantine + '：' + e.message);
        return JSON.parse(JSON.stringify(fallback));
      }
    },
    save(name, data) {
      const file = resolveFile(name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      atomicWriteJson(file, data);
    },
    exists(name) { return fs.existsSync(resolveFile(name)); },
    remove(name) {
      try { fs.unlinkSync(resolveFile(name)); } catch (e) { /* 不存在即视为已删 */ }
    },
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
    remove(name) { delete data[name]; },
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
    groups: [],
    counters: {},
  };
}

function emptyCanvas() {
  return { nodes: [], edges: [], viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, groups: [], counters: {} };
}

function seedProjects() {
  return { projects: [], counters: {}, seeded: false };
}

function seedAccounts() {
  const base = {
    credentialKind: 'apiKey', region: '', exitId: '', enabled: true,
    quotaRemaining: null, quotaResetAt: null, cooldownUntil: null,
    callCount: 0, successCount: 0, failureCount: 0, lastUsedAt: null, note: '',
  };
  return {
    accounts: [
      Object.assign({}, base, { id: 'a_seed_dola', name: 'Dola 池（dola-1）', platform: 'dola', credentialKind: 'platformLogin', credentialRef: 'DOLA_GATEWAY_URL', region: 'DE', note: 'Seedream 生图 / Seedance 生视频，经本机 Dola 池网关' }),
      Object.assign({}, base, { id: 'a_seed_deepseek', name: 'DeepSeek 默认账号', platform: 'deepseek', credentialRef: 'DEEPSEEK_API_KEY' }),
      Object.assign({}, base, { id: 'a_seed_zhipu', name: '智谱默认账号', platform: 'zhipu', credentialRef: 'ZHIPU_API_KEY' }),
      Object.assign({}, base, { id: 'a_seed_workbuddy', name: 'WorkBuddy 网关（免费 DeepSeek/GLM）', platform: 'workbuddy', credentialRef: 'WORKBUDDY_API_KEY', note: '经 Tailscale 固定地址调用本机网关' }),
      Object.assign({}, base, { id: 'a_seed_antling', name: '蚂蚁百灵默认账号', platform: 'antling', credentialRef: 'ANT_LING_API_KEY' }),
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
      { id: 'm_seed_dola_image_auto', provider: 'dola', displayName: 'Dola Seedream（跟随 Dola 当前选择，生图）', modelName: 'seedream-auto', baseUrl: '', credentialRef: 'DOLA_GATEWAY_URL', enabled: true },
      { id: 'm_seed_dola_image', provider: 'dola', displayName: 'Dola Seedream 5.0 Pro（生图）', modelName: 'seedream-5.0-pro', baseUrl: '', credentialRef: 'DOLA_GATEWAY_URL', enabled: true },
      { id: 'm_seed_dola_image_45', provider: 'dola', displayName: 'Dola Seedream 4.5（生图）', modelName: 'seedream-4.5', baseUrl: '', credentialRef: 'DOLA_GATEWAY_URL', enabled: true },
      { id: 'm_seed_dola_video', provider: 'dola', displayName: 'Dola Seedance 2.0（生视频）', modelName: 'seedance-2.0-fast', baseUrl: '', credentialRef: 'DOLA_GATEWAY_URL', enabled: true },
      { id: 'm_seed_deepseek', provider: 'deepseek', displayName: 'DeepSeek Flash', modelName: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', credentialRef: 'DEEPSEEK_API_KEY', enabled: true },
      { id: 'm_seed_zhipu_image', provider: 'zhipu', displayName: '智谱 CogView-3-Flash（生图）', modelName: 'cogview-3-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true },
      { id: 'm_seed_zhipu_video', provider: 'zhipu', displayName: '智谱 CogVideoX-Flash（生视频）', modelName: 'cogvideox-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true },
      { id: 'm_seed_zhipu_chat', provider: 'zhipu', displayName: '智谱 GLM-4-Flash（文本）', modelName: 'glm-4-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true },
      { id: 'm_seed_zhipu_vision', provider: 'zhipu', displayName: '智谱 GLM-4V-Flash（看图）', modelName: 'glm-4v-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true },
      { id: 'm_seed_zhipu_tts', provider: 'zhipu', displayName: '智谱 GLM-TTS（语音合成）', modelName: 'glm-tts', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true },
      { id: 'm_seed_antling', provider: 'antling', displayName: '百灵 Ling-3.2-Flash（文本/看图）', modelName: 'Ling-3.2-flash', baseUrl: 'https://api.ant-ling.com/v1', credentialRef: 'ANT_LING_API_KEY', enabled: true },
      { id: 'm_seed_workbuddy_ds', provider: 'workbuddy', displayName: 'DeepSeek-V4.1-Flash（WorkBuddy 免费）', modelName: 'deepseek-v4.1-flash', baseUrl: '', credentialRef: 'WORKBUDDY_API_KEY', enabled: true },
      { id: 'm_seed_workbuddy_glm', provider: 'workbuddy', displayName: 'GLM-5.3-Flash（WorkBuddy 看图）', modelName: 'glm-5.3-flash', baseUrl: '', credentialRef: 'WORKBUDDY_API_KEY', enabled: true },
    ],
    agentSettings: { modelId: 'm_seed_workbuddy_ds', defaultMode: 'confirm', defaultFrameCount: 6, systemPrompt: '', planners: defaultPlanners(), bridgeTimeoutSec: 120, loopEnabled: true, maxWishRounds: 4, maxWishGenerations: 8, qaEnabled: true },
    counters: {},
  };
}

function seedJobs() {
  return { jobs: [], wishes: [], counters: {} };
}

function seedAssets() {
  return { assets: [], folders: [], tags: [], historyStars: {}, historyDeleted: {}, counters: {} };
}

const SEEDS = { accounts: seedAccounts, models: seedModels, jobs: seedJobs, assets: seedAssets, brain: () => ({ sessions: {} }), relay: () => ({ primed: {} }) };

function ensureDataFiles(store) {
  for (const name of Object.keys(SEEDS)) {
    if (!store.exists(name)) store.save(name, SEEDS[name]());
  }
  ensureDolaSeeds(store);
  ensureProjects(store);
  // 启动自检：每个注册存储做一次读→写回往返，坏了立刻在日志和 /api/health 里喊出来，不许带病运行
  STORE_HEALTH.checkedAt = nowIso();
  STORE_HEALTH.bad = [];
  for (const name of Object.keys(FILES)) {
    try {
      const data = store.load(name, SEEDS[name] ? SEEDS[name]() : {});
      store.save(name, data);
    } catch (e) {
      STORE_HEALTH.bad.push(name + ': ' + e.message);
      console.error('[store-health] ' + name + ' 自检失败: ' + e.message);
    }
  }
}

const STORE_HEALTH = { checkedAt: null, bad: [] };

// 旧数据迁移：补 Dola 池账号与 Seedream/Seedance 模型种子（已存在则不动）
function ensureDolaSeeds(store) {
  const accountsData = store.load('accounts', seedAccounts());
  if (Array.isArray(accountsData.accounts)) {
    const missing = seedAccounts().accounts.filter((a) => ['dola', 'workbuddy', 'antling'].includes(a.platform) && !accountsData.accounts.some((x) => x.id === a.id));
    if (missing.length) { accountsData.accounts = missing.concat(accountsData.accounts); store.save('accounts', accountsData); }
  }
  const modelsData = store.load('models', seedModels());
  if (Array.isArray(modelsData.models)) {
    const seeds = seedModels().models.filter((m) => ['dola', 'antling', 'workbuddy'].includes(m.provider) && !modelsData.models.some((x) => x.id === m.id));
    if (seeds.length) { modelsData.models = seeds.concat(modelsData.models); store.save('models', modelsData); }
  }
  // 默认模型迁移：旧默认是付费 DeepSeek 官方，2026-12-05 起默认走 WorkBuddy 免费 DeepSeek
  if (modelsData.agentSettings && modelsData.agentSettings.modelId === 'm_seed_deepseek'
      && modelsData.models.some((x) => x.id === 'm_seed_workbuddy_ds')) {
    modelsData.agentSettings.modelId = 'm_seed_workbuddy_ds';
    store.save('models', modelsData);
  }
}

// ---------------------------------------------------------------------------
// 多项目层：projects.json 索引 + canvases/<projectId>.json 按项目存画布。
// 旧单画布（canvas.json / 内存 canvas 键）自动迁移为第一个项目「未命名项目 1」，
// 旧文件保留不删（回滚兜底），迁移后以 canvases/ 下文件为准。
// ---------------------------------------------------------------------------
function ensureProjects(store) {
  /* 示例项目只在首次运行（projects 文件不存在）时生成一次；
     种过后 seeded=true 持久标记，用户删光保持空列表，不再重生。
     旧存储迁移：projects 文件已存在即视为已种（哪怕列表为空）。 */
  if (store.exists('projects')) {
    const data = store.load('projects', seedProjects());
    if (!Array.isArray(data.projects)) data.projects = [];
    if (!data.seeded) { data.seeded = true; store.save('projects', data); }
    return data;
  }
  const data = seedProjects();
  data.seeded = true;
  const now = nowIso();
  const first = {
    id: nextId(data, 'p'), name: '未命名项目 1',
    createdAt: now, updatedAt: now, cover: null,
  };
  const legacy = store.exists('canvas') ? store.load('canvas', seedCanvas()) : seedCanvas();
  const migrated = sanitizeCanvas(legacy, legacy).canvas;
  data.projects.push(first);
  store.save('projects', data);
  store.save('canvas:' + first.id, migrated);
  return data;
}

function loadProjects(store) { return ensureProjects(store); }

function resolveProjectId(store, projectId) {
  const data = loadProjects(store);
  if (projectId) {
    const found = data.projects.find((p) => p.id === projectId);
    if (!found) throw new ProviderError('项目不存在：' + projectId, 404, 'provider');
    return found.id;
  }
  if (!data.projects.length) throw new ProviderError('还没有项目，请先新建一个项目', 404, 'provider');
  return data.projects[0].id;
}

function loadCanvasOf(store, projectId) {
  const pid = resolveProjectId(store, projectId);
  return store.load('canvas:' + pid, emptyCanvas());
}

function saveCanvasOf(store, projectId, canvas) {
  const pid = resolveProjectId(store, projectId);
  store.save('canvas:' + pid, canvas);
  const data = loadProjects(store);
  const project = data.projects.find((p) => p.id === pid);
  if (project) {
    project.updatedAt = nowIso();
    project.cover = computeCover(canvas);
    store.save('projects', data);
  }
  return pid;
}

// 封面：最近一张已生成图片的 URL（按节点顺序取最后一个有结果的图片/上传图节点）
function computeCover(canvas) {
  const nodes = (canvas && canvas.nodes) || [];
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (n.nodeType === 'image' && n.result) return n.result;
    if (n.nodeType === 'upload' && n.result && nodeMediaType(n) === 'image') return n.result;
  }
  return null;
}

// 成片进度：视频段已生成数/总段数 + 合成状态
function projectProgress(canvas) {
  const nodes = (canvas && canvas.nodes) || [];
  const videos = nodes.filter((n) => n.nodeType === 'video');
  const done = videos.filter((n) => n.status === 'success' && n.result).length;
  const composes = nodes.filter((n) => n.nodeType === 'compose');
  let composeStatus = 'none';
  if (composes.length) {
    if (composes.some((n) => n.status === 'running')) composeStatus = 'running';
    else if (composes.some((n) => n.status === 'success' && n.result)) composeStatus = 'success';
    else if (composes.some((n) => n.status === 'failed')) composeStatus = 'failed';
    else composeStatus = 'idle';
  }
  return { segmentsDone: done, segmentsTotal: videos.length, composeStatus };
}

function computeTextThumb(canvas) {
  const nodes = (canvas && canvas.nodes) || [];
  for (const n of nodes) {
    if (n.result && !['image', 'video', 'compose', 'upload'].includes(n.nodeType)) return String(n.result).slice(0, 80);
  }
  for (const n of nodes) {
    if (n.nodeType === 'storyboard') {
      const d = parseContent(n).description;
      if (d) return String(d).slice(0, 80);
    }
  }
  for (const n of nodes) {
    if (n.prompt) return String(n.prompt).slice(0, 80);
  }
  return null;
}

function publicProject(store, project) {
  const canvas = store.load('canvas:' + project.id, emptyCanvas());
  return {
    id: project.id, name: project.name,
    createdAt: project.createdAt, updatedAt: project.updatedAt,
    cover: computeCover(canvas) || project.cover || null,
    progress: projectProgress(canvas),
    nodeCount: ((canvas && canvas.nodes) || []).length,
    textThumb: computeTextThumb(canvas),
  };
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
  // 节点自己被覆盖的参考图优先（拖拽覆盖落点写入 content.referenceImage）
  const self = findNode(canvas, nodeId);
  if (self) {
    const own = parseContent(self).referenceImage;
    if (own) return own;
  }
  for (const n of upstreamNodes(canvas, nodeId)) {
    if (nodeMediaType(n) === 'image') {
      const c = parseContent(n);
      const url = n.result || c.url || c.imageUrl || c.imageDataUrl || null;
      if (url) return url;
    }
    if (n.nodeType === 'storyboard') {
      const ref = parseContent(n).referenceImage;
      if (ref) return ref;
    }
  }
  return null;
}

// 上游图片来源节点（参考角色按来源标注：上传节点=用户上传参考，分镜参考=本镜关键帧，图片节点=关键帧/构图参考）
function upstreamImageNode(canvas, nodeId) {
  for (const n of upstreamNodes(canvas, nodeId)) {
    if (nodeMediaType(n) === 'image') {
      const c = parseContent(n);
      if (n.result || c.url || c.imageUrl || c.imageDataUrl || c.dataUrl) return n;
    }
    if (n.nodeType === 'storyboard' && parseContent(n).referenceImage) return n;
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

// 直连上游账号节点 -> 固定账号 id（只认直连，不穿透）；节点自身 pinnedAccountId（许愿大脑指定）优先
function findPinnedAccountId(canvas, nodeId) {
  const self = (canvas.nodes || []).find((n) => n.id === nodeId);
  const selfPinned = self ? parseContent(self).pinnedAccountId : null;
  if (selfPinned) return selfPinned;
  for (const n of upstreamNodes(canvas, nodeId)) {
    if (n.nodeType === 'account') {
      const accountId = parseContent(n).accountId;
      if (accountId) return accountId;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 上下游分支矩阵：不同节点能给到的分支节点不一样，非法连接拒绝并给原因
// ---------------------------------------------------------------------------
function nodeMediaType(node) {
  if (!node) return null;
  if (node.nodeType === 'image') return 'image';
  if (node.nodeType === 'video' || node.nodeType === 'compose') return 'video';
  if (node.nodeType === 'audio') return 'audio';
  if (node.nodeType === 'upload') {
    const c = parseContent(node);
    if (['image', 'video', 'audio'].includes(c.mediaType)) return c.mediaType;
    const url = String(node.result || c.url || '');
    if (/\.(png|jpe?g|webp|gif)(\?|$)/i.test(url) || url.startsWith('data:image')) return 'image';
    if (/\.(mp3|wav|m4a|ogg)(\?|$)/i.test(url) || url.startsWith('data:audio')) return 'audio';
    return 'video';
  }
  return null;
}

function downstreamTypes(node) {
  if (!node) return [];
  if (node.nodeType === 'upload') return UPLOAD_DOWNSTREAM[nodeMediaType(node)] || [];
  return CONNECTION_MATRIX[node.nodeType] || [];
}

function upstreamTypes(node) {
  if (!node) return [];
  const targetType = node.nodeType === 'upload' ? (nodeMediaType(node) || 'video') : node.nodeType;
  return NODE_TYPES.filter((t) => {
    if (t === 'upload') {
      return ['image', 'video', 'audio'].some((mt) => (UPLOAD_DOWNSTREAM[mt] || []).includes(targetType));
    }
    return (CONNECTION_MATRIX[t] || []).includes(targetType);
  });
}

function branchLabel(sourceType, targetType) {
  return BRANCH_LABELS[sourceType + '>' + targetType] || '';
}

function effectiveNodeType(node) {
  if (!node) return null;
  if (node.nodeType === 'upload') return nodeMediaType(node) || 'video';
  return node.nodeType;
}

function validateConnectionTypes(sourceNode, targetNode) {
  if (!sourceNode || !targetNode) return { ok: false, reason: '连线端点不存在' };
  if (sourceNode.id === targetNode.id) return { ok: false, reason: '不能把节点连到自己' };
  const allowed = downstreamTypes(sourceNode);
  const targetType = effectiveNodeType(targetNode);
  if (allowed.includes(targetType)) return { ok: true, branch: branchLabel(effectiveNodeType(sourceNode), targetType) };
  const sLabel = NODE_TYPE_LABELS[sourceNode.nodeType] || sourceNode.nodeType;
  const tLabel = NODE_TYPE_LABELS[targetNode.nodeType] || targetNode.nodeType;
  if (!allowed.length) {
    return { ok: false, reason: '「' + sLabel + '」是成片终点，没有下游分支，不能再连出' };
  }
  if (sourceNode.nodeType === 'compose') {
    return { ok: false, reason: '「视频合成」只能连到下一个视频合成（成片续接），不能连到「' + tLabel + '」' };
  }
  if (targetNode.nodeType === 'storyboard') {
    return { ok: false, reason: '分镜上游只能是文本/图片/音频，「' + sLabel + '」不能连到分镜' };
  }
  return {
    ok: false,
    reason: '「' + sLabel + '」不能连到「' + tLabel + '」：它的下游分支只有 '
      + allowed.map((t) => NODE_TYPE_LABELS[t] || t).join('、'),
  };
}

function reachableIds(edges, startId) {
  const seen = new Set();
  const stack = [startId];
  while (stack.length) {
    const cur = stack.pop();
    (edges || []).forEach((e) => {
      if (e.source === cur && !seen.has(e.target)) { seen.add(e.target); stack.push(e.target); }
    });
  }
  seen.delete(startId);
  return seen;
}

// batch 20: transitive-reachability rejection applies ONLY to the image<->video
// pair (user scope, pending LibTV pair calibration). If the target is already
// reachable from the source through existing wires, or the source is already
// reachable from the target, this pair is already connected through the chain
// and must not be wired again from either side. The direct edge itself is
// excluded so duplicate reporting stays with the callers. Other pairs keep
// only the direct-duplicate rejection.
function transitivePairBlock(edges, sourceId, targetId, sourceType, targetType) {
  const pair = (sourceType === 'image' && targetType === 'video') || (sourceType === 'video' && targetType === 'image');
  if (!pair) return null;
  const rest = (edges || []).filter((e) => !(e.source === sourceId && e.target === targetId));
  if (reachableIds(rest, sourceId).has(targetId)) return '已经连上了：它已经是你的下游';
  if (reachableIds(rest, targetId).has(sourceId)) return '已经连上了：它已经在你的上游链里';
  return null;
}

function validateConnection(canvas, sourceId, targetId) {
  const sourceNode = findNode(canvas, sourceId);
  const targetNode = findNode(canvas, targetId);
  const v = validateConnectionTypes(sourceNode, targetNode);
  if (!v.ok) return v;
  const block = transitivePairBlock(canvas.edges || [], sourceId, targetId, sourceNode.nodeType, targetNode.nodeType);
  if (block) return { ok: false, reason: block };
  // batch 25: an audio node accepts a single inbound edge (LibTV final measurement)
  if (targetNode.nodeType === 'audio'
    && (canvas.edges || []).some((e) => e.target === targetId && e.source !== sourceId)) {
    return { ok: false, reason: '音频只能接一条上游，先断开现有连线' };
  }
  // batch 26: cycles are rejected at connect time (LibTV final measurement: two-node and long cycles)
  if (reachableIds(canvas.edges || [], targetId).has(sourceId)) {
    return { ok: false, reason: '不能连：会形成循环依赖' };
  }
  return v;
}

// 生成前校验：该节点的全部上游连线必须合法（旧画布里的非法连线在此明确报错，不静默）
function validateNodeConnections(canvas, node) {
  const problems = [];
  for (const up of upstreamNodes(canvas, node.id)) {
    const v = validateConnectionTypes(up, node);
    if (!v.ok) problems.push('上游「' + up.title + '」-> 本节点：' + v.reason);
  }
  return problems;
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
  // Node custom size was removed (2026-12-05): strip any legacy customSize
  // so node size is decided only by type defaults and ratio sizing.
  const customSize = null;
  const contentObj = parseContent({ content });
  if (contentObj.customSize !== undefined) {
    delete contentObj.customSize;
    content = serializeContent(contentObj);
  }
  return {
    id,
    nodeType,
    title: asStr(raw && raw.title, 200) || NODE_TYPE_LABELS[nodeType],
    position: {
      x: clampNum(raw && raw.position && raw.position.x, -100000, 100000, 0),
      y: clampNum(raw && raw.position && raw.position.y, -100000, 100000, 0),
    },
    size: {
      width: customSize ? customSize.w : clampNum(raw && raw.size && raw.size.width, 120, 1600, size.width),
      height: customSize ? customSize.h : clampNum(raw && raw.size && raw.size.height, 80, 1600, size.height),
    },
    customSize,
    prompt: asStr(raw && raw.prompt, 20000),
    content,
    ratio: NODE_RATIOS.includes(raw && raw.ratio) ? raw.ratio : null,
    durationSec: raw && Number.isFinite(raw.durationSec) && raw.durationSec > 0 ? clampNum(raw.durationSec, 0.5, 3600, null) : null,
    modelId: raw && raw.modelId ? asStr(raw.modelId, 100) : null,
    status: NODE_STATUSES.includes(raw && raw.status) ? raw.status : 'idle',
    generatedAt: raw && raw.generatedAt ? asStr(raw.generatedAt, 64) : null,
    updatedAt: raw && raw.updatedAt ? asStr(raw.updatedAt, 64) : null,
    result: raw && raw.result !== null && raw.result !== undefined ? asStr(raw.result, 200000) : null,
    error: raw && raw.error !== null && raw.error !== undefined ? asStr(raw.error, 2000) : null,
  };
}

function groupFrameFromMembers(canvasData, memberIds, pad) {
  const byId = new Map((canvasData.nodes || []).map((n) => [n.id, n]));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const id of memberIds || []) {
    const n = byId.get(id);
    if (!n) continue;
    const size = n.size || NODE_DEFAULT_SIZE[n.nodeType] || { width: 300, height: 200 };
    minX = Math.min(minX, n.position.x);
    minY = Math.min(minY, n.position.y);
    maxX = Math.max(maxX, n.position.x + size.width);
    maxY = Math.max(maxY, n.position.y + size.height + 24);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 400, height: 300 };
  const p = clampNum(pad, 8, 160, 18);
  return {
    x: Math.round(minX - p),
    y: Math.round(minY - p - 20),
    width: Math.round((maxX - minX) + p * 2),
    height: Math.round((maxY - minY) + p * 2 + 20),
  };
}

function sanitizeGroups(input, canvasData, idMap, usedIds) {
  const nodeIds = new Set(canvasData.nodes.map((n) => n.id));
  const groups = [];
  const rawGroups = input && Array.isArray(input.groups) ? input.groups : [];
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    let id = typeof g.id === 'string' ? g.id : '';
    if (!id || id.startsWith('tmp_') || usedIds.has(id)) {
      const fresh = nextId(canvasData, 'g');
      if (id) idMap[id] = fresh;
      id = fresh;
    }
    usedIds.add(id);
    const memberIds = (Array.isArray(g.memberIds) ? g.memberIds : [])
      .map((mid) => idMap[mid] || mid)
      .filter((mid, i, arr) => nodeIds.has(mid) && arr.indexOf(mid) === i);
    if (!memberIds.length) continue;
    let pad = Number.isFinite(g.pad) ? clampNum(g.pad, 8, 160, 18) : null;
    if (pad === null && g.frame && Number.isFinite(g.frame.x)) {
      const byId = new Map(canvasData.nodes.map((n) => [n.id, n]));
      const first = memberIds.map((mid) => byId.get(mid)).filter(Boolean)
        .sort((a, b) => a.position.x - b.position.x)[0];
      if (first) pad = clampNum(first.position.x - g.frame.x, 8, 160, 18);
    }
    if (pad === null) pad = 18;
    groups.push({
      id,
      name: asStr(g.name, 100) || '分组',
      color: GROUP_COLORS.includes(g.color) ? g.color : (GROUP_COLORS.includes(g.colorId) ? g.colorId : 'gray'),
      memberIds,
      pad,
      frame: groupFrameFromMembers(canvasData, memberIds, pad),
    });
  }
  return groups;
}

function sanitizeCanvas(input, existing) {
  const canvasData = {
    nodes: [], edges: [], groups: [],
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
    counters: (existing && existing.counters) || {},
  };
  const idMap = {};
  const usedIds = new Set();
  const rawNodes = input && Array.isArray(input.nodes) ? input.nodes : [];
  canvasData.nodes = rawNodes.map((n) => sanitizeNode(n, canvasData, idMap, usedIds));
  // 结果回传保护：服务端刚写回的生成结果不能被前端过期全量保存覆盖（2026-12-07 用户报「生成图回传不了画布」根因）。
  // existing 已 success 且有 result、incoming 无 result -> 保留 existing 的 result/status/generatedAt/modelUsed；
  // existing 为 running 且 incoming 非 running 且无 result -> 保留 running（前端本地状态落后于服务端）。
  if (existing && Array.isArray(existing.nodes)) {
    const existingById = new Map(existing.nodes.map((n) => [n.id, n]));
    for (const n of canvasData.nodes) {
      const ex = existingById.get(n.id);
      if (!ex) continue;
      if (ex.status === 'success' && ex.result && !n.result) {
        n.result = ex.result;
        n.status = 'success';
        n.generatedAt = ex.generatedAt || n.generatedAt;
        n.error = null;
        const inc = parseContent(n);
        const exc = parseContent(ex);
        if (exc.modelUsed && !inc.modelUsed) inc.modelUsed = exc.modelUsed;
        if (exc.accountNotice && !inc.accountNotice) inc.accountNotice = exc.accountNotice;
        if (exc.genAt && !inc.genAt) inc.genAt = exc.genAt;
        n.content = serializeContent(inc);
        if (ex.durationSec && !n.durationSec) n.durationSec = ex.durationSec;
      } else if (ex.status === 'running' && n.status !== 'running' && !n.result) {
        n.status = 'running';
      }
    }
  }
  const nodeIds = new Set(canvasData.nodes.map((n) => n.id));
  const nodeById = new Map(canvasData.nodes.map((n) => [n.id, n]));
  // 合成节点：segmentOrder 的临时 id 重映射、只保留存在的视频/上传节点
  for (const n of canvasData.nodes) {
    if (n.nodeType !== 'compose') continue;
    const c = parseContent(n);
    if (Array.isArray(c.segmentOrder)) {
      c.segmentOrder = c.segmentOrder
        .map((sid) => idMap[sid] || sid)
        .filter((sid, i, arr) => nodeIds.has(sid) && arr.indexOf(sid) === i
          && ['video', 'upload'].includes(nodeById.get(sid).nodeType));
    }
    if (c.totalDuration !== undefined && !Number.isFinite(c.totalDuration)) c.totalDuration = null;
    n.content = serializeContent(c);
  }
  const seenEdge = new Set();
  let droppedEdges = 0;
  let illegalEdges = 0;
  const rawEdges = input && Array.isArray(input.edges) ? input.edges : [];
  for (const e of rawEdges) {
    if (!e) { droppedEdges++; continue; }
    const source = idMap[e.source] || e.source;
    const target = idMap[e.target] || e.target;
    if (!nodeIds.has(source) || !nodeIds.has(target) || source === target) { droppedEdges++; continue; }
    const key = source + '->' + target;
    if (seenEdge.has(key)) { droppedEdges++; continue; }
    if (!validateConnectionTypes(nodeById.get(source), nodeById.get(target)).ok) { illegalEdges++; continue; }
    if (nodeById.get(target).nodeType === 'audio' && canvasData.edges.some((e) => e.target === target)) { illegalEdges++; continue; }
    if (transitivePairBlock(canvasData.edges, source, target, nodeById.get(source).nodeType, nodeById.get(target).nodeType)) { illegalEdges++; continue; }
    if (reachableIds(canvasData.edges, target).has(source)) { illegalEdges++; continue; } // batch 26: drop cycle-forming edges (LibTV final measurement)
    seenEdge.add(key);
    let id = typeof e.id === 'string' ? e.id : '';
    if (!id || id.startsWith('tmp_') || usedIds.has(id)) id = nextId(canvasData, 'e');
    usedIds.add(id);
    canvasData.edges.push({ id, source, target });
  }
  canvasData.groups = sanitizeGroups(input, canvasData, idMap, usedIds);
  const vp = (input && input.viewport) || {};
  canvasData.viewport = {
    offsetX: clampNum(vp.offsetX, -1000000, 1000000, 0),
    offsetY: clampNum(vp.offsetY, -1000000, 1000000, 0),
    zoom: clampNum(vp.zoom, 0.1, 8, 1),
  };
  return { canvas: canvasData, idMap, droppedEdges, illegalEdges };
}

function publicCanvas(canvasData, projectId) {
  return {
    projectId: projectId || null,
    nodes: canvasData.nodes, edges: canvasData.edges,
    groups: canvasData.groups || [], viewport: canvasData.viewport,
  };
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
  if (account.platform === 'dola') out.dolaQuota = dolaQuotaSummary(account, Date.now(), e);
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

// 许愿大脑（规划器）列表：可配置，数组顺序即优先级，失败自动切下一个。
// kind=bridge：Muse 本人直连接单；kind=api：任意 OpenAI 兼容 API（只出文本规划，不走生成）
const PLANNER_KINDS = ['bridge', 'api'];
const PLANNERS = ['muse-bridge', 'muse-api', 'zhipu-glm', 'deepseek']; // 旧链 id（迁移用）；智谱免费排 DeepSeek 前（用户 DeepSeek 余额见底，文本走免费路）
const PLANNER_LABELS = { 'muse-bridge': 'Muse 直连', 'muse-api': 'Muse 账号 API', deepseek: 'DeepSeek', openai: 'OpenAI', claude: 'Claude', gemini: 'Gemini', 'zhipu-glm': '智谱 GLM（免费）', 'muse-chat': 'Muse（聊天直达）', surething: 'SureThing Sonnet 5.5', subq: 'SubQ Savant 1.4', kado: 'Kado DeepSeek' };
const DEFAULT_PLANNER_PRIORITY = ['muse-bridge', 'muse-api', 'zhipu-glm', 'deepseek'];

function presetPlanners(env) {
  const e = env || process.env;
  // 强脑力模型经本机代理（Funnel 8443）接入，与画布文本模型同一接法：baseUrl 走代理路由，密钥只引用 env 名
  const proxyBase = String(e.CANVAS_PROXY_BASE || 'https://wb-gateway.tail344818.ts.net:8443').replace(/\/$/, '');
  // 顺序（用户定）：强脑力直连在前，Muse 桥放最后兜底（桥要等接单，不挡路）
  return [
    { id: 'surething', kind: 'api', label: 'SureThing Sonnet 5.5', baseUrl: proxyBase + '/surething/v1', model: 'claude-sonnet-5-5', credentialRef: 'SURETHING_API_KEY', enabled: true },
    { id: 'workbuddy', kind: 'api', label: 'WorkBuddy DeepSeek（免费）', baseUrl: e.WORKBUDDY_GATEWAY_URL || '', model: 'deepseek-v4.1-flash', credentialRef: 'WORKBUDDY_API_KEY', enabled: true },
    { id: 'subq', kind: 'api', label: 'SubQ Savant 1.4', baseUrl: proxyBase + '/v1', model: 'subq-savant-1.4', credentialRef: 'SUBQ_API_KEY', enabled: true },
    { id: 'kado', kind: 'api', label: 'Kado DeepSeek', baseUrl: proxyBase + '/kado/v1', model: 'deepseek-v4-flash', credentialRef: 'KADO_API_KEY', enabled: true },
    { id: 'muse-api', kind: 'api', label: 'Muse 账号 API', baseUrl: e.MUSE_API_BASE || '', model: 'muse-spark', credentialRef: 'MUSE_API_KEY', enabled: true },
    { id: 'zhipu-glm', kind: 'api', label: '智谱 GLM（免费）', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', credentialRef: 'ZHIPU_API_KEY', enabled: true },
    { id: 'deepseek', kind: 'api', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', credentialRef: 'DEEPSEEK_API_KEY', enabled: true },
    { id: 'muse-bridge', kind: 'bridge', label: 'Muse 直连', baseUrl: '', model: '', credentialRef: '', enabled: true },
    { id: 'openai', kind: 'api', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', credentialRef: 'OPENAI_API_KEY', enabled: false },
    { id: 'claude', kind: 'api', label: 'Claude', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5', credentialRef: 'ANTHROPIC_API_KEY', enabled: false },
    { id: 'gemini', kind: 'api', label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', credentialRef: 'GEMINI_API_KEY', enabled: false },
  ];
}

function defaultPlanners(env) { return presetPlanners(env); }

// 旧 plannerPriority 清洗（迁移用）：过滤未知项、去重、空则回默认
function sanitizePlannerPriority(raw, existing) {
  const base = Array.isArray(existing) && existing.length ? existing : DEFAULT_PLANNER_PRIORITY;
  if (!Array.isArray(raw)) return base.slice();
  const seen = new Set();
  const out = [];
  for (const p of raw) {
    if (PLANNERS.includes(p) && !seen.has(p)) { seen.add(p); out.push(p); }
  }
  return out.length ? out : base.slice();
}

// 旧设置迁移：按 plannerPriority 顺序生成 planners（链上项启用），其余预置补在后面 disabled
function plannersFromPriority(priority, env) {
  const presets = presetPlanners(env);
  const byId = {};
  for (const p of presets) byId[p.id] = p;
  const seen = new Set();
  const out = [];
  for (const id of sanitizePlannerPriority(priority, DEFAULT_PLANNER_PRIORITY)) {
    if (byId[id] && !seen.has(id)) { seen.add(id); out.push(Object.assign({}, byId[id], { enabled: true })); }
  }
  for (const p of presets) {
    if (!seen.has(p.id)) { seen.add(p.id); out.push(Object.assign({}, p, { enabled: false })); }
  }
  return out;
}

// 严格校验 planners（保存时用）：kind 合法、id 唯一、api 项 model 非空、baseUrl 若填须为 http(s) URL、credentialRef 须为环境变量名
function validatePlanners(raw) {
  if (!Array.isArray(raw)) return { ok: false, error: 'planners 必须是数组' };
  if (raw.length > 20) return { ok: false, error: '大脑数量不能超过 20 个' };
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i] || {};
    const id = asStr(r.id, 100).trim();
    if (!id) return { ok: false, error: '第 ' + (i + 1) + ' 个大脑缺少 id' };
    if (seen.has(id)) return { ok: false, error: '大脑 id 重复：' + id };
    seen.add(id);
    if (!PLANNER_KINDS.includes(r.kind)) return { ok: false, error: '大脑「' + id + '」kind 必须是 bridge 或 api' };
    const label = asStr(r.label, 100).trim() || id;
    if (r.kind === 'bridge') {
      out.push({ id, kind: 'bridge', label, baseUrl: '', model: '', credentialRef: '', enabled: r.enabled !== false });
      continue;
    }
    const baseUrl = asStr(r.baseUrl, 300).trim().replace(/\/$/, '');
    if (baseUrl) {
      let u = null;
      try { u = new URL(baseUrl); } catch (e) { return { ok: false, error: '大脑「' + label + '」baseUrl 不是合法 URL' }; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: '大脑「' + label + '」baseUrl 必须是 http(s) 地址' };
    }
    const model = asStr(r.model, 200).trim();
    if (!model) return { ok: false, error: '大脑「' + label + '」model 不能为空' };
    const credentialRef = asStr(r.credentialRef, 100).trim();
    if (credentialRef && !/^[A-Za-z][A-Za-z0-9_]*$/.test(credentialRef)) return { ok: false, error: '大脑「' + label + '」credentialRef 必须是环境变量名（字母开头，字母/数字/下划线）' };
    out.push({ id, kind: 'api', label, baseUrl, model, credentialRef, enabled: r.enabled !== false });
  }
  return { ok: true, planners: out };
}

// 宽容清洗（读已存设置时用）：非法则回退到 existing 或默认种子，绝不抛错卡死读路径
function sanitizePlanners(raw, existing, env) {
  const v = validatePlanners(raw);
  if (v.ok) return v.planners;
  if (Array.isArray(existing)) {
    const v2 = validatePlanners(existing);
    if (v2.ok) return v2.planners;
  }
  return defaultPlanners(env);
}

function plannerIdOf(planner) { return typeof planner === 'string' ? planner : ((planner && planner.id) || ''); }
function plannerLabelOf(planner) {
  if (!planner) return '';
  if (typeof planner === 'string') return PLANNER_LABELS[planner] || planner;
  return planner.label || PLANNER_LABELS[planner.id] || planner.id || '';
}
function findPlanner(settings, id) { return ((settings && settings.planners) || []).find((p) => p.id === id) || null; }
function enabledPlanners(settings) { return ((settings && settings.planners) || []).filter((p) => p.enabled !== false); }

// 对外设置：planners 只回 env 名 + hasCredential，绝不回密钥值
function publicPlanner(planner, env) {
  const e = env || process.env;
  return {
    id: planner.id, kind: planner.kind, label: planner.label,
    baseUrl: planner.baseUrl || '', model: planner.model || '',
    credentialRef: planner.credentialRef || '', enabled: planner.enabled !== false,
    hasCredential: !!(planner.credentialRef && e[planner.credentialRef]),
  };
}

function publicAgentSettings(settings, env) {
  const s = sanitizeAgentSettings(null, settings || {});
  const out = Object.assign({}, s);
  out.planners = (s.planners || []).map((p) => publicPlanner(p, env));
  return out;
}

function sanitizeAgentSettings(raw, existing) {
  const ex = existing || {};
  const out = Object.assign({ modelId: null, defaultMode: 'confirm', defaultFrameCount: 6, systemPrompt: '', bridgeTimeoutSec: 120, loopEnabled: true, maxWishRounds: 4, maxWishGenerations: 8, qaEnabled: true }, ex);
  delete out.plannerPriority;
  // planners 基线：已有 planners 用之（用户删空也尊重）；只有旧 plannerPriority 则迁移；都没有用默认种子
  if (Array.isArray(ex.planners)) {
    out.planners = sanitizePlanners(ex.planners, null);
    // 新预置大脑补进存量列表：按预置顺序插入；仅当已配置时补（WorkBuddy 看网关地址，代理大脑看对应 env 密钥，未配置不污染链）；用户删空基线时不补
    if (out.planners.length) {
      const presets = presetPlanners();
      const presetIdx = (id) => presets.findIndex((p) => p.id === id);
      for (const bid of ['surething', 'workbuddy', 'subq', 'kado']) {
        if (out.planners.some((p) => p.id === bid)) continue;
        const preset = presets.find((p) => p.id === bid);
        if (!preset || !preset.baseUrl) continue;
        if (bid !== 'workbuddy' && !process.env[preset.credentialRef]) continue;
        let insertAt = 0;
        out.planners.forEach((p, i) => { if (presetIdx(p.id) >= 0 && presetIdx(p.id) < presetIdx(bid)) insertAt = i + 1; });
        out.planners.splice(insertAt, 0, preset);
      }
    }
  }
  else if (ex.plannerPriority !== undefined) out.planners = plannersFromPriority(ex.plannerPriority);
  else out.planners = defaultPlanners();
  out.bridgeTimeoutSec = Math.floor(clampNum(out.bridgeTimeoutSec, 5, 3600, 120));
  out.loopEnabled = out.loopEnabled !== false;
  out.qaEnabled = out.qaEnabled !== false;
  out.maxWishRounds = Math.floor(clampNum(out.maxWishRounds, 1, 10, 4));
  out.maxWishGenerations = Math.floor(clampNum(out.maxWishGenerations, 1, 30, 8));
  if (!raw || typeof raw !== 'object') return out;
  if (raw.modelId !== undefined) out.modelId = raw.modelId ? asStr(raw.modelId, 100) : null;
  if (raw.defaultMode !== undefined) out.defaultMode = raw.defaultMode === 'auto' ? 'auto' : 'confirm';
  if (raw.defaultFrameCount !== undefined) out.defaultFrameCount = Math.floor(clampNum(raw.defaultFrameCount, 1, 30, 6));
  if (raw.systemPrompt !== undefined) out.systemPrompt = asStr(raw.systemPrompt, 4000);
  if (raw.planners !== undefined) {
    const v = validatePlanners(raw.planners);
    if (!v.ok) throw new ProviderError(v.error, 400, 'provider');
    out.planners = v.planners;
  } else if (raw.plannerPriority !== undefined) {
    out.planners = plannersFromPriority(raw.plannerPriority);
  }
  if (raw.bridgeTimeoutSec !== undefined) out.bridgeTimeoutSec = Math.floor(clampNum(raw.bridgeTimeoutSec, 5, 3600, 120));
  if (raw.loopEnabled !== undefined) out.loopEnabled = raw.loopEnabled !== false;
  if (raw.qaEnabled !== undefined) out.qaEnabled = raw.qaEnabled !== false;
  if (raw.maxWishRounds !== undefined) out.maxWishRounds = Math.floor(clampNum(raw.maxWishRounds, 1, 10, 4));
  if (raw.maxWishGenerations !== undefined) out.maxWishGenerations = Math.floor(clampNum(raw.maxWishGenerations, 1, 30, 8));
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
  const req = res.req;
  if (body.length > 4096 && req && req.headers && /gzip/.test(String(req.headers['accept-encoding'] || ''))) {
    const gz = zlib.gzipSync(body);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
    res.end(gz);
    return;
  }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

const _fileCache = new Map(); // path -> {mtimeMs, data, gz, etag}
function serveFile(res, filePath, contentType, headers) {
  fs.stat(filePath, (serr, st) => {
    if (serr) { res.writeHead(404); res.end('Not found'); return; }
    const etag = '"' + st.size + '-' + Math.round(st.mtimeMs) + '"';
    const req = res.req;
    if (req && req.headers && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag }); res.end(); return;
    }
    const hit = _fileCache.get(filePath);
    const send = (entry) => {
      const acceptGz = req && req.headers && /gzip/.test(String(req.headers['accept-encoding'] || ''));
      const h = Object.assign({ 'Content-Type': contentType, ETag: etag }, headers || {});
      if (acceptGz && entry.gz) { h['Content-Encoding'] = 'gzip'; res.writeHead(200, h); res.end(entry.gz); }
      else { res.writeHead(200, h); res.end(entry.data); }
    };
    if (hit && hit.mtimeMs === st.mtimeMs) return send(hit);
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      const entry = { mtimeMs: st.mtimeMs, data, gz: data.length > 4096 ? zlib.gzipSync(data) : null };
      _fileCache.set(filePath, entry);
      send(entry);
    });
  });
}

function readBody(req, res, cb) {
  let size = 0;
  let done = false;
  const chunks = [];
  req.on('data', (c) => {
    if (done) return;
    size += c.length;
    if (size > MAX_BODY) {
      done = true;
      sendJson(res, 413, { ok: false, error: '上传内容过大（上限 20MB）：参考图请压缩后再上传，手机原图可先截图或转 JPG' });
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('error', () => {
    if (done) return;
    done = true;
    try { sendJson(res, 400, { ok: false, error: '请求读取失败，请重试' }); } catch (e) { /* 连接已断 */ }
  });
  req.on('end', () => {
    if (done) return;
    done = true;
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


// ---------------------------------------------------------------------------
// 资产库与生成历史：assets.json 存文件夹/资产/自定义标签/历史星标；文件本体在 outputs/
// ---------------------------------------------------------------------------
function loadAssetsData(storeArg) {
  const st = storeArg || store;
  const data = st.load('assets', seedAssets());
  if (!Array.isArray(data.assets)) data.assets = [];
  if (!Array.isArray(data.folders)) data.folders = [];
  if (!Array.isArray(data.tags)) data.tags = [];
  if (!data.historyStars || typeof data.historyStars !== 'object') data.historyStars = {};
  if (!data.historyDeleted || typeof data.historyDeleted !== 'object') data.historyDeleted = {};
  data.counters = data.counters || {};
  return data;
}

function allAssetTags(data) {
  const out = [];
  const seen = new Set();
  for (const t of ASSET_PRESET_TAGS.concat((data && data.tags) || [])) {
    const tag = asStr(t, 40).trim();
    if (tag && !seen.has(tag)) { seen.add(tag); out.push(tag); }
  }
  return out;
}

function registerAssetTags(data, tags) {
  const clean = sanitizeAssetTags(tags);
  for (const tag of clean) {
    if (!ASSET_PRESET_TAGS.includes(tag) && !data.tags.includes(tag)) data.tags.push(tag);
  }
  return clean;
}

function sanitizeAssetTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const t of tags) {
    const tag = asStr(t, 40).trim();
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= 30) break;
  }
  return out;
}

function inferAssetType(input) {
  const raw = String((input && (input.type || input.kind || input.mediaType)) || '').toLowerCase();
  if (ASSET_TYPES.includes(raw)) return raw;
  const mime = String((input && input.mime) || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  const url = String((input && (input.url || input.result || input.dataUrl)) || '');
  if (url.startsWith('data:image') || /\.(png|jpe?g|webp|gif)(\?|$)/i.test(url)) return 'image';
  if (url.startsWith('data:video') || /\.(mp4|webm|mov)(\?|$)/i.test(url)) return 'video';
  if (url.startsWith('data:audio') || /\.(mp3|wav|m4a|ogg)(\?|$)/i.test(url)) return 'audio';
  return 'text';
}

function sanitizeAssetInput(raw, existing, data) {
  const now = nowIso();
  const out = existing ? Object.assign({}, existing) : {
    id: '', name: '', type: 'image', kind: 'image', mediaType: 'image', url: '', filename: '',
    folderId: null, tags: [], star: false, size: 0,
    sourceProjectId: null, sourceNodeId: null, createdAt: now, updatedAt: now,
  };
  if (!raw || typeof raw !== 'object') return out;
  if (raw.name !== undefined) out.name = asStr(raw.name, 200).trim() || out.name || '未命名素材';
  if (raw.url !== undefined || raw.result !== undefined || raw.dataUrl !== undefined) {
    out.url = asStr(raw.url || raw.result || raw.dataUrl, 200000);
  }
  if (raw.filename !== undefined) out.filename = asStr(raw.filename, 300);
  const type = inferAssetType(Object.assign({}, raw, { url: out.url }));
  out.type = type; out.kind = type; out.mediaType = type;
  if (raw.folderId !== undefined) {
    const fid = raw.folderId ? asStr(raw.folderId, 100) : null;
    out.folderId = fid && data && data.folders.some((f) => f.id === fid) ? fid : null;
  }
  if (raw.tags !== undefined) out.tags = data ? registerAssetTags(data, raw.tags) : sanitizeAssetTags(raw.tags);
  if (raw.star !== undefined) out.star = raw.star === true;
  if (raw.size !== undefined) out.size = Math.max(0, Math.floor(clampNum(raw.size, 0, 1024 * 1024 * 1024, 0)));
  if (raw.sourceProjectId !== undefined) out.sourceProjectId = raw.sourceProjectId ? asStr(raw.sourceProjectId, 100) : null;
  if (raw.sourceNodeId !== undefined) out.sourceNodeId = raw.sourceNodeId ? asStr(raw.sourceNodeId, 100) : null;
  if (raw.projectId !== undefined) out.sourceProjectId = raw.projectId ? asStr(raw.projectId, 100) : null;
  if (raw.nodeId !== undefined) out.sourceNodeId = raw.nodeId ? asStr(raw.nodeId, 100) : null;
  out.updatedAt = now;
  if (!out.name) out.name = '未命名素材';
  return out;
}

function publicAsset(asset) {
  const type = ASSET_TYPES.includes(asset.type) ? asset.type : inferAssetType(asset);
  return Object.assign({}, asset, {
    type, kind: type, mediaType: type,
    url: asset.url || '', result: asset.url || '', dataUrl: asset.url || '',
    folderId: asset.folderId || null, tags: sanitizeAssetTags(asset.tags), star: asset.star === true,
  });
}

function publicFolder(folder, assets) {
  return Object.assign({}, folder, {
    assetCount: (assets || []).filter((a) => a.folderId === folder.id).length,
  });
}

function filterAssets(assets, filters) {
  const f = filters || {};
  const types = f.types && f.types.length ? f.types : (f.type && f.type !== 'all' ? [f.type] : []);
  const tags = f.tags && f.tags.length ? f.tags : (f.tag ? [f.tag] : []);
  const q = String(f.q || '').trim().toLowerCase();
  return (assets || []).filter((a) => {
    const pub = publicAsset(a);
    if (types.length && !types.includes(pub.type)) return false;
    if (tags.length && !tags.some((t) => pub.tags.includes(t))) return false;
    if (f.folderId !== undefined && f.folderId !== 'all') {
      const want = (f.folderId === 'none' || f.folderId === 'null' || f.folderId === '') ? null : f.folderId;
      if ((pub.folderId || null) !== want) return false;
    }
    if (f.star !== undefined && f.star !== null && f.star !== '' && pub.star !== (f.star === true || f.star === '1' || f.star === 'true')) return false;
    if (f.projectId && pub.sourceProjectId !== f.projectId) return false;
    if (q && !(pub.name.toLowerCase().includes(q) || pub.tags.some((t) => t.toLowerCase().includes(q)))) return false;
    return true;
  }).map(publicAsset);
}

function historyKey(projectId, nodeId) { return String(projectId || '') + '|' + String(nodeId || ''); }

function historyTypeOfNode(node) {
  if (!node) return 'text';
  if (node.nodeType === 'compose') return 'video';
  if (node.nodeType === 'image' || node.nodeType === 'video' || node.nodeType === 'audio') return node.nodeType;
  if (node.nodeType === 'upload') return nodeMediaType(node) || 'text';
  const result = String(node.result || '');
  if (result.startsWith('data:image')) return 'image';
  if (result.startsWith('data:video')) return 'video';
  if (result.startsWith('data:audio')) return 'audio';
  return 'text';
}

function collectHistory(storeArg) {
  const st = storeArg || store;
  const projectsData = loadProjects(st);
  const assetsData = loadAssetsData(st);
  const jobs = st.load('jobs', seedJobs()).jobs || [];
  const latestJobByNode = new Map();
  for (const job of jobs) {
    if (job.status !== 'success') continue;
    const key = historyKey(job.projectId, job.nodeId);
    const prev = latestJobByNode.get(key);
    if (!prev || String(job.updatedAt || '') > String(prev.updatedAt || '')) latestJobByNode.set(key, job);
  }
  const items = [];
  const seen = new Set();
  for (const project of projectsData.projects || []) {
    const canvas = st.load('canvas:' + project.id, emptyCanvas());
    for (const node of canvas.nodes || []) {
      if (!node.result || node.nodeType === 'upload') continue;
      if (node.status && node.status !== 'success') continue;
      const key = historyKey(project.id, node.id);
      if (assetsData.historyDeleted[key]) continue;
      const type = historyTypeOfNode(node);
      const job = latestJobByNode.get(key);
      const content = parseContent(node);
      const time = node.generatedAt || (content.genAt ? new Date(content.genAt).toISOString() : null)
        || (job && job.updatedAt) || node.updatedAt || project.updatedAt || project.createdAt || nowIso();
      seen.add(key);
      items.push({
        id: key, projectId: project.id, pid: project.id, projectName: project.name,
        nodeId: node.id, title: node.title || '未命名节点', nodeType: node.nodeType, nodeExists: true,
        type, mediaKind: node.nodeType === 'compose' ? 'merge' : type, kind: type === 'text' ? 'text' : 'media',
        result: node.result, url: node.result, resultUrl: node.result,
        time, createdAt: time, updatedAt: time,
        star: assetsData.historyStars[key] === true,
        durationSec: node.durationSec || content.durationSec || content.totalDuration || null,
        status: node.status || 'success',
      });
    }
  }
  // 成片兜底：节点已删但 outputs 成片任务仍在时保留历史入口
  for (const job of jobs) {
    if (job.status !== 'success' || !job.result || !String(job.result).includes('/api/outputs/film_')) continue;
    const key = historyKey(job.projectId, job.nodeId);
    if (seen.has(key) || assetsData.historyDeleted[key]) continue;
    seen.add(key);
    const project = (projectsData.projects || []).find((p) => p.id === job.projectId);
    const time = job.updatedAt || job.createdAt || nowIso();
    items.push({
      id: key, projectId: job.projectId, pid: job.projectId, projectName: project ? project.name : '已删除项目',
      nodeId: job.nodeId, title: '成片', nodeType: 'compose', nodeExists: false, type: 'video', mediaKind: 'merge', kind: 'media',
      result: job.result, url: job.result, resultUrl: job.result, time, createdAt: time, updatedAt: time,
      star: assetsData.historyStars[key] === true, durationSec: null, status: 'success',
    });
  }
  items.sort((a, b) => String(b.time).localeCompare(String(a.time)) || String(b.id).localeCompare(String(a.id)));
  return items;
}

function filterHistoryItems(items, filters) {
  const f = filters || {};
  const types = f.types && f.types.length ? f.types : (f.type && f.type !== 'all' ? [f.type] : []);
  const now = f.now ? Date.parse(f.now) : Date.now();
  const day = new Date(now); day.setHours(0, 0, 0, 0);
  const weekStart = day.getTime() - ((day.getDay() + 6) % 7) * 86400000;
  const monthStart = new Date(day.getFullYear(), day.getMonth(), 1).getTime();
  const q = String(f.q || '').trim().toLowerCase();
  return (items || []).filter((it) => {
    if (types.length && !types.includes(it.type)) return false;
    if (f.star !== undefined && f.star !== null && f.star !== '' && it.star !== (f.star === true || f.star === '1' || f.star === 'true')) return false;
    if (f.starOnly && !it.star) return false;
    if (f.projectId && it.projectId !== f.projectId) return false;
    const t = Date.parse(it.time || it.createdAt || 0) || 0;
    if (f.range === 'today' && t < day.getTime()) return false;
    if (f.range === 'week' && t < weekStart) return false;
    if (f.range === 'month' && t < monthStart) return false;
    if (q && !(String(it.title || '').toLowerCase().includes(q) || String(it.projectName || '').toLowerCase().includes(q))) return false;
    return true;
  });
}

function hasFilmHistoryJob(storeArg, projectId, nodeId) {
  const st = storeArg || store;
  const jobs = st.load('jobs', seedJobs()).jobs || [];
  return jobs.some((job) => job.status === 'success' && job.projectId === projectId && job.nodeId === nodeId
    && job.result && String(job.result).includes('/api/outputs/film_'));
}

function clearHistoryDeleted(storeArg, projectId, nodeId) {
  const st = storeArg || store;
  const data = loadAssetsData(st);
  const key = historyKey(projectId, nodeId);
  if (data.historyDeleted[key]) {
    delete data.historyDeleted[key];
    st.save('assets', data);
  }
}

function setHistoryStar(storeArg, projectId, nodeId, star) {
  const st = storeArg || store;
  const pid = resolveProjectId(st, projectId);
  const canvas = loadCanvasOf(st, pid);
  const data = loadAssetsData(st);
  const key = historyKey(pid, nodeId);
  if (!findNode(canvas, nodeId) && !hasFilmHistoryJob(st, pid, nodeId)) {
    throw new ProviderError('节点不存在', 404, 'provider');
  }
  if (data.historyDeleted[key]) throw new ProviderError('这条生成记录已删除', 404, 'provider');
  if (star) data.historyStars[key] = true; else delete data.historyStars[key];
  st.save('assets', data);
  return star === true;
}

function deleteHistoryItem(storeArg, projectId, nodeId) {
  const st = storeArg || store;
  const pid = resolveProjectId(st, projectId);
  const canvas = loadCanvasOf(st, pid);
  const node = findNode(canvas, nodeId);
  if (!node && !hasFilmHistoryJob(st, pid, nodeId)) throw new ProviderError('节点不存在', 404, 'provider');
  if (node) {
    node.result = null;
    node.status = 'idle';
    node.error = null;
    node.generatedAt = null;
    const content = parseContent(node);
    delete content.genAt;
    node.content = serializeContent(content);
    saveCanvasOf(st, pid, canvas);
  }
  const data = loadAssetsData(st);
  const key = historyKey(pid, nodeId);
  data.historyDeleted[key] = true;
  delete data.historyStars[key];
  st.save('assets', data);
  return true;
}

function saveDataUrlUpload(body, opts) {
  const dataUrl = String((body && body.dataUrl) || '');
  const m = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!m) throw new ProviderError('dataUrl 必须是 base64 data URL', 400, 'provider');
  const mime = m[1].toLowerCase();
  if (mime === 'image/heic' || mime === 'image/heif') {
    throw new ProviderError('HEIC/HEIF 格式浏览器无法显示：请在手机相册把照片转成 JPG（分享→存储为文件/截图）后再上传', 400, 'provider');
  }
  const extByMime = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
    'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg',
  };
  const ext = extByMime[mime];
  if (!ext) throw new ProviderError('不支持的媒体类型：' + mime, 400, 'provider');
  const mediaType = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'audio';
  const buffer = Buffer.from(m[2], 'base64');
  if (!buffer.length) throw new ProviderError('上传内容为空', 400, 'provider');
  if (buffer.length > ASSET_MAX_BYTES) throw new ProviderError('文件太大了，上限 8MB', 413, 'provider');
  const filename = saveOutputBuffer(opts || null, 'upload', ext, buffer);
  return { url: outputUrl(filename), mediaType, type: mediaType, kind: mediaType, filename, size: buffer.length };
}

function loadAccounts() { return store.load('accounts', seedAccounts()); }
function loadModels() { return store.load('models', seedModels()); }
function loadJobs() { return store.load('jobs', seedJobs()); }
function loadAssets() { return loadAssetsData(store); }


function queryList(url, name) {
  if (!url) return [];
  const vals = url.searchParams.getAll(name);
  const out = [];
  for (const v of vals) for (const part of String(v).split(',')) { const t = part.trim(); if (t) out.push(t); }
  return out;
}

function handleAssets(req, res, id, url) {
  const data = loadAssets();
  if (req.method === 'GET' && !id) {
    const filters = {
      type: url ? url.searchParams.get('type') : null,
      types: queryList(url, 'types'),
      tag: url ? url.searchParams.get('tag') : null,
      tags: queryList(url, 'tags'),
      folderId: url && url.searchParams.has('folderId') ? url.searchParams.get('folderId') : undefined,
      star: url ? url.searchParams.get('star') : null,
      projectId: url ? url.searchParams.get('projectId') : null,
      q: url ? url.searchParams.get('q') : null,
    };
    return sendJson(res, 200, {
      ok: true, assets: filterAssets(data.assets, filters),
      folders: data.folders.map((f) => publicFolder(f, data.assets)), tags: allAssetTags(data),
    });
  }
  if (req.method === 'POST' && !id) {
    return readBody(req, res, (body) => {
      try {
        const fresh = loadAssets();
        let input = body || {};
        if (input.dataUrl) {
          const up = saveDataUrlUpload(input);
          input = Object.assign({}, input, up, { url: up.url, filename: up.filename, size: up.size });
        }
        const asset = sanitizeAssetInput(input, null, fresh);
        if (!asset.url) return sendJson(res, 400, { ok: false, error: '资产缺少 url 或 dataUrl' });
        asset.id = nextId(fresh, 'asset');
        fresh.assets.unshift(asset);
        store.save('assets', fresh);
        sendJson(res, 200, { ok: true, asset: publicAsset(asset) });
      } catch (e) { sendJson(res, e.status || 400, { ok: false, error: e.message }); }
    });
  }
  if (req.method === 'PUT' && id) {
    return readBody(req, res, (body) => {
      const fresh = loadAssets();
      const idx = fresh.assets.findIndex((a) => a.id === id);
      if (idx < 0) return sendJson(res, 404, { ok: false, error: '资产不存在' });
      fresh.assets[idx] = sanitizeAssetInput(body || {}, fresh.assets[idx], fresh);
      store.save('assets', fresh);
      sendJson(res, 200, { ok: true, asset: publicAsset(fresh.assets[idx]) });
    });
  }
  if (req.method === 'DELETE' && id) {
    const fresh = loadAssets();
    const idx = fresh.assets.findIndex((a) => a.id === id);
    if (idx < 0) return sendJson(res, 404, { ok: false, error: '资产不存在' });
    const removed = fresh.assets.splice(idx, 1)[0];
    store.save('assets', fresh);
    // 仅当 outputs 文件不再被其他资产或画布节点引用时才删文件
    if (removed.filename && removed.url === outputUrl(removed.filename)) {
      const stillAsset = fresh.assets.some((a) => a.filename === removed.filename || a.url === removed.url);
      let stillCanvas = false;
      if (!stillAsset) {
        for (const p of loadProjects(store).projects || []) {
          const c = store.load('canvas:' + p.id, emptyCanvas());
          if ((c.nodes || []).some((n) => n.result === removed.url || parseContent(n).url === removed.url)) { stillCanvas = true; break; }
        }
      }
      if (!stillAsset && !stillCanvas) {
        try { fs.unlinkSync(path.join(OUTPUTS_DIR, path.basename(removed.filename))); } catch (e) { /* 文件已不存在 */ }
      }
    }
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleAssetMove(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  return readBody(req, res, (body) => {
    const ids = Array.isArray(body && body.ids) ? body.ids.map((x) => asStr(x, 100)).filter(Boolean) : [];
    if (!ids.length) return sendJson(res, 400, { ok: false, error: '先选要移动的素材' });
    if (ids.length > 1000) return sendJson(res, 400, { ok: false, error: '一次最多移动 1000 个素材' });
    const folderId = body && body.folderId ? asStr(body.folderId, 100) : null;
    const fresh = loadAssets();
    if (folderId && !fresh.folders.some((f) => f.id === folderId)) {
      return sendJson(res, 400, { ok: false, error: '目标文件夹不存在，请重新选择' });
    }
    const set = new Set(ids);
    const now = nowIso();
    let moved = 0;
    fresh.assets.forEach((a) => {
      if (!set.has(a.id)) return;
      a.folderId = folderId;
      a.updatedAt = now;
      moved++;
    });
    if (!moved) return sendJson(res, 404, { ok: false, error: '选中的素材不存在' });
    store.save('assets', fresh);
    return sendJson(res, 200, {
      ok: true, moved, folderId,
      assets: fresh.assets.filter((a) => set.has(a.id)).map(publicAsset),
      folders: fresh.folders.map((f) => publicFolder(f, fresh.assets)),
    });
  });
}

function handleAssetUpload(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  return readBody(req, res, (body) => {
    try {
      const up = saveDataUrlUpload(body || {});
      const fresh = loadAssets();
      const asset = sanitizeAssetInput(Object.assign({}, body || {}, up, {
        name: (body && (body.name || body.filename)) || '未命名素材', url: up.url,
      }), null, fresh);
      asset.id = nextId(fresh, 'asset');
      asset.filename = up.filename;
      asset.size = up.size;
      fresh.assets.unshift(asset);
      store.save('assets', fresh);
      sendJson(res, 200, { ok: true, asset: publicAsset(asset), url: up.url, mediaType: up.mediaType, filename: up.filename });
    } catch (e) { sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  });
}

function handleAssetFolders(req, res, id) {
  const data = loadAssets();
  if (req.method === 'GET' && !id) {
    return sendJson(res, 200, { ok: true, folders: data.folders.map((f) => publicFolder(f, data.assets)) });
  }
  if (req.method === 'POST' && !id) {
    return readBody(req, res, (body) => {
      const fresh = loadAssets();
      const now = nowIso();
      const folder = {
        id: nextId(fresh, 'folder'),
        name: asStr(body && body.name, 100).trim() || ('未命名文件夹' + (fresh.folders.length + 1)),
        createdAt: now, updatedAt: now,
      };
      fresh.folders.unshift(folder);
      store.save('assets', fresh);
      sendJson(res, 200, { ok: true, folder: publicFolder(folder, fresh.assets), folders: fresh.folders.map((f) => publicFolder(f, fresh.assets)) });
    });
  }
  if (req.method === 'PUT' && id) {
    return readBody(req, res, (body) => {
      const fresh = loadAssets();
      const folder = fresh.folders.find((f) => f.id === id);
      if (!folder) return sendJson(res, 404, { ok: false, error: '文件夹不存在' });
      const name = asStr(body && body.name, 100).trim();
      if (name) folder.name = name;
      folder.updatedAt = nowIso();
      store.save('assets', fresh);
      sendJson(res, 200, { ok: true, folder: publicFolder(folder, fresh.assets), folders: fresh.folders.map((f) => publicFolder(f, fresh.assets)) });
    });
  }
  if (req.method === 'DELETE' && id) {
    const fresh = loadAssets();
    const idx = fresh.folders.findIndex((f) => f.id === id);
    if (idx < 0) return sendJson(res, 404, { ok: false, error: '文件夹不存在' });
    fresh.folders.splice(idx, 1);
    fresh.assets.forEach((a) => { if (a.folderId === id) { a.folderId = null; a.updatedAt = nowIso(); } });
    store.save('assets', fresh);
    return sendJson(res, 200, { ok: true, folders: fresh.folders.map((f) => publicFolder(f, fresh.assets)) });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleAssetTags(req, res) {
  if (req.method === 'GET') {
    const data = loadAssets();
    return sendJson(res, 200, { ok: true, tags: allAssetTags(data), presetTags: ASSET_PRESET_TAGS.slice(), customTags: data.tags.slice() });
  }
  if (req.method === 'POST') {
    return readBody(req, res, (body) => {
      const tag = asStr(body && (body.tag || body.name), 40).trim();
      if (!tag) return sendJson(res, 400, { ok: false, error: '标签不能为空' });
      const fresh = loadAssets();
      registerAssetTags(fresh, [tag]);
      store.save('assets', fresh);
      sendJson(res, 200, { ok: true, tag, tags: allAssetTags(fresh), presetTags: ASSET_PRESET_TAGS.slice(), customTags: fresh.tags.slice() });
    });
  }
  if (req.method === 'DELETE') {
    return readBody(req, res, (body) => {
      const tag = asStr(body && (body.tag || body.name), 40).trim();
      if (!tag) return sendJson(res, 400, { ok: false, error: '标签不能为空' });
      if (ASSET_PRESET_TAGS.includes(tag)) return sendJson(res, 400, { ok: false, error: '系统标签不能删' });
      const fresh = loadAssets();
      let affected = 0;
      fresh.tags = (fresh.tags || []).filter((t) => t !== tag);
      (fresh.assets || []).forEach((a) => {
        if ((a.tags || []).includes(tag)) { a.tags = a.tags.filter((t) => t !== tag); affected++; }
      });
      store.save('assets', fresh);
      sendJson(res, 200, { ok: true, tag, affected, tags: allAssetTags(fresh), presetTags: ASSET_PRESET_TAGS.slice(), customTags: fresh.tags.slice() });
    });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleHistory(req, res, url, projectId, nodeId) {
  if (req.method === 'GET' && !projectId) {
    const filters = {
      type: url ? url.searchParams.get('type') : null,
      types: queryList(url, 'types'),
      star: url ? url.searchParams.get('star') : null,
      projectId: url ? url.searchParams.get('projectId') : null,
      range: url ? url.searchParams.get('range') : null,
      q: url ? url.searchParams.get('q') : null,
    };
    const history = filterHistoryItems(collectHistory(store), filters);
    return sendJson(res, 200, { ok: true, history, items: history });
  }
  if (req.method === 'PUT' && projectId && nodeId) {
    return readBody(req, res, (body) => {
      try {
        const star = setHistoryStar(store, projectId, nodeId, body && body.star === true);
        const item = collectHistory(store).find((it) => it.projectId === projectId && it.nodeId === nodeId) || null;
        sendJson(res, 200, { ok: true, star, item });
      } catch (e) { sendJson(res, e.status || 400, { ok: false, error: e.message }); }
    });
  }
  if (req.method === 'DELETE' && projectId && nodeId) {
    try {
      deleteHistoryItem(store, projectId, nodeId);
      return sendJson(res, 200, { ok: true });
    } catch (e) { return sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleHistoryStar(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  return readBody(req, res, (body) => {
    try {
      const projectId = body && (body.projectId || body.pid);
      const nodeId = body && body.nodeId;
      if (!projectId || !nodeId) return sendJson(res, 400, { ok: false, error: '缺少 projectId 或 nodeId' });
      const star = setHistoryStar(store, projectId, nodeId, body.star === true);
      sendJson(res, 200, { ok: true, star });
    } catch (e) { sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  });
}

function handleProjects(req, res, id) {
  if (req.method === 'GET' && !id) {
    const data = loadProjects(store);
    return sendJson(res, 200, { ok: true, projects: data.projects.map((p) => publicProject(store, p)) });
  }
  if (req.method === 'POST' && !id) {
    return readBody(req, res, (body) => {
      const data = loadProjects(store);
      const now = nowIso();
      const project = {
        id: nextId(data, 'p'),
        name: asStr(body && body.name, 100).trim() || ('未命名项目 ' + (data.projects.length + 1)),
        createdAt: now, updatedAt: now, cover: null,
      };
      data.projects.push(project);
      store.save('projects', data);
      store.save('canvas:' + project.id, emptyCanvas());
      // 一次返回项目+全列表+空画布：前端不再串行刷新/拉画布（慢链路下少两次往返）
      sendJson(res, 200, { ok: true, project: publicProject(store, project), projects: data.projects.map((p) => publicProject(store, p)), canvas: publicCanvas(emptyCanvas(), project.id) });
    });
  }
  if (req.method === 'PUT' && id) {
    return readBody(req, res, (body) => {
      const data = loadProjects(store);
      const project = data.projects.find((p) => p.id === id);
      if (!project) return sendJson(res, 404, { ok: false, error: '项目不存在' });
      const name = asStr(body && body.name, 100).trim();
      if (name) project.name = name;
      project.updatedAt = nowIso();
      store.save('projects', data);
      sendJson(res, 200, { ok: true, project: publicProject(store, project) });
    });
  }
  if (req.method === 'DELETE' && id) {
    const data = loadProjects(store);
    const idx = data.projects.findIndex((p) => p.id === id);
    if (idx < 0) return sendJson(res, 404, { ok: false, error: '项目不存在' });
    data.projects.splice(idx, 1);
    store.save('projects', data);
    store.remove('canvas:' + id);
    return sendJson(res, 200, { ok: true, projects: data.projects.map((p) => publicProject(store, p)) });
  }
  if (req.method === 'POST' && id === 'delete-batch') {
    return readBody(req, res, (body) => {
      const ids = new Set(Array.isArray(body && body.ids) ? body.ids.map(String) : []);
      const data = loadProjects(store);
      const before = data.projects.length;
      data.projects = data.projects.filter((p) => !ids.has(p.id));
      store.save('projects', data);
      for (const pid of ids) store.remove('canvas:' + pid);
      sendJson(res, 200, { ok: true, deleted: before - data.projects.length, projects: data.projects.map((p) => publicProject(store, p)) });
    });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

function handleCanvasState(req, res, url) {
  const queryProjectId = url ? url.searchParams.get('projectId') : null;
  if (req.method === 'GET') {
    try {
      const pid = resolveProjectId(store, queryProjectId);
      return sendJson(res, 200, publicCanvas(loadCanvasOf(store, pid), pid));
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  if (req.method === 'POST') {
    return readBody(req, res, (body) => {
      try {
        const pid = resolveProjectId(store, (body && body.projectId) || queryProjectId);
        const existing = loadCanvasOf(store, pid);
        const { canvas, idMap, droppedEdges, illegalEdges } = sanitizeCanvas(body, existing);
        // 用户在画布手改提示词：标记 promptOrigin=user，生成时逐字不动、不润色
        const oldPrompts = new Map((existing.nodes || []).map((n) => [n.id, n.prompt]));
        for (const n of canvas.nodes || []) {
          if (oldPrompts.has(n.id) && oldPrompts.get(n.id) !== n.prompt) {
            const nc = parseContent(n); nc.promptOrigin = 'user'; n.content = serializeContent(nc);
          }
        }
        saveCanvasOf(store, pid, canvas);
        sendJson(res, 200, { ok: true, projectId: pid, idMap, droppedEdges, illegalEdges, state: publicCanvas(canvas, pid) });
      } catch (e) {
        sendJson(res, e.status || 400, { ok: false, error: e.message });
      }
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
    return sendJson(res, 200, { ok: true, settings: publicAgentSettings(loadModels().agentSettings) });
  }
  if (req.method === 'POST') {
    return readBody(req, res, (body) => {
      try {
        const fresh = loadModels();
        fresh.agentSettings = sanitizeAgentSettings(body, fresh.agentSettings);
        store.save('models', fresh);
        sendJson(res, 200, { ok: true, settings: publicAgentSettings(fresh.agentSettings) });
      } catch (e) {
        sendJson(res, e.status || 400, { ok: false, error: e.message });
      }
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

function accountUsable(account, platform, taskRegion, nowMs, kind) {
  if (!account.enabled) return false;
  if (account.platform !== platform) return false;
  if (!regionOk(account, platform, taskRegion)) return false;
  if (quotaExhausted(account, nowMs)) return false;
  if (account.cooldownUntil && Date.parse(account.cooldownUntil) > nowMs) return false;
  if (platform === 'dola' && kind && dolaQuotaExhausted(account, kind, nowMs)) return false;
  return true;
}

function selectCandidates(accounts, opts) {
  const nowMs = opts.nowMs === undefined ? Date.now() : opts.nowMs;
  const tried = opts.tried || [];
  const rules = opts.rules || { preferredAccountId: null, rotation: 'leastUsed' };
  let pool = (accounts || []).filter((a) => accountUsable(a, opts.platform, opts.region || null, nowMs, opts.kind) && !tried.includes(a.id));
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
  if (quotaExhausted(account, nowMs)) return { ok: false, reason: '指定账号「' + account.name + '」额度已用完' };
  if (account.cooldownUntil && Date.parse(account.cooldownUntil) > now) return { ok: false, reason: '指定账号「' + account.name + '」冷却中（至 ' + account.cooldownUntil + '）' };
  return { ok: true };
}

function recordAttempt(store, accountId, success, nowMs, errKind, noCooldown) {
  const data = store.load('accounts', seedAccounts());
  const account = data.accounts.find((a) => a.id === accountId);
  if (!account) return;
  account.callCount += 1;
  account.lastUsedAt = nowIso(nowMs);
  if (success) {
    account.successCount += 1;
    if (account.quotaRemaining !== null && account.quotaRemaining !== undefined) {
      // 额度已到重置时间：先恢复为不限额再扣减，避免一次 quota 错误把账号永久杀死
      if (account.quotaRemaining <= 0 && quotaResetPassed(account, nowMs)) {
        account.quotaRemaining = null;
        account.quotaResetAt = null;
      } else {
        account.quotaRemaining = Math.max(0, account.quotaRemaining - 1);
      }
    }
  } else {
    account.failureCount += 1;
    // 内容审核/版权类失败是提示词问题不是账号问题，不冷却账号（否则手动重试被冷却挡住）
    if (errKind && !noCooldown) account.cooldownUntil = cooldownUntilFor(errKind, account, nowMs);
    if (errKind === 'quota') {
      account.quotaRemaining = 0;
      // 写明恢复时间：冷却到期后额度自动恢复，不再永久卡 0（2026-12-07 guava 实证：智谱账号被一次 TTS 429 永久杀死）
      account.quotaResetAt = account.cooldownUntil || nowIso((nowMs || Date.now()) + 6 * 60 * 60 * 1000);
    }
  }
  store.save('accounts', data);
}

// 额度是否已耗尽：quota<=0 且未到重置时间才算耗尽。
// 兼容存量：quotaResetAt 为空但 cooldownUntil 已过期（旧版 quota 错误只写冷却没写重置）视为已恢复；
// 手动设 0 且无冷却/无重置时间的账号仍按耗尽处理（保持既有测试语义）。
function quotaResetPassed(account, nowMs) {
  const now = nowMs || Date.now();
  if (account.quotaResetAt) return Date.parse(account.quotaResetAt) <= now;
  if (account.cooldownUntil) return Date.parse(account.cooldownUntil) <= now;
  return false;
}

function quotaExhausted(account, nowMs) {
  if (account.quotaRemaining === null || account.quotaRemaining === undefined) return false;
  if (account.quotaRemaining > 0) return false;
  return !quotaResetPassed(account, nowMs);
}

// ---------------------------------------------------------------------------
// Dola 额度账本（按账号记，图片/视频分别记）+ kill-switch + 连续链/锚点包
// 上限口径：图片 15 张/日、视频 3 条/日为用户 2026-12-07 口径（标注待核实），
// env DOLA_DAILY_IMAGE_LIMIT / DOLA_DAILY_VIDEO_LIMIT 可调；网关侧同名 env 做第二道闸。
// 账本按实际消耗记：图片任务按 Dola 实际产出张数（网关回 media_count，缺失按 1），视频按 1。
// ---------------------------------------------------------------------------
function dolaLimits(env) {
  const e = env || process.env;
  const img = Number(e.DOLA_DAILY_IMAGE_LIMIT);
  const vid = Number(e.DOLA_DAILY_VIDEO_LIMIT);
  return {
    image: Number.isFinite(img) && img > 0 ? Math.floor(img) : 15,
    video: Number.isFinite(vid) && vid > 0 ? Math.floor(vid) : 3,
  };
}

function dolaLedgerDate(nowMs) {
  return new Date(nowMs || Date.now()).toISOString().slice(0, 10);
}

function dolaLedgerOf(account, nowMs) {
  const today = dolaLedgerDate(nowMs);
  const led = account && account.dolaQuota;
  if (!led || led.date !== today) return { date: today, imageUsed: 0, videoUsed: 0 };
  return { date: today, imageUsed: led.imageUsed || 0, videoUsed: led.videoUsed || 0 };
}

function dolaQuotaExhausted(account, kind, nowMs, env) {
  const limits = dolaLimits(env);
  const led = dolaLedgerOf(account, nowMs);
  if (kind === 'image') return led.imageUsed >= limits.image;
  if (kind === 'video') return led.videoUsed >= limits.video;
  return false;
}

function recordDolaQuota(store, accountId, kind, units, nowMs) {
  const data = store.load('accounts', seedAccounts());
  const account = data.accounts.find((a) => a.id === accountId);
  if (!account) return null;
  const led = dolaLedgerOf(account, nowMs);
  const u = Math.max(1, Math.min(8, Math.floor(units || 1)));
  if (kind === 'image') led.imageUsed += u;
  else if (kind === 'video') led.videoUsed += u;
  else return null;
  account.dolaQuota = led;
  store.save('accounts', data);
  return led;
}

function markDolaQuotaExhausted(store, accountId, kind, nowMs, env) {
  const limits = dolaLimits(env);
  const data = store.load('accounts', seedAccounts());
  const account = data.accounts.find((a) => a.id === accountId);
  if (!account) return null;
  const led = dolaLedgerOf(account, nowMs);
  if (kind === 'image') led.imageUsed = Math.max(led.imageUsed, limits.image);
  else if (kind === 'video') led.videoUsed = Math.max(led.videoUsed, limits.video);
  account.dolaQuota = led;
  store.save('accounts', data);
  return led;
}

function dolaQuotaSummary(account, nowMs, env) {
  const limits = dolaLimits(env);
  const led = dolaLedgerOf(account, nowMs);
  return {
    date: led.date,
    imageUsed: led.imageUsed, imageLimit: limits.image,
    videoUsed: led.videoUsed, videoLimit: limits.video,
  };
}

// Dola 通道 kill-switch：env DOLA_DISABLED=1 时画布侧直接拒绝提交（不烧额度）。
// guava 关闭方法：在 ~/canvas/.env 加一行 DOLA_DISABLED=1 后重启画布进程（保活脚本会拉起新进程读 .env）。
function dolaDisabled(env) {
  const v = String(((env || process.env).DOLA_DISABLED) || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

// 连续链划分：动作/场景连续、必须同会话接力的段归一条链；独立镜头各自成链。
// 规则：分镜节点按 shotGroupId/groupId 分组（无组则每分镜一条链）；
// 视频/图片节点继承其关联分镜（上下游 BFS 找到的最近分镜）的链；
// 无分镜关联的视频续接链按续接根视频归链；其余独立节点自成一条链。
function chainKeyForNode(canvas, node) {
  // 用户定版：单一会话纪律——一个项目内，视频生成只用一个 Dola 会话，图片生成另开一个会话只生图；
  // 全部段落/图片在同一会话里延续上下文，保剧情、风格、人物、场景一致性。链钉（账号/模型）随之按模态钉。
  if (!node) return 'img';
  if (node.nodeType === 'video' || node.nodeType === 'compose') return 'vid';
  return 'img';
}

// 链→账号钉住：存 projects.json 的 project.chainPins{chainKey: accountId}。
// 链开工前钉住账号额度到顶时把整条链切到其他账号（更新钉住）；已开工的链不中途换号，除非登录失效/额度撞墙。
function getChainPin(store, pid, chainKey) {
  const data = store.load('projects', seedProjects());
  const p = (data.projects || []).find((x) => x.id === pid);
  if (!p) return null;
  if (p.chainPins && p.chainPins[chainKey]) return p.chainPins[chainKey];
  return p.dolaAccountId || null;
}

function setChainPin(store, pid, chainKey, accountId) {
  if (!accountId) return;
  const data = store.load('projects', seedProjects());
  const p = (data.projects || []).find((x) => x.id === pid);
  if (!p) return;
  p.chainPins = p.chainPins || {};
  if (p.chainPins[chainKey] !== accountId) {
    p.chainPins[chainKey] = accountId;
    store.save('projects', data);
  }
}

// 链→模型钉住：同一条链不中途换模型（换模型必漂移）；节点明确选了模型时以明确选择为准并更新钉住
function getChainModel(store, pid, chainKey) {
  const data = store.load('projects', seedProjects());
  const p = (data.projects || []).find((x) => x.id === pid);
  return (p && p.chainModels && p.chainModels[chainKey]) || null;
}

function setChainModel(store, pid, chainKey, modelId) {
  if (!modelId) return;
  const data = store.load('projects', seedProjects());
  const p = (data.projects || []).find((x) => x.id === pid);
  if (!p) return;
  p.chainModels = p.chainModels || {};
  if (p.chainModels[chainKey] !== modelId) {
    p.chainModels[chainKey] = modelId;
    store.save('projects', data);
  }
}

// 锚点包：每个账号开工前注入同一套锚点，跨账号一致性靠锚点包、不靠会话记忆（取舍见设计文档）。
// 内容：角色参考图集（content.role='anchor' 或标题含 角色/锚点/定妆 的图片/上传图节点）、
// 风格锁定提示词（content.role='style' 或标题含 风格 的文本节点）、剧本设定摘要（项目名+分镜描述拼接）。
function buildAnchorPack(store, canvas, pid) {
  const nodes = canvas.nodes || [];
  const refs = nodes.filter((n) => nodeMediaType(n) === 'image'
    && ((parseContent(n).role === 'anchor') || /角色|锚点|定妆|场景/.test(n.title || '')));
  const refRoleOf = (n) => (/场景/.test(n.title || '') && !/角色|定妆/.test(n.title || '') ? 'sceneAnchor' : 'anchor');
  const styleNodes = nodes.filter((n) => n.nodeType === 'text'
    && ((parseContent(n).role === 'style') || /风格/.test(n.title || '')));
  const style = styleNodes.map((n) => (n.result || n.prompt || '').trim()).filter(Boolean).join('；').slice(0, 600);
  const pdata = store.load('projects', seedProjects());
  const project = (pdata.projects || []).find((x) => x.id === pid);
  const shots = nodes.filter((n) => n.nodeType === 'storyboard')
    .map((n) => { const c = parseContent(n); return ((c && (c.description || c.shotDescription)) || n.prompt || '').trim(); })
    .filter(Boolean);
  const summary = ((project ? project.name : '') + ' ' + shots.join('；')).trim().slice(0, 800);
  const refPairs = refs.map((n) => ({
    url: n.nodeType === 'upload' ? ((parseContent(n).dataUrl) || n.result) : n.result,
    role: refRoleOf(n),
  })).filter((p) => p.url);
  const refUrls = refPairs.map((p) => p.url);
  // 角色文字锁定：锚点节点的标题+提示词写成文字外观描述，每段都带上（跨账号不靠会话记忆）
  const characters = refs.filter((n) => refRoleOf(n) === 'anchor').map((n) => {
    const desc = String(n.prompt || parseContent(n).description || '').trim();
    return (n.title ? n.title + '：' : '') + desc;
  }).filter((x) => x.replace(/[:：\s]/g, '').length > 1).join('；').slice(0, 800);
  // 长剧跨集：资产库里打了 角色/锚点/定妆 标签的图片资产也进锚点包（同角色跨项目复用）
  const assetRefs = [];
  try {
    const adata = store.load('assets', seedAssets());
    for (const a of (adata.assets || [])) {
      const tags = sanitizeAssetTags(a.tags);
      const isImg = (ASSET_TYPES.includes(a.type) ? a.type : inferAssetType(a)) === 'image';
      if (isImg && a.url && tags.some((t) => /角色|锚点|定妆|场景/.test(t))) {
        assetRefs.push({ url: a.url, role: tags.some((t) => /场景/.test(t)) && !tags.some((t) => /角色|定妆/.test(t)) ? 'sceneAnchor' : 'anchor' });
      }
    }
  } catch (e) { /* 资产库读不到不阻断生成 */ }
  const allPairs = refPairs.concat(assetRefs.filter((p) => !refUrls.includes(p.url)));
  const allRefUrls = allPairs.map((p) => p.url);
  return {
    refNodeIds: refs.map((n) => n.id),
    refUrls: allRefUrls,
    refRoles: allPairs.map((p) => p.role),
    characters,
    style,
    summary,
    hasAnchor: !!(allRefUrls.length || characters || style || summary),
  };
}

// 项目接力包（层层压）：换账号接力时，把整个画布项目前面全部素材与状态压成一包给新账号——
// 定妆锚点（图+角色文字）→已生成的关键帧/图片→已完成段落（剧情推进+拆解结束状态）→风格与设定。
// 新账号在该项目第一次生成时先吃全包，之后靠自己的单一会话延续；包与平台无关，豆包通道接通后同一包可用。
function buildRelayPackage(store, canvas, pid, currentNode) {
  const nodes = canvas.nodes || [];
  const pack = buildAnchorPack(store, canvas, pid);
  const doneImages = nodes.filter((n) => n.nodeType === 'image' && n.status === 'success' && n.result && (!currentNode || n.id !== currentNode.id));
  const doneVideos = nodes.filter((n) => n.nodeType === 'video' && n.status === 'success' && n.result && (!currentNode || n.id !== currentNode.id));
  const parts = [];
  if (pack.characters) parts.push('角色锁定：' + pack.characters);
  if (pack.style) parts.push('风格锁定：' + pack.style);
  if (pack.summary) parts.push('项目设定：' + pack.summary);
  if (doneImages.length) {
    parts.push('已定关键帧：' + doneImages.slice(-6).map((n) => (n.title || '图片') + '（' + String(n.prompt || '').slice(0, 60) + '）').join('；'));
  }
  if (doneVideos.length) {
    const segs = doneVideos.slice(-4).map((n) => {
      const c = parseContent(n);
      const end = c.prevBreakdown && c.prevBreakdown.endState ? '，结束状态：' + c.prevBreakdown.endState : '';
      return (n.title || '段落') + '：' + String(n.prompt || '').slice(0, 80) + end;
    });
    parts.push('剧情已推进：' + segs.join('；'));
  }
  const text = parts.length
    ? '【项目接力包】本项目前面全部素材与状态如下，生成必须与之保持全部一致（人物、服装、场景、画风、剧情）：' + parts.join('。') + '。'
    : '';
  // 接力附件候选：最近完成的关键帧图（定妆锚点图已单独成层，这里只补普通关键帧层）
  const keyframeUrls = doneImages
    .filter((n) => parseContent(n).role !== 'anchor' && !/角色|锚点|定妆|场景/.test(n.title || ''))
    .slice(-3).map((n) => n.result).filter(Boolean);
  // 视频层：最近一段已完成视频文件本身也要接过去（动作/运镜/画面质感靠它对齐，文字替代不了）
  const latestVideo = doneVideos.length ? doneVideos[doneVideos.length - 1].result : null;
  return { text, keyframeUrls, latestVideo, imageCount: doneImages.length, videoCount: doneVideos.length };
}

function relayPrimedKey(pid, accountId, chainKey) { return pid + '|' + accountId + '|' + chainKey; }
function isRelayPrimed(store, pid, accountId, chainKey) {
  try {
    const d = store.load('relay', { primed: {} });
    return !!(d.primed && d.primed[relayPrimedKey(pid, accountId, chainKey)]);
  } catch (e) { return false; }
}
function markRelayPrimed(store, pid, accountId, chainKey) {
  try {
    const d = store.load('relay', { primed: {} });
    d.primed = d.primed || {};
    d.primed[relayPrimedKey(pid, accountId, chainKey)] = Date.now();
    store.save('relay', d);
  } catch (e) { /* 标记失败不阻断生成，下次会再带接力包 */ }
}

function anchorPrefixOf(pack) {
  if (!pack || !pack.hasAnchor) return '';
  const parts = ['【锚点包·一致性锁定】'];
  if (pack.characters) parts.push('角色外观锁定（每段严格照此，不得改脸型/发型/服装/标志物）：' + pack.characters);
  if (pack.style) parts.push('画风锁定（每段严格照此，不得换渲染风格与质感）：' + pack.style + '。画风与定妆图完全一致，保持同一渲染风格与质感，禁止变成绘画、插画、动漫或油画感（原提示词明确要求该风格时除外）。');
  else if (pack.refUrls.length) parts.push('画风锁定：画风与定妆图完全一致，保持同一渲染风格与质感，禁止变成绘画、插画、动漫或油画感（原提示词明确要求该风格时除外）。');
  if (pack.summary) parts.push('剧本设定：' + pack.summary);
  if (pack.refUrls.length) parts.push('角色外观严格按参考图（同一角色同一张脸、同一服装），不得换脸换装。');
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// 统一调度器 v3：账号串行锁+间隔、跨平台路由链、链式账号亲和、下游自动接力
// 规则（用户定）：一个账号一次只跑一个任务、任务间隔 10 秒；失败换号整任务重跑；
// 同一条生成链（一个剧本）优先固定同一账号保一致性，额度/健康不允许才换号；
// 上游成功后下游自动排队接力，不再靠人逐个点。
// ---------------------------------------------------------------------------
const accountLocks = new Map(); // accountId -> { tail: Promise, lastEndAt: number, running: boolean }

function accountGapMs(opts) {
  if (opts && opts.accountGapMs !== undefined) return opts.accountGapMs;
  const env = (opts && opts.env) || process.env;
  const v = Number(env.SCHEDULER_ACCOUNT_GAP_MS);
  return Number.isFinite(v) && v >= 0 ? v : 10000;
}

async function withAccountLock(accountId, opts, fn) {
  const gap = accountGapMs(opts);
  const sleep = (opts && opts.sleep) || defaultSleep;
  let entry = accountLocks.get(accountId);
  if (!entry) { entry = { tail: Promise.resolve(), lastEndAt: 0, running: false }; accountLocks.set(accountId, entry); }
  const run = entry.tail.then(async () => {
    const wait = entry.lastEndAt ? entry.lastEndAt + gap - Date.now() : 0;
    if (wait > 0) await sleep(wait);
    entry.running = true;
    try { return await fn(); } finally { entry.running = false; entry.lastEndAt = Date.now(); }
  });
  entry.tail = run.catch(() => {});
  return run;
}

// 跨平台路由链：主平台全灭（无可用账号/无密钥/调用失败）时按链降级；视频只走 Dola（用户定，不降级）
const ROUTES = {
  text: ['workbuddy', 'deepseek', 'zhipu'],
  vision: ['workbuddy', 'antling', 'zhipu'],
  image: ['dola', 'zhipu'],
  video: ['dola'],
  audio: ['zhipu'],
  compress: ['workbuddy', 'deepseek', 'zhipu'],
  model: ['workbuddy', 'deepseek', 'zhipu'],
};

function routeChainFor(plan) {
  if ((plan.kind === 'text' || plan.kind === 'model') && plan.visionImage) return ROUTES.vision.slice();
  return (ROUTES[plan.kind] || [plan.platform]).slice();
}

// 为路由链上的某个平台重建计划（换平台+换模型，提示词/参考图/时长不变）
function planForPlatform(store, plan, platform) {
  const modelsData = store.load('models', seedModels());
  const models = modelsData.models;
  const next = Object.assign({}, plan, { platform, provider: platform === 'other' ? plan.provider : platform });
  if (plan.kind === 'image') {
    if (platform === 'dola') {
      next.model = pickModel(models, (m) => m.provider === 'dola' && /seedream-auto/i.test(m.modelName || ''))
        || pickModel(models, (m) => m.provider === 'dola' && /seedream/i.test(m.modelName || ''))
        || { id: 'adhoc_dola_image', provider: 'dola', displayName: 'Dola Seedream（跟随 Dola 当前选择，生图）', modelName: 'seedream-auto', baseUrl: '', credentialRef: 'DOLA_GATEWAY_URL', enabled: true };
    } else if (platform === 'zhipu') {
      next.model = pickModel(models, (m) => m.provider === 'zhipu' && /cogview/i.test(m.modelName || ''))
        || { id: 'adhoc_cogview', provider: 'zhipu', displayName: '智谱 CogView-3-Flash（生图）', modelName: 'cogview-3-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true };
    }
    return next;
  }
  if (plan.visionImage) {
    if (platform === 'workbuddy') next.model = pickModel(models, (m) => m.provider === 'workbuddy' && /glm-5\.3-flash/i.test(m.modelName || ''));
    else if (platform === 'antling') next.model = pickModel(models, (m) => m.provider === 'antling' && /ling-3\.2/i.test(m.modelName || ''));
    else if (platform === 'zhipu') next.model = pickModel(models, (m) => m.provider === 'zhipu' && /glm-4v/i.test(m.modelName || ''))
      || { id: 'adhoc_glm4v', provider: 'zhipu', displayName: '智谱 GLM-4V-Flash（看图）', modelName: 'glm-4v-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true };
    next.provider = next.model ? next.model.provider : platform;
    return next;
  }
  // 纯文本类
  if (platform === 'workbuddy') next.model = pickModel(models, (m) => m.provider === 'workbuddy' && /deepseek/i.test(m.modelName || ''));
  else if (platform === 'deepseek') next.model = pickModel(models, (m) => m.provider === 'deepseek');
  else if (platform === 'zhipu') next.model = pickModel(models, (m) => m.provider === 'zhipu' && /glm-4-flash/i.test(m.modelName || '') && !/glm-4v/i.test(m.modelName || ''))
    || { id: 'adhoc_glm4flash', provider: 'zhipu', displayName: '智谱 GLM-4-Flash（文本）', modelName: 'glm-4-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true };
  next.provider = next.model ? next.model.provider : platform;
  return next;
}

// 下游自动接力：上游成功后，下游节点全部上游就绪则自动建任务排队（同一条链、同一账号亲和）
function downstreamNodes(canvas, nodeId) {
  const ids = (canvas.edges || []).filter((e) => e.source === nodeId).map((e) => e.target);
  return (canvas.nodes || []).filter((n) => ids.includes(n.id));
}

function upstreamReady(canvas, node) {
  const ups = upstreamNodes(canvas, node.id);
  if (!ups.length) return false;
  return ups.every((n) => n.status === 'success' || (n.nodeType === 'upload' && !!n.result) || n.nodeType === 'account' || n.nodeType === 'storyboard');
}

function chainDownstream(store, job, accountId, opts) {
  const pid = resolveProjectId(store, job.projectId);
  const canvas = loadCanvasOf(store, pid);
  const chained = [];
  // 分镜口径：分镜/文本类上游完成不自动触发生成下游图片/视频（分镜只是分好镜）；
  // 只有显式流水线（dispatchProject 的 chainId）或媒体上游（图->视频等生成链续接）才自动接力
  const upstreamNode = findNode(canvas, job.nodeId);
  const upstreamIsTextual = upstreamNode && ['storyboard', 'text', 'compress', 'model'].includes(upstreamNode.nodeType);
  for (const down of downstreamNodes(canvas, job.nodeId)) {
    if (!GENERATABLE.includes(down.nodeType)) continue;
    if (upstreamIsTextual && !job.chainId && ['image', 'video', 'compose', 'audio'].includes(down.nodeType)) continue;
    if (down.status === 'running') continue;
    if (!upstreamReady(canvas, down)) continue;
    const jobsData = store.load('jobs', seedJobs());
    if (jobsData.jobs.some((j) => j.nodeId === down.id && j.projectId === pid && ['queued', 'running'].includes(j.status))) continue;
    if (down.nodeType === 'compose') {
      const seg = collectComposeSegments(canvas, down);
      if (!seg.segments.length || seg.missing.length) continue;
    }
    try {
      const next = createJob(store, down.id, null, pid, {
        chainId: job.chainId || job.id,
        chainAccountId: accountId || job.chainAccountId || null,
        autoChainedFrom: job.nodeId,
      });
      chained.push(next.id);
      setImmediate(() => {
        executeJob(store, next.id, opts).catch((e) => {
          try { failJob(store, next, '生成执行异常：' + e.message); } catch (e2) { /* 忽略 */ }
        });
      });
    } catch (e) { /* 下游连线不合法等：跳过，不阻断上游成功 */ }
  }
  return chained;
}

// ---------------------------------------------------------------------------
// 供应商适配器（服务端调用；密钥只从环境变量读）
// ---------------------------------------------------------------------------
function defaultSleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function httpJson(fetchImpl, url, options) {
  const o = Object.assign({}, options || {});
  const timeoutMs = o.timeoutMs || 60000;
  delete o.timeoutMs;
  // 出站请求一律带超时：隧道半开/上游不回包时不无限挂起（文本默认 60s，调用方可调）
  if (!o.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    o.signal = AbortSignal.timeout(timeoutMs);
  }
  let res;
  try {
    res = await fetchImpl(url, o);
  } catch (e) {
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new ProviderError(timedOut ? '网络请求超时（' + Math.round(timeoutMs / 1000) + ' 秒无响应）' : '网络请求失败：' + e.message, 0, 'transient');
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
    else if (provider === 'antling') base = 'https://api.ant-ling.com/v1';
    else if (provider === 'workbuddy') base = (opts.env || process.env).WORKBUDDY_GATEWAY_URL || '';
    if (!base) throw new ProviderError('该模型未配置 baseUrl，无法调用', 0, 'provider');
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
  // 远程图落盘到 outputs（远程链接会过期且带水印域名，节点结果不能只存外链）；下载失败才退回外链
  try {
    const f = opts.fetchImpl || fetch;
    const r = await f(url);
    if (r && r.ok) {
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length) {
        const ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
        const ext = ct.includes('jpeg') || /\.jpe?g(\?|$)/i.test(url) ? 'jpg' : ct.includes('webp') ? 'webp' : 'png';
        return outputUrl(saveOutputBuffer(opts, 'zhipu-image', ext, buf));
      }
    }
  } catch (e) { /* 下载失败退回外链，节点仍可用 */ }
  return url;
}

async function zhipuVideo(opts) {
  const base = (opts.baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.apiKey };
  const body = { model: opts.modelName || 'cogvideox-flash', prompt: opts.prompt };
  if (opts.imageUrl && (/^https?:\/\//.test(opts.imageUrl) || /^data:image\//.test(opts.imageUrl))) body.image_url = opts.imageUrl;
  if (opts.durationSeconds) body.duration = opts.durationSeconds >= 8 ? 10 : 5;
  const submit = await httpJson(opts.fetchImpl, base + '/videos/generations', {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const taskId = submit && (submit.id || (submit.data && submit.data.id));
  if (!taskId) throw new ProviderError('智谱视频提交未返回任务 id', 200, 'provider');
  const pollMs = opts.pollMs || 2000;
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

// Dola 提示词优化层：生成前用文本模型把用户的话整理成结构化生成提示词（主体/动作/镜头/光影/风格），
// 让 Dola 照着画而不是猜。规则：带参考图的节点不优化（用户图文原样送的铁律）；优化失败/无密钥时原样用原提示词，绝不阻断生成。
// 参考说明：附件编号与实际挂载顺序一一对应，模型一看就知道每个附件是干什么的
const REF_ROLE_TEXT = {
  prevVideo: '上一段视频，动作与场景连续性以此为准',
  tail: '上一段尾帧，本段从这一帧的姿态开始',
  anchor: '角色定妆图，人物长相与服装以此为准，不得改变',
  keyframe: '本镜关键帧，画面构图与起始姿态以此为准',
  refImage: '参考图，画面内容与构图以此为准',
  sceneAnchor: '场景参考图，场景布局、光影与氛围以此为准',
  compRef: '构图参考图，画面构图与主体位置以此为准',
  userRef: '用户上传参考图，画面内容以此为准',
};
function buildReferenceNote(roles) {
  const list = (roles || []).filter((r) => REF_ROLE_TEXT[r]);
  if (!list.length) return '';
  return '【参考说明】' + list.map((r, i) => '附件' + (i + 1) + '：' + REF_ROLE_TEXT[r]).join('；') + '。';
}
const STYLE_LOCK = '画风与参考图及上一段完全一致，保持同一渲染风格与质感，禁止变成绘画、插画、动漫或油画感（原提示词明确要求该风格时除外）。';
const CONTINUATION_RESTRICTION = '【续接限制】全部一致性锁定，一丝不许漂：人物长相、服装、发型与上一段完全一致；场景布局、道具位置、光线氛围与上一段延续一致；剧情承接上一段——事件顺序、人物关系与情绪状态延续，不得跳戏、不得改设定、不得新增原剧情没有的人物；从上一段尾帧的姿态继续，动作衔接自然；镜头保持同侧、视线方向连续；避开大转头与长特写；' + STYLE_LOCK + '画面无文字、无水印。';
const ANCHOR_RESTRICTION = '【生成限制】全部一致性锁定，一丝不许漂：人物长相、服装、发型严格按定妆图，不得改变；场景与参考图延续一致；剧情与设定按提示词，不得新增原提示词没有的人物与事件；' + STYLE_LOCK + '画面无文字、无水印。';

// 上一段视频文件作参考：物化到临时文件后转 data URL（超上限返回 null，调用方降级尾帧+锚点并记日志）
async function referenceVideoDataUrl(source, opts) {
  const o = opts || {};
  const maxBytes = o.maxRefVideoBytes || 25 * 1024 * 1024;
  const tmp = path.join(outputsDirOf(o), '.refv_' + randSuffix() + '.mp4');
  try {
    await materializeMedia(source, tmp, o);
    const st = fs.statSync(tmp);
    if (st.size > maxBytes) return null;
    return 'data:video/mp4;base64,' + fs.readFileSync(tmp).toString('base64');
  } catch (e) {
    return null;
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* 忽略 */ }
  }
}

async function refineDolaPrompt(kind, plan, opts) {
  // 同一任务多次尝试复用同一改写结果：提示词逐字一致，网关去重才生效（防换号重试改写出新提示词重复烧额度）
  if (plan.refinedPrompt) return plan.refinedPrompt;
  const original = String(plan.prompt || '').trim();
  if (!original) return original;
  if (plan.userWritten) return original; // 用户自写提示词逐字不动，润色不许改（润色加人物问题根治）
  if (plan.referenceImage) return original;
  const env = (opts && opts.env) || process.env;
  const fetchImpl = (opts && opts.fetchImpl) || fetch;
  const candidates = [];
  if (env.WORKBUDDY_API_KEY && env.WORKBUDDY_GATEWAY_URL) candidates.push({ provider: 'workbuddy', apiKey: env.WORKBUDDY_API_KEY, modelName: 'deepseek-v4.1-flash' });
  if (env.ZHIPU_API_KEY) candidates.push({ provider: 'zhipu', apiKey: env.ZHIPU_API_KEY, modelName: 'glm-4-flash' });
  if (!candidates.length) return original;
  const ask = kind === 'video'
    ? '把下面这段话改写成一条给 AI 视频生成模型用的中文提示词。要求：写清主体与外观、动作过程、镜头运动、场景与光影、画面风格；时长按 10 秒设计，动作不要太复杂以免人物变形；不得新增原话没有的人物、主体或物体，不得改变人物外观与服装；只输出提示词本身，不要解释，不要加引号。\n\n原话：' + original
    : '把下面这段话改写成一条给 AI 图像生成模型用的中文提示词。要求：写清主体与外观、姿势与表情、场景、光影、构图与画面风格；不得新增原话没有的人物、主体或物体，不得改变人物外观与服装；只输出提示词本身，不要解释，不要加引号。\n\n原话：' + original;
  for (const c of candidates) {
    try {
      const text = await chatCompletion({ fetchImpl, provider: c.provider, env, modelName: c.modelName, apiKey: c.apiKey, prompt: ask });
      const refined = String(text || '').trim().replace(/^["“]|["”]$/g, '');
      if (refined && refined.length >= 8) {
        plan.originalPrompt = original;
        plan.refinedPrompt = refined;
        return refined;
      }
    } catch (e) { /* 优化失败就换下一个候选，全失败用原提示词 */ }
  }
  return original;
}

// Dola 池适配器：经本机池网关（浏览器驱动 Seedream/Seedance）异步任务生成，产物落盘到 outputs。
// 网关地址来自 DOLA_GATEWAY_URL（resolveKey 注入为 apiKey），默认 http://127.0.0.1:18080。
async function dolaGenerate(kind, opts) {
  const fetchImpl = opts.fetchImpl || fetch;
  const gateway = String(opts.gatewayUrl || DOLA_GATEWAY_DEFAULT).replace(/\/$/, '');
  // 生图回传时多加一句"只生成一张"：Dola 默认批量出 4 张变体，指令压住张数；用户提示词原文不动，指令另起一句。
  // 先看提示词：提示词本身要多张（多张/组图/套图/系列/N张等）就不加这句，按提示词来。
  const wantsMany = /(多张|几张|组图|套图|系列图|一组|一套|[二两三四五六七八九十\d]+\s*张|multiple images|set of|series of)/i.test(String(opts.prompt || ''));
  const body = { prompt: kind === 'image' && !wantsMany ? String(opts.prompt || '') + '\n只生成一张图片，不要生成多张变体。' : opts.prompt };
  if (opts.sessionKey) body.session_key = String(opts.sessionKey);
  if (opts.accountId) body.account_id = String(opts.accountId);
  if (opts.modelName) body.model = String(opts.modelName);
  if (opts.idempotencyKey) body.idempotency_key = String(opts.idempotencyKey);
  if (opts.ratio) body.ratio = opts.ratio;
  if (kind === 'video' && opts.durationSeconds) body.duration = opts.durationSeconds;
  const refList = (Array.isArray(opts.referenceImages) && opts.referenceImages.length ? opts.referenceImages : (opts.referenceImage ? [opts.referenceImage] : []))
    .filter((r) => r && (String(r).startsWith('data:image') || /^https?:\/\//.test(String(r)))).slice(0, 3);
  if (refList.length) {
    body.ref_image_data_urls = refList.filter((r) => String(r).startsWith('data:image'));
    body.ref_image_urls = refList.filter((r) => /^https?:\/\//.test(String(r)));
    if (String(refList[0]).startsWith('data:image')) body.ref_image_data_url = refList[0];
    else body.ref_image_url = refList[0];
  }
  if (opts.referenceVideo && String(opts.referenceVideo).startsWith('data:video')) body.ref_video_data_url = opts.referenceVideo;
  // 网关对外（经隧道）时须带调用方令牌：DOLA_GATEWAY_TOKEN 环境变量，未设则不带头（本机回环旧行为）。
  const gwToken = String(opts.gatewayToken || process.env.DOLA_GATEWAY_TOKEN || '');
  const gwHeaders = gwToken ? { 'x-gateway-token': gwToken } : {};
  let submit;
  try {
    submit = await httpJson(fetchImpl, gateway + (kind === 'image' ? '/v1/images/generations' : '/v1/videos/generations'), {
      method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, gwHeaders), body: JSON.stringify(body), timeoutMs: 30000,
    });
  } catch (e) {
    // 提交请求本身失败：网关可能已收到（连接在响应前断开），标记 ambiguous 防换号重提重复烧额度。
    // 明确 HTTP 错误（4xx/5xx 有响应）则网关未建任务，不算 ambiguous。
    if (!e.status) e.ambiguousSubmit = true;
    throw e;
  }
  const taskId = submit && submit.id;
  if (!taskId) throw new ProviderError('Dola 网关未返回任务 id', 200, 'provider');
  if (opts.onMeta) opts.onMeta({ gatewayTaskId: taskId, dedup: !!(submit && submit.dedup) });
  const pollMs = opts.pollMs || 2000;
  const deadlineMs = opts.deadlineMs || (kind === 'video' ? 17 * 60 * 1000 : 6 * 60 * 1000);
  const sleep = opts.sleep || defaultSleep;
  const started = Date.now();
  let pollFails = 0;
  for (;;) {
    await sleep(pollMs);
    const elapsed = Date.now() - started;
    if (opts.onProgress) opts.onProgress(Math.min(90, Math.floor((elapsed / deadlineMs) * 90)));
    let task;
    try {
      task = await httpJson(fetchImpl, gateway + '/v1/tasks/' + encodeURIComponent(taskId), { method: 'GET', headers: gwHeaders, timeoutMs: 15000 });
      pollFails = 0;
    } catch (e) {
      // 轮询瞬时失败不判任务失败（任务可能仍在生成），连续失败 5 次才放弃；放弃也不重提
      pollFails += 1;
      if (pollFails >= 5) {
        const err = new ProviderError('Dola 任务状态查询连续失败（任务可能仍在生成）：' + e.message, 0, 'transient');
        err.ambiguousSubmit = true;
        throw err;
      }
      if (elapsed > deadlineMs) {
        const err = new ProviderError('Dola 生成超时（' + Math.round(deadlineMs / 60000) + ' 分钟未完成）', 0, 'transient');
        err.ambiguousSubmit = true;
        throw err;
      }
      continue;
    }
    if (task && task.status === 'success' && task.file) {
      let res;
      try {
        res = await fetchImpl(gateway + '/files/' + encodeURIComponent(task.file), { method: 'GET', headers: gwHeaders });
      } catch (e) {
        throw new ProviderError('Dola 产物下载失败：' + e.message, 0, 'transient');
      }
      if (!res.ok) throw new ProviderError('Dola 产物下载失败（HTTP ' + res.status + '）', res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new ProviderError('Dola 产物为空', 200, 'provider');
      const ext = kind === 'image' ? 'png' : 'mp4';
      const filename = saveOutputBuffer(opts, kind === 'image' ? 'dola-image' : 'dola-video', ext, buf);
      if (opts.onMeta) opts.onMeta({
        gatewayTaskId: taskId, dedup: !!(submit && submit.dedup),
        modelLabel: task.model || null, session: task.session || null, modelSwitchMs: task.model_switch_ms ?? null,
        mediaCount: task.media_count || (Array.isArray(task.media) ? task.media.length : 1),
      });
      return outputUrl(filename);
    }
    if (task && task.status === 'fail') {
      const code = String(task.error || '未知错误');
      if (/daily-limit|usage limit/i.test(code)) throw new ProviderError('Dola 今日免费生成额度已用完（池账号每日免费额度，明日重置或换账号）', 429, 'quota');
      if (/copyright/i.test(code)) { const e = new ProviderError('Dola 生成被版权拦截（生成音频触发）：提示词加无音乐无配音或换参考图重试', 200, 'provider'); e.noCooldown = true; throw e; }
      if (/content-refused/i.test(code)) { const e = new ProviderError('Dola 内容审核拒绝该提示词/参考图：换提示词或参考图重试', 400, 'provider'); e.noCooldown = true; throw e; }
      if (/no-ack/i.test(code)) {
        const err = new ProviderError('Dola 提交未确认（Dola 可能已开始生成），已停止自动重试防重复烧额度：稍后看 Dola 会话，确认没生成再手动重试', 0, 'transient');
        err.ambiguousSubmit = true;
        throw err;
      }
      if (/timeout-no-media/i.test(code)) {
        const err = new ProviderError('Dola 生成超时未取到产物（Dola 侧可能已生成），已停止自动重试防重复烧额度', 0, 'transient');
        err.ambiguousSubmit = true;
        throw err;
      }
      throw new ProviderError('Dola 生成失败：' + code, 200, 'provider');
    }
    if (elapsed > deadlineMs) {
      const err = new ProviderError('Dola 生成超时（' + Math.round(deadlineMs / 60000) + ' 分钟未完成，Dola 侧可能仍在生成）', 0, 'transient');
      err.ambiguousSubmit = true;
      throw err;
    }
  }
}

async function dolaImage(opts) {
  return dolaGenerate('image', opts);
}

async function dolaVideo(opts) {
  return dolaGenerate('video', opts);
}

// 智谱 GLM-TTS：POST /audio/speech（model=glm-tts），响应为音频二进制（wav）或 JSON{url}，两种都接
async function zhipuTts(opts) {
  const base = (opts.baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
  const fetchImpl = opts.fetchImpl || fetch;
  let res;
  try {
    res = await fetchImpl(base + '/audio/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.apiKey },
      body: JSON.stringify({
        model: opts.modelName || 'glm-tts',
        input: opts.prompt,
        voice: opts.voice || 'tongtong',
        response_format: 'wav',
      }),
    });
  } catch (e) {
    throw new ProviderError('网络请求失败：' + e.message, 0, 'transient');
  }
  const contentType = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try {
      const j = JSON.parse(await res.text());
      msg = (j.error && (j.error.message || j.error.code)) || j.message || msg;
    } catch (e) { /* 非 JSON 错误体 */ }
    throw new ProviderError('智谱语音合成失败（HTTP ' + res.status + '）：' + msg, res.status);
  }
  if (contentType.includes('application/json')) {
    const j = JSON.parse(await res.text());
    const url = j && (j.url || (j.data && j.data[0] && j.data[0].url));
    if (!url) throw new ProviderError('智谱语音合成未返回音频', 200, 'provider');
    return { remoteUrl: url };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new ProviderError('智谱语音合成返回空音频', 200, 'provider');
  const ext = contentType.includes('mpeg') || contentType.includes('mp3') ? 'mp3' : 'wav';
  return { buffer: buf, ext };
}

// 智谱 GLM-4V 看图：OpenAI 兼容多模态消息（image_url + text）
async function zhipuVisionChat(opts) {
  const base = (opts.baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
  const json = await httpJson(opts.fetchImpl || fetch, base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.apiKey },
    body: JSON.stringify({
      model: opts.modelName || 'glm-4v-flash',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: opts.imageUrl } },
          ...((opts.extraImages || []).filter(Boolean).map((u) => ({ type: 'image_url', image_url: { url: u } }))),
          { type: 'text', text: opts.prompt || '描述这张图片的内容' },
        ],
      }],
    }),
  });
  const text = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!text) throw new ProviderError('视觉模型未返回文本内容', 200, 'provider');
  return text;
}

// Edge TTS（微软 Edge 大声朗读接口，非官方）：零依赖最小 WebSocket 客户端实现。
// 仅作无智谱密钥时的兜底音频后端；接口可能随时变更/限流，失败会明确报错。
const EDGE_TTS_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_TTS_VOICES = {
  tongtong: 'zh-CN-XiaoxiaoNeural', xiaochen: 'zh-CN-YunxiNeural', chuichui: 'zh-CN-XiaoyiNeural',
  jam: 'zh-CN-YunjianNeural', kazi: 'zh-CN-YunyangNeural', douji: 'zh-CN-XiaoxiaoNeural', luodo: 'zh-CN-YunxiNeural',
};

// 代理 TTS：经本机池子代理 /tts 合成（Edge 音色，出口走香港家宽，绕开机房 IP 403）
async function proxyTts(opts) {
  const res = await opts.fetchImpl(opts.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (opts.token || '') },
    body: JSON.stringify({ text: opts.prompt, voice: EDGE_TTS_VOICES[opts.voice] || (/^zh-CN-/.test(opts.voice || '') ? opts.voice : 'zh-CN-XiaoxiaoNeural') }),
  });
  if (!res.ok) throw new ProviderError('代理 TTS 失败（HTTP ' + res.status + '）', res.status, 'transient');
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new ProviderError('代理 TTS 返回空音频', 0, 'transient');
  return { buffer: buf, ext: 'mp3' };
}

function edgeTtsGec(nowMs) {
  // Windows 纪元 100ns ticks 必须用 BigInt（float64 在 1e17 量级丢整数精度，哈希必错）
  const ms = BigInt(Math.floor(nowMs === undefined ? Date.now() : nowMs));
  let ticks = (ms + 11644473600000n) * 10000n;
  ticks -= ticks % 3000000000n; // 向下取整到 5 分钟
  return crypto.createHash('sha256').update(ticks.toString() + EDGE_TTS_TOKEN, 'ascii').digest('hex').toUpperCase();
}

function edgeTtsSsml(text, voice) {
  const esc = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const v = EDGE_TTS_VOICES[voice] || voice || 'zh-CN-XiaoxiaoNeural';
  return "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>"
    + "<voice name='" + v + "'><prosody pitch='+0Hz' rate='+0%' volume='+0%'>" + esc + '</prosody></voice></speak>';
}

function wsEncodeTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = 0x81;
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

// 解析服务端帧（未掩码）；返回 {frames:[{opcode,payload}], rest}
function wsParseFrames(buf) {
  const frames = [];
  let offset = 0;
  while (buf.length - offset >= 2) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const opcode = b0 & 0x0f;
    let len = b1 & 0x7f;
    let headerLen = 2;
    if (len === 126) {
      if (buf.length - offset < 4) break;
      len = buf.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (len === 127) {
      if (buf.length - offset < 10) break;
      len = Number(buf.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }
    if (buf.length - offset < headerLen + len) break;
    frames.push({ opcode, payload: buf.slice(offset + headerLen, offset + headerLen + len) });
    offset += headerLen + len;
  }
  return { frames, rest: buf.slice(offset) };
}

function edgeTts(opts) {
  const text = String(opts.prompt || '').trim();
  if (!text) return Promise.reject(new ProviderError('音频文本为空', 400, 'provider'));
  const connId = crypto.randomUUID().replace(/-/g, '');
  const reqId = crypto.randomUUID().replace(/-/g, '');
  const urlPath = '/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=' + EDGE_TTS_TOKEN
    + '&Sec-MS-GEC=' + edgeTtsGec(opts.nowMs) + '&Sec-MS-GEC-Version=1-143.0.3650.75&ConnectionId=' + connId;
  const timeoutMs = opts.timeoutMs || 60000;
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = https.request({
      host: 'speech.platform.bing.com', path: urlPath, method: 'GET',
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
        Pragma: 'no-cache', 'Cache-Control': 'no-cache',
        'Accept-Encoding': 'gzip, deflate, br', 'Accept-Language': 'en-US,en;q=0.9',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      },
    });
    const timer = setTimeout(() => { req.destroy(); reject(new ProviderError('Edge TTS 合成超时', 0, 'transient')); }, timeoutMs);
    req.on('upgrade', (res, socket) => {
      const chunks = [];
      let buf = Buffer.alloc(0);
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch (e) { /* 忽略 */ }
        if (err) reject(err); else resolve(val);
      };
      socket.write(wsEncodeTextFrame(
        'Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n'
        + '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}',
      ));
      socket.write(wsEncodeTextFrame(
        'X-RequestId:' + reqId + '\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n' + edgeTtsSsml(text, opts.voice),
      ));
      socket.on('data', (data) => {
        buf = Buffer.concat([buf, data]);
        const parsed = wsParseFrames(buf);
        buf = parsed.rest;
        for (const frame of parsed.frames) {
          if (frame.opcode === 2) { // 二进制：2 字节头长 + 头 + 音频
            if (frame.payload.length > 2) {
              const headerLen = frame.payload.readUInt16BE(0);
              chunks.push(frame.payload.slice(2 + headerLen));
            }
          } else if (frame.opcode === 1) {
            const msg = frame.payload.toString('utf8');
            if (msg.includes('Path:turn.end')) {
              const audio = Buffer.concat(chunks);
              if (!audio.length) return done(new ProviderError('Edge TTS 未返回音频数据', 200, 'provider'));
              return done(null, { buffer: audio, ext: 'mp3' });
            }
          } else if (frame.opcode === 8) {
            const audio = Buffer.concat(chunks);
            if (audio.length) return done(null, { buffer: audio, ext: 'mp3' });
            return done(new ProviderError('Edge TTS 连接被关闭且无音频数据', 0, 'transient'));
          }
        }
      });
      socket.on('error', (e) => done(new ProviderError('Edge TTS 连接失败：' + e.message, 0, 'transient')));
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      reject(new ProviderError('Edge TTS 握手失败（HTTP ' + res.statusCode + '，非官方接口可能已变更）', res.statusCode, 'provider'));
    });
    req.on('error', (e) => { clearTimeout(timer); reject(new ProviderError('Edge TTS 网络失败：' + e.message, 0, 'transient')); });
    req.end();
  });
}

function resolveKey(account, model, platform, provider, env) {
  const e = env || process.env;
  // Dola 无 API Key：凭据就是池网关地址，未配置时用本机默认网关
  if (platform === 'dola' || provider === 'dola') {
    return { key: e.DOLA_GATEWAY_URL || DOLA_GATEWAY_DEFAULT, ref: 'DOLA_GATEWAY_URL' };
  }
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
  if (provider === 'workbuddy') return 'workbuddy';
  if (provider === 'antling') return 'antling';
  if (provider === 'muse') return 'muse';
  if (provider === 'dreamina') return 'dreamina';
  return 'other';
}

function pickModel(models, predicate) {
  return models.find((m) => m.enabled && predicate(m)) || null;
}

// 合成段收集：segmentOrder 优先（只取已生成的上游视频/上传视频），否则按画布节点顺序取上游已生成段
function collectComposeSegments(canvas, node) {
  const content = parseContent(node);
  const ups = upstreamNodes(canvas, node.id);
  const byId = new Map(ups.map((n) => [n.id, n]));
  const isUsableSeg = (n) => n && n.result && (n.nodeType === 'video' || n.nodeType === 'compose' || (n.nodeType === 'upload' && nodeMediaType(n) === 'video'));
  let ordered = [];
  if (Array.isArray(content.segmentOrder) && content.segmentOrder.length) {
    ordered = content.segmentOrder.map((id) => byId.get(id)).filter(isUsableSeg);
  }
  if (!ordered.length) {
    const canvasOrder = new Map((canvas.nodes || []).map((n, i) => [n.id, i]));
    ordered = ups.filter(isUsableSeg).sort((a, b) => canvasOrder.get(a.id) - canvasOrder.get(b.id));
  }
  const segments = ordered.map((n) => {
    const c = parseContent(n);
    return {
      nodeId: n.id, title: n.title, source: n.result,
      durationSec: n.durationSec || c.durationSeconds || c.durationSec || null,
    };
  });
  const bgm = ups
    .filter((n) => n.result && (n.nodeType === 'audio' || (n.nodeType === 'upload' && nodeMediaType(n) === 'audio')))
    .map((n) => ({ nodeId: n.id, title: n.title, source: n.result }));
  const coverNode = ups.find((n) => n.result && (n.nodeType === 'image' || (n.nodeType === 'upload' && nodeMediaType(n) === 'image')));
  const missing = ups.filter((n) => (n.nodeType === 'video' || n.nodeType === 'compose' || (n.nodeType === 'upload' && nodeMediaType(n) === 'video')) && !n.result)
    .map((n) => n.title);
  return { segments, bgm, cover: coverNode ? coverNode.result : null, missing };
}

function upstreamVideoNode(canvas, nodeId) {
  for (const n of upstreamNodes(canvas, nodeId)) {
    if ((n.nodeType === 'video' || (n.nodeType === 'upload' && nodeMediaType(n) === 'video')) && n.result) return n;
  }
  return null;
}

// 生成计划：平台/供应商/模型/提示词/参考图/时长/地区，全部从画布与配置推导（按项目）
function planGeneration(store, node, kind, projectId) {
  const canvas = loadCanvasOf(store, projectId);
  const modelsData = store.load('models', seedModels());
  const models = modelsData.models;
  const content = parseContent(node);
  const wantedModelId = node.modelId || content.modelId || content.videoModelId || null;
  const plan = {
    kind, platform: 'zhipu', provider: 'zhipu', model: null,
    prompt: '', referenceImage: null, durationSeconds: null,
    region: content.region || null, sourceText: '',
    ratio: node.ratio || content.ratio || null,
    visionImage: null, continuationFrom: null, compose: null,
    voice: content.voice || 'tongtong',
  };
  // 提示词里明说比例（如 9:16）时以提示词为准，盖掉节点默认比例，避免 9:16 词+4:3 设置打架
  const promptRatio = String(node.prompt || '').match(/\b(16:9|9:16|1:1|4:3|3:4|21:9)\b/);
  if (promptRatio) plan.ratio = promptRatio[1];
  if (kind === 'text' || kind === 'model') {
    // 看图分支：上游有图片时走视觉模型。2026-12-05 实测排序：WorkBuddy GLM-5.3-Flash（质量最好、0.01分/次）
    // → 百灵 Ling-3.2-Flash → 智谱 GLM-4V 兜底；无视觉模型可用时 executeJob 兜底纯文本
    const img = upstreamImage(canvas, node.id);
    const isVisionModel = (m) => (m.provider === 'workbuddy' && /glm-5\.3-flash/i.test(m.modelName || ''))
      || (m.provider === 'antling' && /ling-3\.2/i.test(m.modelName || ''))
      || (m.provider === 'zhipu' && /glm-4v/i.test(m.modelName || ''));
    const visionModel = pickModel(models, (m) => m.provider === 'workbuddy' && /glm-5\.3-flash/i.test(m.modelName || ''))
      || pickModel(models, (m) => m.provider === 'antling' && /ling-3\.2/i.test(m.modelName || ''))
      || pickModel(models, (m) => m.provider === 'zhipu' && /glm-4v/i.test(m.modelName || ''));
    if (img && (visionModel || true)) {
      plan.visionImage = img;
      plan.model = (wantedModelId && models.find((m) => m.id === wantedModelId && isVisionModel(m)))
        || visionModel
        || { id: 'adhoc_glm4v', provider: 'zhipu', displayName: '智谱 GLM-4V-Flash（看图）', modelName: 'glm-4v-flash', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true };
      plan.provider = plan.model.provider;
      plan.platform = providerPlatform(plan.provider);
      plan.prompt = node.prompt || upstreamText(canvas, node.id) || '描述这张图片的内容';
    } else {
      plan.model = (wantedModelId && models.find((m) => m.id === wantedModelId))
        || pickModel(models, (m) => m.provider === 'workbuddy' && /deepseek/i.test(m.modelName || ''))
        || pickModel(models, (m) => m.provider === 'deepseek');
      plan.provider = plan.model ? plan.model.provider : 'deepseek';
      plan.platform = providerPlatform(plan.provider);
      plan.prompt = node.prompt || upstreamText(canvas, node.id);
    }
  } else if (kind === 'compress') {
    plan.model = (wantedModelId && models.find((m) => m.id === wantedModelId))
      || pickModel(models, (m) => m.provider === 'workbuddy' && /deepseek/i.test(m.modelName || ''))
      || pickModel(models, (m) => m.provider === 'deepseek');
    plan.provider = plan.model ? plan.model.provider : 'deepseek';
    plan.platform = providerPlatform(plan.provider);
    plan.sourceText = (content.sourceText && content.sourceText.trim()) ? content.sourceText : upstreamText(canvas, node.id);
    const level = COMPRESSION_LEVELS.includes(content.compressionLevel) ? content.compressionLevel : 'standard';
    plan.prompt = COMPRESSION_INSTRUCTIONS[level] + '\n只输出压缩后的文字，不要解释。\n\n' + plan.sourceText;
  } else if (kind === 'image') {
    // 生图默认 Dola Seedream（质量优先）；节点显式选智谱时走智谱；Dola 失败时 executeJob 降级智谱免费兜底；
    // 显式选 GPU/登录态平台（kaggle 等）保留原平台，由 executeJob 诚实排队（第二阶段）
    if (content.platform && (LOGIN_STUB_PLATFORMS.includes(content.platform) || GPU_PLATFORMS.includes(content.platform))) {
      plan.platform = content.platform;
      plan.model = (wantedModelId && models.find((m) => m.id === wantedModelId)) || null;
      plan.provider = plan.model ? plan.model.provider : content.platform;
      plan.prompt = node.prompt || upstreamText(canvas, node.id);
      plan.referenceImage = upstreamImage(canvas, node.id);
      return plan;
    }
    const wantZhipu = content.platform === 'zhipu' || (wantedModelId && models.some((m) => m.id === wantedModelId && m.provider === 'zhipu'));
    if (wantZhipu) {
      plan.platform = 'zhipu';
      plan.model = (wantedModelId && models.find((m) => m.id === wantedModelId))
        || pickModel(models, (m) => m.provider === 'zhipu' && /cogview/i.test(m.modelName || ''));
      plan.provider = 'zhipu';
    } else {
      plan.platform = 'dola';
      plan.model = (wantedModelId && models.find((m) => m.id === wantedModelId && m.provider === 'dola'))
        || pickModel(models, (m) => m.provider === 'dola' && /seedream-auto/i.test(m.modelName || ''))
        || pickModel(models, (m) => m.provider === 'dola' && /seedream/i.test(m.modelName || ''))
        || { id: 'adhoc_dola_image', provider: 'dola', displayName: 'Dola Seedream（跟随 Dola 当前选择，生图）', modelName: 'seedream-auto', baseUrl: '', credentialRef: 'DOLA_GATEWAY_URL', enabled: true };
      plan.provider = 'dola';
    }
    plan.prompt = node.prompt || upstreamText(canvas, node.id);
    plan.referenceImage = upstreamImage(canvas, node.id);
    // 只连了参考图、没写提示词时给默认续接指令，不再直接报"提示词为空"失败
    if (!plan.prompt && (plan.referenceImage || (Array.isArray(content.referenceImages) && content.referenceImages.length))) {
      plan.prompt = '根据参考图生成一张新图片：人物长相、服装、发型与场景与参考图保持一致，画面自然清晰';
    }
  } else if (kind === 'video') {
    // 视频只走 Dola Seedance（用户定）：不选智谱、不降级；Dola 不可用时明确报错
    plan.platform = 'dola';
    plan.model = (wantedModelId && models.find((m) => m.id === wantedModelId && m.provider === 'dola'))
      || pickModel(models, (m) => m.provider === 'dola' && /seedance/i.test(m.modelName || ''))
      || { id: 'adhoc_dola_video', provider: 'dola', displayName: 'Dola Seedance 2.0（生视频）', modelName: 'seedance-2.0-fast', baseUrl: '', credentialRef: 'DOLA_GATEWAY_URL', enabled: true };
    plan.provider = 'dola';
    plan.prompt = node.prompt || upstreamText(canvas, node.id);
    plan.referenceImage = upstreamImage(canvas, node.id);
    // 续接分支：上游有已生成视频时，取其尾帧作参考（executeJob 里抽帧）
    const cont = upstreamVideoNode(canvas, node.id);
    if (cont) plan.continuationFrom = { nodeId: cont.id, source: cont.result };
    // 只连了参考图/上一段视频、没写提示词时给默认续接指令，不再直接报"提示词为空"失败
    if (!plan.prompt && (plan.referenceImage || plan.continuationFrom || (Array.isArray(content.referenceImages) && content.referenceImages.length))) {
      plan.prompt = '根据参考图生成视频：人物长相、服装与场景与参考图保持一致，动作自然连贯，镜头平稳';
    }
    plan.durationSeconds = (node.durationSec > 0.5 ? node.durationSec : null) || upstreamStoryboardDuration(canvas, node.id) || content.durationSeconds || node.durationSec || null;
  } else if (kind === 'audio') {
    // 音频平台白名单归一化：运行时兜底平台（edge）绝不能写回后当作调度平台（曾致二次生成必失败）
    plan.platform = content.platform === 'zhipu' ? 'zhipu' : 'zhipu';
    plan.model = (wantedModelId && models.find((m) => m.id === wantedModelId))
      || pickModel(models, (m) => m.provider === 'zhipu' && /glm-tts/i.test(m.modelName || ''))
      || { id: 'adhoc_glmtts', provider: 'zhipu', displayName: '智谱 GLM-TTS（语音合成）', modelName: 'glm-tts', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', credentialRef: 'ZHIPU_API_KEY', enabled: true };
    plan.provider = 'zhipu';
    plan.prompt = node.prompt || upstreamText(canvas, node.id);
    plan.durationSeconds = node.durationSec || content.durationSeconds || null;
  } else if (kind === 'compose') {
    plan.platform = 'local';
    plan.provider = 'local';
    plan.compose = collectComposeSegments(canvas, node);
  }
  return plan;
}

function jobKindForNode(node, kindOverride) {
  if (['text', 'image', 'video', 'compress', 'audio', 'compose'].includes(kindOverride)) return kindOverride;
  if (node.nodeType === 'text') return 'text';
  if (node.nodeType === 'model') return 'model';
  if (node.nodeType === 'compress') return 'compress';
  if (node.nodeType === 'image') return 'image';
  if (node.nodeType === 'video') return 'video';
  if (node.nodeType === 'audio') return 'audio';
  if (node.nodeType === 'compose') return 'compose';
  return null;
}

function updateNode(store, nodeId, mutate, projectId) {
  const pid = resolveProjectId(store, projectId);
  const canvas = loadCanvasOf(store, pid);
  const node = findNode(canvas, nodeId);
  if (!node) return null;
  mutate(node);
  node.updatedAt = nowIso();
  saveCanvasOf(store, pid, canvas);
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

// ---------------------------------------------------------------------------
// ffmpeg 与产物（outputs）：合成拼接、尾帧抽取、音频落盘共用
// ---------------------------------------------------------------------------
let ffmpegCache = null;
function ffmpegCandidates(opts) {
  const o = opts || {};
  const list = [];
  if (o.ffmpegPath) list.push(o.ffmpegPath);
  if (process.env.FFMPEG_PATH) list.push(process.env.FFMPEG_PATH);
  try {
    const staticPath = require('ffmpeg-static');
    if (staticPath) list.push(staticPath);
  } catch (e) { /* 未安装 ffmpeg-static 时跳过 */ }
  list.push('ffmpeg');
  return list;
}

function runProcess(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs || 120000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code === undefined ? 1 : err.code) : 0,
        stdout: String(stdout || ''), stderr: String(stderr || ''),
        error: err ? err.message : '',
      });
    });
  });
}

async function resolveFfmpeg(opts) {
  if (opts && opts.ffmpegPath) return opts.ffmpegPath;
  if (ffmpegCache) return ffmpegCache;
  for (const candidate of ffmpegCandidates(opts)) {
    const r = await runProcess(candidate, ['-version'], 10000);
    if (r.ok) { ffmpegCache = candidate; return candidate; }
  }
  return null;
}

// 用 ffmpeg -i 解析媒体信息（不依赖 ffprobe）：时长/分辨率/是否有音轨
async function probeMedia(ffmpeg, file) {
  const r = await runProcess(ffmpeg, ['-hide_banner', '-i', file], 30000);
  const text = r.stderr + r.stdout;
  const durMatch = text.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  const durationSec = durMatch
    ? parseInt(durMatch[1], 10) * 3600 + parseInt(durMatch[2], 10) * 60 + parseFloat(durMatch[3])
    : null;
  const vidMatch = text.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
  return {
    durationSec,
    width: vidMatch ? parseInt(vidMatch[1], 10) : null,
    height: vidMatch ? parseInt(vidMatch[2], 10) : null,
    hasAudio: /Audio:/.test(text),
    hasVideo: /Video:/.test(text),
  };
}

function outputsDirOf(opts) {
  return (opts && opts.outputsDir) || OUTPUTS_DIR;
}

function outputUrl(filename) { return '/api/outputs/' + filename; }

// 把参考图解析成供应商能取到的形式：公网 URL 原样；本地 outputs 有 PUBLIC_BASE_URL 时拼公网地址，
// 否则读文件转 data URL（≤8MB）；尾帧等 data URL 原样
function resolveProviderImageUrl(ref, opts) {
  if (!ref) return null;
  const src = String(ref);
  if (/^https?:\/\//i.test(src) || src.startsWith('data:image')) return src;
  if (src.startsWith('/api/outputs/')) {
    const env = (opts && opts.env) || process.env;
    const base = String(env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
    if (base) return base + src;
    const file = path.join(outputsDirOf(opts), path.basename(src));
    try {
      const stat = fs.statSync(file);
      if (stat.size > ASSET_MAX_BYTES) return null;
      const ext = path.extname(file).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
      return 'data:' + mime + ';base64,' + fs.readFileSync(file).toString('base64');
    } catch (e) {
      return null;
    }
  }
  return src;
}

function saveOutputBuffer(opts, prefix, ext, buffer) {
  const dir = outputsDirOf(opts);
  fs.mkdirSync(dir, { recursive: true });
  const filename = prefix + '_' + Date.now().toString(36) + '_' + randSuffix() + '.' + ext;
  fs.writeFileSync(path.join(dir, filename), buffer);
  return filename;
}

// 把媒体来源（远程 URL / /api/outputs/x / data URL / 本地路径）落到本地文件
async function materializeMedia(source, destFile, opts) {
  const o = opts || {};
  const src = String(source || '');
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',');
    if (comma < 0) throw new ProviderError('data URL 格式无效', 0, 'provider');
    fs.writeFileSync(destFile, Buffer.from(src.slice(comma + 1), 'base64'));
    return destFile;
  }
  if (src.startsWith('/api/outputs/')) {
    const name = path.basename(src);
    const local = path.join(outputsDirOf(o), name);
    if (!fs.existsSync(local)) throw new ProviderError('本地产物文件不存在：' + name, 0, 'provider');
    fs.copyFileSync(local, destFile);
    return destFile;
  }
  if (/^https?:\/\//.test(src)) {
    const fetchImpl = o.fetchImpl || fetch;
    let res;
    try {
      res = await fetchImpl(src);
    } catch (e) {
      throw new ProviderError('下载媒体失败：' + e.message, 0, 'transient');
    }
    if (!res.ok) throw new ProviderError('下载媒体失败（HTTP ' + res.status + '）', res.status);
    fs.writeFileSync(destFile, Buffer.from(await res.arrayBuffer()));
    return destFile;
  }
  if (fs.existsSync(src)) { fs.copyFileSync(src, destFile); return destFile; }
  throw new ProviderError('无法识别的媒体来源：' + src.slice(0, 80), 0, 'provider');
}

function evenDim(n, fallback) {
  const v = Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
  return v % 2 === 0 ? v : v - 1;
}

// 合成执行：段落统一转码（分辨率/帧率/音轨对齐）-> concat -> 可选背景音混入 -> 成片落 outputs
async function executeCompose(store, job, plan, opts) {
  const o = opts || {};
  const compose = plan.compose || { segments: [], bgm: [], missing: [] };
  if (!compose.segments.length) {
    const miss = compose.missing && compose.missing.length ? '（未生成的上游段：' + compose.missing.join('、') + '）' : '';
    return failJob(store, job, '合成失败：没有已生成的上游视频段' + miss + '。请先生成上游视频再合成');
  }
  const ffmpeg = await resolveFfmpeg(o);
  if (!ffmpeg) {
    return failJob(store, job, '合成失败：ffmpeg 不可用（系统未装 ffmpeg 且 ffmpeg-static 未生效）。请在部署环境安装 ffmpeg 后重试');
  }
  const outDir = outputsDirOf(o);
  const workDir = path.join(outDir, '.work', job.id);
  fs.mkdirSync(workDir, { recursive: true });
  const cleanup = () => { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } };
  try {
    updateJob(store, job.id, { status: 'running', progress: 10, platform: 'local' });
    // 1) 落段 + 探测
    const segFiles = [];
    let targetW = 1280;
    let targetH = 720;
    for (let i = 0; i < compose.segments.length; i++) {
      const seg = compose.segments[i];
      const raw = path.join(workDir, 'seg' + i + '_raw.mp4');
      await materializeMedia(seg.source, raw, o);
      const probe = await probeMedia(ffmpeg, raw);
      if (!probe.hasVideo) throw new ProviderError('第 ' + (i + 1) + ' 段（' + seg.title + '）不是有效视频文件', 0, 'provider');
      if (i === 0 && probe.width && probe.height) {
        const scale = Math.min(1, 1920 / probe.width, 1080 / probe.height);
        targetW = evenDim(probe.width * scale, 1280);
        targetH = evenDim(probe.height * scale, 720);
      }
      segFiles.push({ raw, probe, seg });
      updateJob(store, job.id, { progress: 10 + Math.floor(((i + 1) / compose.segments.length) * 20) });
    }
    // 2) 逐段转码对齐（无音轨的段补静音轨，保证 concat 音轨一致）
    const normFiles = [];
    for (let i = 0; i < segFiles.length; i++) {
      const { raw, probe } = segFiles[i];
      const norm = path.join(workDir, 'seg' + i + '.mp4');
      const vf = 'scale=' + targetW + ':' + targetH + ':force_original_aspect_ratio=decrease,pad='
        + targetW + ':' + targetH + ':(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p';
      const args = probe.hasAudio
        ? ['-y', '-i', raw, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-ar', '48000', '-ac', '2', norm]
        : ['-y', '-i', raw, '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-vf', vf, '-map', '0:v', '-map', '1:a', '-shortest', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-ar', '48000', '-ac', '2', norm];
      const r = await runProcess(ffmpeg, args, 300000);
      if (!r.ok) {
        throw new ProviderError('第 ' + (i + 1) + ' 段转码失败：' + (r.stderr.slice(-300) || r.error), 0, 'provider');
      }
      normFiles.push(norm);
      updateJob(store, job.id, { progress: 30 + Math.floor(((i + 1) / segFiles.length) * 40) });
    }
    // 3) concat 拼接
    const listFile = path.join(workDir, 'concat.txt');
    fs.writeFileSync(listFile, normFiles.map((f) => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n'), 'utf8');
    const concatFile = path.join(workDir, 'concat.mp4');
    const rc = await runProcess(ffmpeg, ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', concatFile], 300000);
    if (!rc.ok) throw new ProviderError('拼接失败：' + (rc.stderr.slice(-300) || rc.error), 0, 'provider');
    updateJob(store, job.id, { progress: 80 });
    // 4) 背景音混入（上游音频节点作背景轨，循环铺满、音量压低；视频段自带音频保留）
    let finalFile = concatFile;
    if (compose.bgm && compose.bgm.length) {
      const bgmRaw = path.join(workDir, 'bgm_raw.mp3');
      await materializeMedia(compose.bgm[0].source, bgmRaw, o);
      const mixed = path.join(workDir, 'mixed.mp4');
      const rm = await runProcess(ffmpeg, [
        '-y', '-i', concatFile, '-stream_loop', '-1', '-i', bgmRaw,
        '-filter_complex', '[0:a]volume=1.0[main];[1:a]volume=0.35[bg];[main][bg]amix=inputs=2:duration=first:dropout_transition=0[a]',
        '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest', mixed,
      ], 300000);
      if (!rm.ok) throw new ProviderError('背景音混入失败：' + (rm.stderr.slice(-300) || rm.error), 0, 'provider');
      finalFile = mixed;
    }
    // 5) 成片落盘 + 总时长探测
    const outProbe = await probeMedia(ffmpeg, finalFile);
    const totalDuration = outProbe.durationSec
      ? Math.round(outProbe.durationSec * 10) / 10
      : Math.round(segFiles.reduce((sum, s) => sum + (s.probe.durationSec || s.seg.durationSec || 0), 0) * 10) / 10;
    const filename = 'film_' + Date.now().toString(36) + '_' + randSuffix() + '.mp4';
    fs.copyFileSync(finalFile, path.join(outDir, filename));
    cleanup();
    const donePlan = Object.assign({}, plan, {
      composeResult: {
        url: outputUrl(filename), totalDuration,
        segmentOrder: compose.segments.map((s) => s.nodeId),
        segmentCount: compose.segments.length,
        bgmCount: (compose.bgm || []).length,
      },
    });
    return succeedJob(store, job, donePlan, outputUrl(filename), null);
  } catch (e) {
    cleanup();
    return failJob(store, job, '合成失败：' + e.message);
  }
}

// 续接尾帧：抽上游视频最后一帧存 outputs，返回可喂给视频模型的参考图（PUBLIC_BASE_URL 优先，否则 data URL）
async function extractTailFrame(source, opts) {
  const o = opts || {};
  const ffmpeg = await resolveFfmpeg(o);
  if (!ffmpeg) return null;
  const outDir = outputsDirOf(o);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpVideo = path.join(outDir, '.tail_' + randSuffix() + '.mp4');
  const frameName = 'tail_' + Date.now().toString(36) + '_' + randSuffix() + '.jpg';
  const frameFile = path.join(outDir, frameName);
  try {
    await materializeMedia(source, tmpVideo, o);
    const r = await runProcess(ffmpeg, ['-y', '-sseof', '-0.5', '-i', tmpVideo, '-frames:v', '1', '-q:v', '3', frameFile], 60000);
    if (!r.ok || !fs.existsSync(frameFile)) return null;
    const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
    if (base) return base + outputUrl(frameName);
    const buf = fs.readFileSync(frameFile);
    return 'data:image/jpeg;base64,' + buf.toString('base64');
  } catch (e) {
    return null;
  } finally {
    try { fs.unlinkSync(tmpVideo); } catch (e) { /* 忽略 */ }
  }
}

// 上一段拆解包（用户给的《视频提示词逆向工程》规范）：续接时先把上一段视频按时间轴拆解，
// 拆解结果随发送包一起给模型——主体状态/动作时序终点/摄影机/场景光线/特效层/结束状态，证据分级（已观察/推测）。
async function extractFrameAt(source, atSec, opts) {
  const o = opts || {};
  const ffmpeg = await resolveFfmpeg(o);
  if (!ffmpeg) return null;
  const outDir = outputsDirOf(o);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpVideo = path.join(outDir, '.frm_' + randSuffix() + '.mp4');
  const frameName = 'frm_' + Date.now().toString(36) + '_' + randSuffix() + '.jpg';
  const frameFile = path.join(outDir, frameName);
  try {
    await materializeMedia(source, tmpVideo, o);
    const r = await runProcess(ffmpeg, ['-y', '-ss', String(Math.max(0, atSec || 0)), '-i', tmpVideo, '-frames:v', '1', '-q:v', '3', frameFile], 60000);
    if (!r.ok || !fs.existsSync(frameFile)) return null;
    const buf = fs.readFileSync(frameFile);
    return 'data:image/jpeg;base64,' + buf.toString('base64');
  } catch (e) {
    return null;
  } finally {
    try { fs.unlinkSync(tmpVideo); } catch (e) { /* 忽略 */ }
    try { fs.unlinkSync(frameFile); } catch (e) { /* 忽略 */ }
  }
}

function buildPrevBreakdownText(b) {
  if (!b) return '';
  const parts = [];
  if (b.subjectState) parts.push('主体状态：' + b.subjectState);
  if (b.actionArc) parts.push('动作时序（初始→触发→过程→终点）：' + b.actionArc);
  if (b.camera) parts.push('摄影机：' + b.camera);
  if (b.sceneLight) parts.push('场景与光线：' + b.sceneLight);
  if (b.effects) parts.push('特效层：' + b.effects);
  if (b.endState) parts.push('结束状态（本段从此继续）：' + b.endState);
  if (!parts.length) return '';
  let text = '【上一段拆解】' + parts.join('；') + '。';
  if (b.inferred) text += '（推测，未确认：' + b.inferred + '）';
  return text;
}

async function analyzePrevSegment(store, plan, opts) {
  const o = opts || {};
  const src = plan.continuationFrom && plan.continuationFrom.source;
  if (!src) return '';
  const srcHash = crypto.createHash('sha256').update(String(src).slice(0, 65536) + ':' + String(src).length).digest('hex').slice(0, 16);
  // 缓存：同一段上一段只拆解一次，拆解存上游节点 content
  try {
    const canvas = loadCanvasOf(store, resolveProjectId(store, plan.projectId));
    const prev = findNode(canvas, plan.continuationFrom.nodeId);
    const c = prev ? parseContent(prev) : null;
    if (c && c.prevBreakdown && c.prevBreakdownFor === srcHash) return buildPrevBreakdownText(c.prevBreakdown);
  } catch (e) { /* 缓存读取失败继续拆解 */ }
  const model = pickVisionModel(store);
  if (!model) return '';
  const accounts = store.load('accounts', seedAccounts()).accounts;
  const account = accounts.find((a) => a.enabled && a.platform === model.provider) || null;
  const apiKey = resolveKey(account, model, model.provider, model.provider, o.env || process.env);
  if (!apiKey) return '';
  const baseUrl = model.baseUrl || (model.provider === 'workbuddy' ? (((o.env || process.env).WORKBUDDY_GATEWAY_URL) || '') : '');
  const frames = [];
  for (const at of [0.3, 2.5, 5]) {
    const f = await extractFrameAt(src, at, o).catch(() => null);
    if (f) frames.push(f);
  }
  if (plan.tailFrame) frames.push(plan.tailFrame);
  if (!frames.length) return '';
  const prompt = '你是视频提示词逆向工程分析员。下面几张图按时间顺序取自同一段视频（最后一张是尾帧）。按规范拆解，只写能从画面确认的内容（已观察），推测单独标注，禁止把推测写成事实。\n'
    + '只输出严格 JSON：{"subjectState":"主体外貌服装道具与当前状态","actionArc":"动作时序：初始状态→触发→过程→终点","camera":"摄影机角度/景别/运动路径/焦点变化（与主体运动分开写）","sceneLight":"场景纵深层次、光源方向颜色软硬、氛围","effects":"特效层：粒子/流体/烟雾/发光等的方向范围密度持续时间，没有则写无","endState":"视频结束时主体姿态、位置、情绪与画面状态","inferred":"推测内容（无依据确认的，单独写）"}';
  try {
    const text = await zhipuVisionChat({ fetchImpl: o.fetchImpl || fetch, baseUrl, modelName: model.modelName, apiKey, imageUrl: frames[0], extraImages: frames.slice(1, 4), prompt });
    const m = String(text).match(/\{[\s\S]*\}/);
    const b = m ? JSON.parse(m[0]) : null;
    if (!b || typeof b !== 'object') return '';
    const clean = {
      subjectState: asStr(b.subjectState, 500), actionArc: asStr(b.actionArc, 800), camera: asStr(b.camera, 500),
      sceneLight: asStr(b.sceneLight, 500), effects: asStr(b.effects, 500), endState: asStr(b.endState, 500), inferred: asStr(b.inferred, 300),
    };
    try {
      const canvas = loadCanvasOf(store, resolveProjectId(store, plan.projectId));
      const prev = findNode(canvas, plan.continuationFrom.nodeId);
      if (prev) {
        updateNode(store, prev.id, (n) => {
          const c = parseContent(n) || {};
          c.prevBreakdown = clean; c.prevBreakdownFor = srcHash;
          n.content = JSON.stringify(c);
        }, plan.projectId);
      }
    } catch (e) { /* 缓存写入失败不阻断生成 */ }
    return buildPrevBreakdownText(clean);
  } catch (e) {
    return '';
  }
}

const MAX_MANUAL_RETRIES = 2; // 同一提示词失败重试上限：复用同一任务 id，超限明确报错，绝不静默多发

function jobIdempotencyKey(pid, nodeId, kind, plan) {
  const ref = plan.referenceImage ? String(plan.referenceImage) : '';
  const refHash = ref ? crypto.createHash('sha256').update(ref.slice(0, 65536) + ':' + ref.length).digest('hex').slice(0, 16) : '';
  const parts = [pid, nodeId, kind, plan.prompt || '', refHash,
    (plan.model && plan.model.modelName) || '', plan.ratio || '', plan.durationSeconds || ''].join('|');
  return crypto.createHash('sha256').update(parts).digest('hex').slice(0, 32);
}

function createJob(store, nodeId, kindOverride, projectId, chainOpts) {
  const pid = resolveProjectId(store, projectId);
  const canvas = loadCanvasOf(store, pid);
  const node = findNode(canvas, nodeId);
  if (!node) throw new ProviderError('节点不存在', 404, 'provider');
  const kind = jobKindForNode(node, kindOverride);
  if (!kind || !GENERATABLE.includes(node.nodeType)) throw new ProviderError('该节点类型不支持生成', 400, 'provider');
  const problems = validateNodeConnections(canvas, node);
  if (problems.length) {
    throw new ProviderError('连线不合法，无法生成：' + problems.join('；'), 400, 'provider');
  }
  const plan = planGeneration(store, node, kind, pid);
  const idempotencyKey = jobIdempotencyKey(pid, nodeId, kind, plan);
  const chainKey = chainKeyForNode(canvas, node);
  const manual = !!(chainOpts && chainOpts.manual);
  const data = store.load('jobs', seedJobs());
  const sameKey = data.jobs.filter((j) => j.idempotencyKey === idempotencyKey);
  // 幂等去重：同键已有在跑任务 -> 直接返回原任务，不新建（防双击/双发烧额度）
  const active = sameKey.find((j) => j.status === 'queued' || j.status === 'running');
  if (active) {
    active._deduped = true;
    return active;
  }
  if (manual) {
    // 同键 30 分钟内刚成功：直接返回原结果（一段一条，不多抽）
    const recentSuccess = sameKey.filter((j) => j.status === 'success')
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    if (recentSuccess && Date.now() - Date.parse(recentSuccess.updatedAt) < 30 * 60 * 1000) {
      recentSuccess._deduped = true;
      recentSuccess._dedupedSuccess = true;
      return recentSuccess;
    }
    // 失败重试复用同一任务 id（保留 attemptLog），上限 2 次
    const lastFailed = sameKey.filter((j) => j.status === 'failed')
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    if (lastFailed) {
      if ((lastFailed.retryCount || 0) >= MAX_MANUAL_RETRIES) {
        throw new ProviderError('同一提示词已重试 ' + MAX_MANUAL_RETRIES + ' 次仍失败，已停止自动重试防烧额度：改提示词或参考图后再生成', 429, 'quota');
      }
      lastFailed.status = 'queued';
      lastFailed.progress = 0;
      lastFailed.error = null;
      lastFailed.reason = null;
      lastFailed.attempts = 0;
      lastFailed.accountIdsTried = [];
      lastFailed.retryCount = (lastFailed.retryCount || 0) + 1;
      lastFailed.chainKey = chainKey;
      lastFailed.chainAccountId = (chainOpts && chainOpts.chainAccountId) || getChainPin(store, pid, chainKey);
      lastFailed.updatedAt = nowIso();
      store.save('jobs', data);
      updateNode(store, nodeId, (n) => { n.status = 'running'; n.error = null; }, pid);
      lastFailed._reused = true;
      return lastFailed;
    }
  }
  const job = {
    id: nextId(data, 'j'), nodeId, projectId: pid, kind, platform: plan.platform,
    status: 'queued', progress: 0, attempts: 0, accountIdsTried: [],
    accountId: null, attemptLog: [], result: null, error: null,
    reason: null, degradedFrom: null, createdAt: nowIso(), updatedAt: nowIso(),
    chainId: (chainOpts && chainOpts.chainId) || null,
    chainAccountId: (chainOpts && chainOpts.chainAccountId) || getChainPin(store, pid, chainKey),
    autoChainedFrom: (chainOpts && chainOpts.autoChainedFrom) || null,
    idempotencyKey, chainKey, retryCount: 0,
    modelUsed: null, modelLabel: null, gatewayTaskId: null, quotaUnits: 0, anchorPack: null,
  };
  data.jobs.push(job);
  store.save('jobs', data);
  updateNode(store, nodeId, (n) => { n.status = 'running'; n.error = null; }, pid);
  return job;
}

async function runAdapter(plan, apiKey, opts, onProgress) {
  const fetchImpl = opts.fetchImpl || fetch;
  const model = plan.model || {};
  if (plan.kind === 'text' || plan.kind === 'model' || plan.kind === 'compress') {
    if (plan.provider === 'muse' || plan.provider === 'dreamina') {
      throw new ProviderError('该供应商暂未接入真实生成（待 Muse 驱动）', 0, 'provider');
    }
    if (plan.visionImage) {
      const visionBase = model.baseUrl || (plan.provider === 'workbuddy' ? (((opts && opts.env) || process.env).WORKBUDDY_GATEWAY_URL || '') : '');
      return zhipuVisionChat({
        fetchImpl, baseUrl: visionBase, modelName: model.modelName,
        apiKey, prompt: plan.prompt, imageUrl: plan.visionImage,
      });
    }
    return chatCompletion({
      fetchImpl, provider: plan.provider, baseUrl: model.baseUrl, env: opts.env,
      modelName: model.modelName, apiKey, prompt: plan.prompt,
    });
  }
  if (plan.kind === 'image') {
    if (plan.platform === 'dola') {
      const refined = await refineDolaPrompt('image', plan, opts);
      const prompt = [plan.refNote, plan.restriction, plan.relayPackage, plan.anchorPrefix, refined].filter(Boolean).join('\n');
      plan.sentPrompt = prompt;
      return dolaImage({
        fetchImpl, gatewayUrl: apiKey, prompt, ratio: plan.ratio, sessionKey: plan.sessionKey, accountId: plan.accountId, modelName: model.modelName,
        idempotencyKey: plan.idempotencyKey, onMeta: (m) => { plan.gatewayMeta = m; },
        referenceImage: plan.referenceImage, referenceImages: plan.referenceImages || null, outputsDir: opts.outputsDir,
        pollMs: opts.pollMs, deadlineMs: opts.deadlineMs, sleep: opts.sleep, onProgress,
      });
    }
    if (plan.platform !== 'zhipu') throw new ProviderError('该平台生图暂未接入真实生成', 0, 'provider');
    // 智谱 CogView 是纯文生图、不吃参考图：带参考图时绝不静默忽略参考图出无关图，
    // 直接报错停下（不烧额度），让用户换 Dola 账号或去掉参考图。
    if ((plan.referenceImages && plan.referenceImages.length) || plan.referenceImage) {
      throw new ProviderError('该节点带参考图，智谱 CogView 不支持参考图生图，已停止生成避免出无关图。请把账号节点换成 Dola，或去掉参考图后再生成。', 400, 'provider');
    }
    return zhipuImage({ fetchImpl, baseUrl: model.baseUrl, modelName: model.modelName, apiKey, prompt: plan.prompt, outputsDir: opts.outputsDir });
  }
  if (plan.kind === 'video') {
    if (plan.platform === 'dola') {
      const refined = await refineDolaPrompt('video', plan, opts);
      const prompt = [plan.refNote, plan.restriction, plan.relayPackage, plan.prevBreakdown, plan.anchorPrefix, refined].filter(Boolean).join('\n');
      plan.sentPrompt = prompt;
      const result = await dolaVideo({
        fetchImpl, gatewayUrl: apiKey, prompt, sessionKey: plan.sessionKey, accountId: plan.accountId, modelName: model.modelName,
        idempotencyKey: plan.idempotencyKey, onMeta: (m) => { plan.gatewayMeta = m; },
        referenceImage: plan.referenceImage, referenceImages: plan.referenceImages || null, referenceVideo: plan.referenceVideo || null, durationSeconds: plan.durationSeconds, ratio: plan.ratio,
        outputsDir: opts.outputsDir,
        pollMs: opts.pollMs, deadlineMs: opts.deadlineMs, sleep: opts.sleep, onProgress,
      });
      // 实际时长以产物探针为准（请求时长只是请求，Dola 可能不完全照办）
      try {
        const fname = String(result).split('/').pop();
        plan.actualDurationSec = await probeAudioDuration(fname, opts, null);
      } catch (e) { plan.actualDurationSec = null; }
      return result;
    }
    throw new ProviderError('视频只走 Dola Seedance，该平台不生成视频', 0, 'provider');
  }
  if (plan.kind === 'audio') {
    // 智谱 GLM-TTS 优先；无密钥时 executeJob 已切到 edge 平台，这里按平台分发
    let audio;
    if (plan.platform === 'edge') {
      const env = opts.env || process.env;
      if (env.PROXY_TTS_URL) {
        try {
          audio = await proxyTts({ fetchImpl, url: env.PROXY_TTS_URL, token: env.PROXY_TTS_TOKEN || env.ZHIPU_API_KEY || '', prompt: plan.prompt, voice: plan.voice });
        } catch (e) {
          try {
            audio = await edgeTts({ prompt: plan.prompt, voice: plan.voice, nowMs: opts.nowMs, timeoutMs: opts.timeoutMs });
          } catch (e2) {
            throw new ProviderError('代理 TTS 失败：' + e.message + '；直连 Edge 也失败：' + e2.message, 0, 'transient');
          }
        }
      } else {
        audio = await edgeTts({ prompt: plan.prompt, voice: plan.voice, nowMs: opts.nowMs, timeoutMs: opts.timeoutMs });
      }
    } else {
      audio = await zhipuTts({ fetchImpl, baseUrl: model.baseUrl, modelName: model.modelName, apiKey, prompt: plan.prompt, voice: plan.voice });
    }
    if (audio.remoteUrl) {
      plan.audioDurationSec = plan.durationSeconds || null;
      return audio.remoteUrl;
    }
    const filename = saveOutputBuffer(opts, 'audio', audio.ext || 'wav', audio.buffer);
    plan.audioDurationSec = await probeAudioDuration(filename, opts, audio.buffer);
    return outputUrl(filename);
  }
  throw new ProviderError('未知生成类型', 0, 'provider');
}

async function probeAudioDuration(filename, opts, buffer) {
  const ffmpeg = await resolveFfmpeg(opts);
  if (ffmpeg) {
    const probe = await probeMedia(ffmpeg, path.join(outputsDirOf(opts), filename));
    if (probe.durationSec) return Math.round(probe.durationSec * 10) / 10;
  }
  // 兜底估算：mp3 48kbps / wav 24kHz 16bit 单声道
  if (buffer && buffer.length) {
    if (filename.endsWith('.mp3')) return Math.round((buffer.length * 8 / 48000) * 10) / 10;
    if (filename.endsWith('.wav')) return Math.round(((buffer.length - 44) / 48000) * 10) / 10;
  }
  return null;
}

// Dola 生成前预检：全池账本到顶（含在跑任务预留）时拦截并给出明确警告，不提交、不烧额度。
// 预留口径：图片在跑任务按 4 张预留（Dola 一次会话实际出 3-4 张，用户 2026-12-07 实测口径），视频按 1。
function dolaPrecheck(store, plan, opts) {
  const o = opts || {};
  const nowMs = o.nowMs === undefined ? Date.now() : o.nowMs;
  const limits = dolaLimits(o.env);
  const limit = plan.kind === 'image' ? limits.image : limits.video;
  const accountsData = store.load('accounts', seedAccounts());
  const jobsData = store.load('jobs', seedJobs());
  const usable = accountsData.accounts.filter((a) => a.platform === 'dola' && a.enabled);
  if (!usable.length) return { ok: true }; // 无账号时交给调度给出原有明确报错
  const reservedFor = (accountId) => jobsData.jobs
    .filter((j) => j.platform === 'dola' && j.kind === plan.kind && j.accountId === accountId && (j.status === 'running' || j.status === 'queued'))
    .reduce((sum) => sum + (plan.kind === 'image' ? 4 : 1), 0);
  const anyRoom = usable.some((a) => {
    const led = dolaLedgerOf(a, nowMs);
    const used = plan.kind === 'image' ? led.imageUsed : led.videoUsed;
    return used + reservedFor(a.id) < limit;
  });
  if (anyRoom) return { ok: true };
  const unit = plan.kind === 'image' ? '张' : '条';
  return {
    ok: false,
    reason: 'Dola 今日' + (plan.kind === 'image' ? '图片' : '视频') + '额度已达上限（每账号 ' + limit + ' ' + unit + '/日，用户口径待核实），已拦截未提交生成；明日重置，或等其他账号额度恢复后再生成',
  };
}

function failJob(store, job, reason) {
  updateJob(store, job.id, { status: 'failed', progress: 100, error: reason });
  updateNode(store, job.nodeId, (n) => { n.status = 'failed'; n.error = reason; }, job.projectId);
  return store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
}

function succeedJob(store, job, plan, result, accountId, opts) {
  const o = opts || {};
  const nowMs = o.nowMs === undefined ? Date.now() : o.nowMs;
  const meta = plan.gatewayMeta || {};
  const modelLabel = meta.modelLabel || (plan.model ? (plan.model.displayName || plan.model.modelName || plan.provider) : plan.provider);
  const quotaUnits = plan.platform === 'dola' && (plan.kind === 'image' || plan.kind === 'video')
    ? Math.max(1, Math.min(8, meta.mediaCount || 1)) : 0;
  updateJob(store, job.id, {
    status: 'success', progress: 100, result, accountId, error: null,
    modelUsed: plan.model ? (plan.model.modelName || null) : null,
    modelLabel, gatewayTaskId: meta.gatewayTaskId || null, quotaUnits, modelSwitchMs: meta.modelSwitchMs ?? null,
    sessionKey: plan.sessionKey || null,
    refinedPrompt: plan.refinedPrompt || null,
    sentPrompt: plan.platform === 'dola' ? ([plan.refNote, plan.restriction, plan.anchorPrefix, plan.refinedPrompt || plan.prompt || ''].filter(Boolean).join('\n')).slice(0, 4000) : null,
  });
  // Dola 账本按实际消耗记 + 链钉住实际成功账号（后续段沿用，保上下文）
  if (plan.platform === 'dola' && accountId && quotaUnits > 0) {
    recordDolaQuota(store, accountId, plan.kind, quotaUnits, nowMs);
    if (plan.chainKey) setChainPin(store, resolveProjectId(store, job.projectId), plan.chainKey, accountId);
    // auto 模型：把账号页面实际用的模型钉成链的具体模型，后续段强制同模型（页面状态漂移不带偏整条链）
    if (plan.chainKey && plan.kind === 'image' && plan.model && plan.model.modelName === 'seedream-auto') {
      const label = String(meta.modelLabel || '');
      if (/5\.0\s*pro/i.test(label)) setChainModel(store, resolveProjectId(store, job.projectId), plan.chainKey, 'm_seed_dola_image');
      else if (/4\.5/.test(label)) setChainModel(store, resolveProjectId(store, job.projectId), plan.chainKey, 'm_seed_dola_image_45');
    }
  }
  clearHistoryDeleted(store, job.projectId, job.nodeId);
  const updatedNode = updateNode(store, job.nodeId, (n) => {
    n.status = 'success';
    n.error = null;
    n.result = result;
    n.generatedAt = nowIso();
    const genContent = parseContent(n);
    genContent.genAt = Date.now();
    n.content = serializeContent(genContent);
    if (plan.kind === 'compress') {
      const c = parseContent(n);
      c.compressedText = result;
      c.originalLength = (plan.sourceText || '').length;
      c.resultLength = result.length;
      n.content = serializeContent(c);
    }
    if (plan.kind === 'image') {
      const c = parseContent(n);
      c.modelUsed = modelLabel;
      c.modelRequested = plan.model ? (plan.model.modelName || '') : '';
      c.sentPrompt = String(plan.sentPrompt || plan.prompt || '').slice(0, 2000);
      const freshJob = store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
      if (freshJob && freshJob.degradedFrom === 'dola') c.accountNotice = 'Dola 不可用，已降级到智谱免费生图';
      else delete c.accountNotice;
      n.content = serializeContent(c);
    }
    if (plan.kind === 'video') {
      const c = parseContent(n);
      c.modelUsed = modelLabel;
      c.modelRequested = plan.model ? (plan.model.modelName || '') : '';
      c.sentPrompt = String(plan.sentPrompt || plan.prompt || '').slice(0, 2000);
      const freshJob = store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
      if (freshJob && freshJob.attempts > 1) c.accountNotice = '已自动切换账号重试成功';
      else delete c.accountNotice;
      if (plan.continuationFrom) c.continuedFrom = plan.continuationFrom.nodeId;
      if (plan.actualDurationSec) c.actualDurationSec = plan.actualDurationSec;
      n.content = serializeContent(c);
      if (plan.actualDurationSec) n.durationSec = plan.actualDurationSec;
      else if (plan.durationSeconds) n.durationSec = plan.durationSeconds;
    }
    if (plan.kind === 'audio') {
      const c = parseContent(n);
      c.voice = plan.voice || c.voice || 'tongtong';
      c.platform = 'zhipu'; // 运行时兜底平台（edge）不写回，避免下次生成被当成调度平台中毒
      c.lastPlatform = plan.platform;
      if (plan.audioDurationSec) c.durationSec = plan.audioDurationSec;
      n.content = serializeContent(c);
      if (plan.audioDurationSec) n.durationSec = plan.audioDurationSec;
    }
    if (plan.kind === 'compose' && plan.composeResult) {
      const c = parseContent(n);
      c.segmentOrder = plan.composeResult.segmentOrder;
      c.totalDuration = plan.composeResult.totalDuration;
      c.segmentCount = plan.composeResult.segmentCount;
      c.bgmCount = plan.composeResult.bgmCount;
      n.content = serializeContent(c);
      n.durationSec = plan.composeResult.totalDuration;
    }
  }, job.projectId);
  if (!updatedNode) {
    // 孤儿结果：生成成功但节点已被删除，结果落盘在 outputs 且 jobs 有记录，写日志不静默丢
    const d = store.load('jobs', seedJobs());
    const j = d.jobs.find((x) => x.id === job.id);
    if (j) {
      j.orphanResult = result;
      j.attemptLog.push({ accountId: accountId || null, accountName: '结果回传', outcome: 'orphan-result', reason: '生成成功但节点已被删除，结果保留在任务记录与 outputs 文件中' });
      store.save('jobs', d);
    }
    console.error('[orphan-result] job=' + job.id + ' node=' + job.nodeId + ' result=' + String(result).slice(0, 120));
  }
  // 统一调度：成功后下游自动接力（同一条链、账号亲和延续）
  try { chainDownstream(store, job, accountId, opts || {}); } catch (e) { /* 接力失败不影响本任务成功 */ }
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
    // 链式账号亲和：同一条生成链优先沿用链上已成功的账号（保一致性），不可用才按规则换号
    const effRules = (freshJob && freshJob.chainAccountId)
      ? Object.assign({}, rules, { preferredAccountId: freshJob.chainAccountId })
      : rules;
    candidates = selectCandidates(accounts, {
      platform: plan.platform, region: plan.region, rules: effRules,
      tried: freshJob ? freshJob.accountIdsTried : [], nowMs, rrCursor: accountsData.rrCursor, kind: plan.kind,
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
      if (!j) continue;
      j.attemptLog.push({ accountId: account.id, accountName: account.name, outcome: 'no-key', reason: '未配置密钥：环境变量 ' + (keyInfo.ref || '（无）') + ' 为空' });
      j.updatedAt = nowIso();
      store.save('jobs', data);
      continue;
    }
    const data = store.load('jobs', seedJobs());
    const j = data.jobs.find((x) => x.id === job.id);
    if (!j) continue;
    j.attempts += 1;
    j.accountIdsTried.push(account.id);
    j.accountId = account.id;
    j.status = 'running';
    j.progress = Math.max(j.progress, 10);
    j.updatedAt = nowIso();
    store.save('jobs', data);
    try {
      plan.accountId = account.id; // 会话按账号隔离：每个账号各自的单一视频/图片会话，互不串话
      // 项目接力：该账号第一次接这个项目（或换号接力）时，把整个项目前面全部素材压成接力包带上
      if (plan.platform === 'dola' && (plan.kind === 'image' || plan.kind === 'video') && !isRelayPrimed(store, plan.projectId, account.id, plan.chainKey)) {
        const relay = buildRelayPackage(store, loadCanvasOf(store, plan.projectId), plan.projectId, findNode(loadCanvasOf(store, plan.projectId), plan.nodeId));
        plan.relayPackage = relay.text;
        plan.relayPending = true;
        const dlog = store.load('jobs', seedJobs());
        const jl = dlog.jobs.find((x) => x.id === job.id);
        if (jl) {
          jl.attemptLog.push({ accountId: account.id, accountName: account.name, outcome: 'skipped', reason: '项目接力：该账号首次接本项目，已带全项目接力包（关键帧 ' + relay.imageCount + ' 张、已完成段落 ' + relay.videoCount + ' 段、角色/风格/剧情状态）' });
          store.save('jobs', dlog);
        }
      }
      // 统一调度：同一账号串行 + 任务间隔，账号之间并行
      const result = await withAccountLock(account.id, opts, () => runAdapter(plan, keyInfo.key, opts, (p) => {
        updateJob(store, job.id, { progress: Math.max(10, p) });
      }));
      recordAttempt(store, account.id, true, opts.nowMs === undefined ? Date.now() : opts.nowMs, null);
      if (plan.relayPending) { markRelayPrimed(store, plan.projectId, account.id, plan.chainKey); plan.relayPending = false; }
      const d2 = store.load('jobs', seedJobs());
      const j2 = d2.jobs.find((x) => x.id === job.id);
      if (j2) j2.attemptLog.push({ accountId: account.id, accountName: account.name, outcome: 'success', reason: '' });
      store.save('jobs', d2);
      return { ok: true, result, accountId: account.id };
    } catch (err) {
      const kind = classifyError(err);
      recordAttempt(store, account.id, false, opts.nowMs === undefined ? Date.now() : opts.nowMs, kind, !!err.noCooldown);
      if (plan.platform === 'dola' && kind === 'quota') {
        markDolaQuotaExhausted(store, account.id, plan.kind, opts.nowMs === undefined ? Date.now() : opts.nowMs, opts.env);
      }
      const d2 = store.load('jobs', seedJobs());
      const j2 = d2.jobs.find((x) => x.id === job.id);
      if (j2) j2.attemptLog.push({ accountId: account.id, accountName: account.name, outcome: kind, reason: err.message });
      store.save('jobs', d2);
      lastError = err;
      // 提交结果未知（网关可能已收到并开始生成）：停手不换号重提，防同一提示词重复烧额度
      if (err.ambiguousSubmit) {
        return { ok: false, ambiguous: true, reason: '生成提交结果未知（网关连接中断，Dola 可能已开始生成），已停止重试防重复烧额度：稍后看 Dola 会话或改提示词再生成。详情：' + err.message };
      }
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

const executingJobs = new Set(); // 同一任务并发 executeJob 防重入（许愿/自动接力/手动三路并发时只跑一份）

async function waitForJobTerminal(store, jobId, opts) {
  const sleep = (opts && opts.sleep) || defaultSleep;
  const deadline = Date.now() + ((opts && opts.waitDeadlineMs) || 15 * 60 * 1000);
  for (;;) {
    const job = store.load('jobs', seedJobs()).jobs.find((j) => j.id === jobId);
    if (!job) return null;
    if (['success', 'failed'].includes(job.status) || !executingJobs.has(jobId)) return job;
    if (Date.now() > deadline) return job;
    await sleep(200);
  }
}

async function executeJob(store, jobId, opts) {
  const o = opts || {};
  if (executingJobs.has(jobId)) return waitForJobTerminal(store, jobId, o);
  executingJobs.add(jobId);
  try {
    return await executeJobInner(store, jobId, o);
  } finally {
    executingJobs.delete(jobId);
  }
}

async function executeJobInner(store, jobId, opts) {
  const o = opts || {};
  const data = store.load('jobs', seedJobs());
  const job = data.jobs.find((j) => j.id === jobId);
  if (!job) return null;
  if (['success', 'failed'].includes(job.status)) return job;
  const pid = resolveProjectId(store, job.projectId);
  const canvas = loadCanvasOf(store, pid);
  const node = findNode(canvas, job.nodeId);
  if (!node) return failJob(store, job, '节点已被删除');
  const problems = validateNodeConnections(canvas, node);
  if (problems.length) return failJob(store, job, '连线不合法，无法生成：' + problems.join('；'));
  const plan = planGeneration(store, node, job.kind, pid);
  // 会话连续性：一条连续链一个 Dola 对话（项目+链），链内串行续聊保上下文；不同链不同会话可并行
  plan.chainKey = job.chainKey || chainKeyForNode(canvas, node);
  plan.sessionKey = pid + ':' + plan.chainKey;
  plan.idempotencyKey = job.idempotencyKey || null;

  // Dola kill-switch：关闭时直接拒绝提交，不烧额度（guava 上 .env 加 DOLA_DISABLED=1 后重启）
  if (plan.platform === 'dola' && dolaDisabled(o.env)) {
    return failJob(store, job, 'Dola 通道已手动关闭（kill-switch DOLA_DISABLED），未提交生成；恢复请去掉该开关后重启画布');
  }

  // Dola 额度预检：按账号账本（图片/视频分别记），全池到顶先警告拦截不硬生
  if (plan.platform === 'dola' && (plan.kind === 'image' || plan.kind === 'video')) {
    const pre = dolaPrecheck(store, plan, o);
    if (!pre.ok) return failJob(store, job, pre.reason);
  }

  // 锚点包注入：同一套角色参考/风格锁定/剧本摘要注入每个账号的开工提示词；
  // 无自带参考图时用锚点角色图兜底（续接尾帧优先，尾帧逻辑在下方覆盖）
  if (plan.platform === 'dola' && (plan.kind === 'image' || plan.kind === 'video')) {
    const pack = buildAnchorPack(store, canvas, pid);
    plan.anchorPack = pack;
    plan.anchorPrefix = anchorPrefixOf(pack);
    plan.upstreamImage = plan.referenceImage || null; // 上游关键帧/参考图（锚点兜底前先记下，附件排序要用）
    const upNode = upstreamImageNode(canvas, node.id);
    plan.upstreamRole = !upNode ? null
      : upNode.nodeType === 'upload' ? 'userRef'
      : upNode.nodeType === 'storyboard' ? 'keyframe'
      : plan.kind === 'video' ? 'keyframe' : 'compRef';
    plan.userWritten = parseContent(node).promptOrigin !== 'wish'; // 用户自写提示词逐字不动；大脑写的才许润色（且不许新增主体）
    if (!plan.referenceImage && pack.refUrls.length) plan.referenceImage = pack.refUrls[0];
    // 链模型钉住：同链不换模型；节点明确选了模型则以明确选择为准并更新钉住
    const explicitModelId = node.modelId || parseContent(node).modelId || parseContent(node).videoModelId || null;
    if (explicitModelId && plan.model) {
      setChainModel(store, pid, plan.chainKey, plan.model.id);
    } else {
      const pinnedModelId = getChainModel(store, pid, plan.chainKey);
      if (pinnedModelId) {
        const modelsData = store.load('models', seedModels());
        const pinned = modelsData.models.find((m) => m.id === pinnedModelId && m.enabled && m.provider === 'dola');
        if (pinned) plan.model = pinned;
      } else if (plan.model) {
        setChainModel(store, pid, plan.chainKey, plan.model.id);
      }
    }
    updateJob(store, job.id, { anchorPack: { refNodeIds: pack.refNodeIds, style: !!pack.style, summaryChars: pack.summary.length }, chainKey: plan.chainKey });
  }

  // 合成：本地 ffmpeg 拼接，不走账号调度
  if (plan.kind === 'compose') {
    return executeCompose(store, job, plan, o);
  }

  // GPU / 登录态平台：诚实排队，等 Muse 驱动（第二阶段）
  if (GPU_PLATFORMS.includes(plan.platform)) {
    updateJob(store, job.id, { status: 'queued', reason: 'GPU 后端待接入（Muse 驱动）' });
    updateNode(store, job.nodeId, (n) => { n.status = 'running'; n.error = 'GPU 后端待接入（Muse 驱动），任务已排队'; }, pid);
    return store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
  }
  // 视频只走 Dola（planGeneration 已强制），不排队登录态平台、不降级智谱
  const videoDegradable = plan.kind === 'video' && !!VIDEO_FALLBACK[plan.platform];
  if (!videoDegradable && (LOGIN_STUB_PLATFORMS.includes(plan.platform) || plan.provider === 'muse' || plan.provider === 'dreamina')) {
    updateJob(store, job.id, { status: 'queued', reason: '平台登录态后端待接入（Muse 驱动）' });
    updateNode(store, job.nodeId, (n) => { n.status = 'running'; n.error = '平台登录态后端待接入（Muse 驱动），任务已排队'; }, pid);
    return store.load('jobs', seedJobs()).jobs.find((j) => j.id === job.id);
  }
  if (plan.kind === 'compress' && !plan.sourceText.trim()) {
    return failJob(store, job, '没有可压缩的文本：请填写原文或连接上游节点');
  }
  if (plan.kind !== 'compress' && !plan.prompt.trim()) {
    return failJob(store, job, '提示词为空：请填写节点提示词或连接上游节点');
  }

  // 看图兜底：视觉模型无可用密钥时，降级为纯文本生成并在提示词里注明图片引用
  if (plan.visionImage) {
    const accountsData = store.load('accounts', seedAccounts());
    const nowMs = o.nowMs === undefined ? Date.now() : o.nowMs;
    const candidates = selectCandidates(accountsData.accounts, {
      platform: plan.platform, region: plan.region, rules: accountsData.schedulerRules, tried: [], nowMs, rrCursor: accountsData.rrCursor,
    });
    const anyKey = !!resolveKey(null, plan.model, plan.platform, plan.provider, o.env).key
      || candidates.some((a) => resolveKey(a, plan.model, plan.platform, plan.provider, o.env).key);
    if (!anyKey) {
      const modelsData = store.load('models', seedModels());
      plan.model = pickModel(modelsData.models, (m) => m.provider === 'deepseek');
      plan.provider = plan.model ? plan.model.provider : 'deepseek';
      plan.platform = providerPlatform(plan.provider);
      plan.prompt = '（上游参考图片：' + plan.visionImage + '，视觉模型不可用，以下按文本理解）\n' + plan.prompt;
      plan.visionImage = null;
      plan.visionFallback = true;
    }
  }

  // 续接分支（用户配方）：上一段视频文件作第一参考附件 + 尾帧图作姿态锚点 + 锚点角色图随后；
  // 视频文件取不到/超上限时降级尾帧+锚点并记日志，尾帧抽不到也记日志（都不静默）
  if (plan.kind === 'video' && plan.continuationFrom) {
    const logSkip = (name, reason) => {
      const d = store.load('jobs', seedJobs());
      const j = d.jobs.find((x) => x.id === job.id);
      if (j) {
        j.attemptLog.push({ accountId: null, accountName: name, outcome: 'skipped', reason });
        d.jobs[d.jobs.findIndex((x) => x.id === job.id)] = j;
        store.save('jobs', d);
      }
    };
    plan.referenceVideo = await referenceVideoDataUrl(plan.continuationFrom.source, o);
    if (!plan.referenceVideo) logSkip('续接参考视频', '上一段视频文件读取失败或超过 25MB，已降级为尾帧+锚点续接');
    plan.tailFrame = await extractTailFrame(plan.continuationFrom.source, o);
    if (!plan.tailFrame) logSkip('续接尾帧', '未能抽取上游视频尾帧（ffmpeg 不可用或下载失败），续接姿态锚点缺失');
    // 上一段拆解包：按逆向工程规范拆解上一段（主体/动作时序/摄影机/场景光线/特效/结束状态），随包给模型
    plan.prevBreakdown = await analyzePrevSegment(store, plan, o).catch(() => '');
    if (!plan.prevBreakdown) logSkip('上一段拆解', '上一段拆解未生成（无看图模型或抽帧失败），续接仍按视频+尾帧+锚点进行');
  }

  // 参考图解析：本地 outputs 转公网地址或 data URL，供应商才取得到。
  // 参考图存在但解析失败（文件不存在/超过 8MB）时明确失败，绝不静默变文生图烧额度产错图。
  if (plan.referenceImage) {
    const resolved = resolveProviderImageUrl(plan.referenceImage, o);
    if (!resolved) return failJob(store, job, '参考图读取失败（文件不存在或超过 8MB），已中止生成未消耗额度：请重新上传参考图后再生成');
    plan.referenceImage = resolved;
  }
  if (plan.visionImage) plan.visionImage = resolveProviderImageUrl(plan.visionImage, o);

  // 音频兜底：智谱无密钥时切 Edge TTS（非官方接口），不走账号调度
  if (plan.kind === 'audio' && plan.platform === 'zhipu') {
    const env = o.env || process.env;
    const keyInfo = resolveKey(null, plan.model, 'zhipu', 'zhipu', env);
    const accountsData = store.load('accounts', seedAccounts());
    const hasZhipuAccount = accountsData.accounts.some((a) => a.platform === 'zhipu' && a.enabled);
    if (!keyInfo.key || !hasZhipuAccount) {
      plan.platform = 'edge';
      plan.provider = 'edge';
      updateJob(store, job.id, { status: 'running', progress: 20, platform: 'edge' });
      try {
        const result = await runAdapter(plan, '', o, null);
        return succeedJob(store, job, plan, result, null, o);
      } catch (e) {
        return failJob(store, job, '音频生成失败（智谱未配置密钥，已尝试 Edge TTS 兜底）：' + e.message);
      }
    }
  }  // 附件组装（顺序即参考说明编号）：续接=上一段视频→尾帧→定妆图；首段视频=定妆图→本镜关键帧；生图=定妆图→参考图。总附件（含视频）最多 4 个
  if (plan.platform === 'dola' && (plan.kind === 'image' || plan.kind === 'video')) {
    const anchorPairs = (((plan.anchorPack && plan.anchorPack.refUrls) || []).map((u, i) => ({
      image: resolveProviderImageUrl(u, o),
      role: ((plan.anchorPack.refRoles || [])[i]) || 'anchor',
    }))).filter((p) => p.image);
    const upstream = plan.upstreamImage ? resolveProviderImageUrl(plan.upstreamImage, o) : null;
    // 节点上直接挂的参考图（上传/拖拽挂载，不走连线）：按挂载顺序带上
    const ownRefs = (Array.isArray(parseContent(node).referenceImages) ? parseContent(node).referenceImages : [])
      .map((u) => resolveProviderImageUrl(u, o)).filter(Boolean);
    // 接力关键帧层：项目已完成的关键帧图（换号接力时新账号靠这层对齐画面；同号时与上游去重）
    const relayPkg = buildRelayPackage(store, canvas, pid, node);
    plan.relayKeyframes = relayPkg.keyframeUrls
      .map((u) => resolveProviderImageUrl(u, o)).filter(Boolean);
    // 接力视频层：非直接续接时也把最近一段已完成视频接过去（附件1），尾帧随之
    if (plan.kind === 'video' && !plan.continuationFrom && relayPkg.latestVideo && !plan.referenceVideo) {
      plan.referenceVideo = await referenceVideoDataUrl(relayPkg.latestVideo, o);
      if (plan.referenceVideo) {
        plan.relayVideoAttached = true;
        if (!plan.tailFrame) plan.tailFrame = await extractTailFrame(relayPkg.latestVideo, o).catch(() => null);
      }
    }
    const attachments = []; // {role, image?}，顺序即参考说明编号
    const droppedAtts = []; // 超 Dola 附件上限按优先序截断时丢弃的角色（日志注明丢了哪张）
    const pushAtt = (role, image) => {
      if (!image || attachments.some((a) => a.image === image)) return;
      if (attachments.length >= 4) { droppedAtts.push(role); return; }
      attachments.push({ role, image });
    };
    if (plan.kind === 'video' && plan.continuationFrom) {
      if (plan.referenceVideo) attachments.push({ role: 'prevVideo', video: true });
      pushAtt('tail', plan.tailFrame ? resolveProviderImageUrl(plan.tailFrame, o) : null);
      // 节点自己的关键帧图也带上（与尾帧并存，不再二选一）：本镜画面与构图以它为准
      pushAtt(plan.upstreamRole || 'keyframe', upstream);
      for (const r of ownRefs) pushAtt('userRef', r);
      for (const r of (plan.relayKeyframes || [])) pushAtt('keyframe', r);
      for (const a of anchorPairs) pushAtt(a.role, a.image);
      plan.restriction = CONTINUATION_RESTRICTION;
    } else if (plan.kind === 'video') {
      if (plan.relayVideoAttached) {
        attachments.push({ role: 'prevVideo', video: true });
        pushAtt('tail', plan.tailFrame ? resolveProviderImageUrl(plan.tailFrame, o) : null);
        if (!plan.restriction) plan.restriction = CONTINUATION_RESTRICTION;
      }
      if (anchorPairs.length) pushAtt(anchorPairs[0].role, anchorPairs[0].image);
      pushAtt(plan.upstreamRole || 'keyframe', upstream);
      for (const r of ownRefs) pushAtt('userRef', r);
      for (const r of (plan.relayKeyframes || [])) pushAtt('keyframe', r);
      for (const a of anchorPairs.slice(1)) pushAtt(a.role, a.image);
      if (anchorPairs.length) plan.restriction = ANCHOR_RESTRICTION;
    } else {
      for (const a of anchorPairs) pushAtt(a.role, a.image);
      pushAtt(plan.upstreamRole || 'refImage', upstream);
      for (const r of ownRefs) pushAtt('userRef', r);
      for (const r of (plan.relayKeyframes || [])) pushAtt('keyframe', r);
      if (anchorPairs.length) plan.restriction = ANCHOR_RESTRICTION;
    }
    if (droppedAtts.length) {
      const d = store.load('jobs', seedJobs());
      const j = d.jobs.find((x) => x.id === job.id);
      if (j) {
        j.attemptLog.push({ accountId: null, accountName: '附件截断', outcome: 'skipped', reason: '附件超过上限 4 个，已按优先序（上一段视频>尾帧>本节点关键帧>定妆图）截断，丢弃：' + droppedAtts.map((r) => REF_ROLE_TEXT[r] ? r : r).join('、') });
        d.jobs[d.jobs.findIndex((x) => x.id === job.id)] = j;
        store.save('jobs', d);
      }
    }
    plan.referenceRoles = attachments.map((a) => a.role);
    plan.referenceImages = attachments.filter((a) => a.image).map((a) => a.image);
    if (!plan.referenceVideo) plan.referenceVideo = null;
    plan.refNote = buildReferenceNote(plan.referenceRoles);
    if (plan.referenceImages.length) plan.referenceImage = plan.referenceImages[0];
  }


  updateJob(store, job.id, { status: 'running', progress: 5, platform: plan.platform });
  const pinnedId = findPinnedAccountId(canvas, job.nodeId);
  let res = await attemptSequence(store, job, plan, pinnedId, o, false);
  if (res.ok) return succeedJob(store, job, plan, res.result, res.accountId, o);
  // 提交结果未知时不降级、不换平台重生（Dola 可能已生成，一段一条）
  if (res.ambiguous) return failJob(store, job, res.reason);

  // 统一调度路由链：主平台全灭后按链逐平台降级（固定账号不降级，fail-closed）；
  // 视频链只有 Dola（用户定，不降级智谱）；音频智谱全灭后 Edge TTS 兜底（链外兜底，保持原行为）
  if (!res.pinned) {
    const chain = routeChainFor(plan);
    const startIdx = chain.indexOf(plan.platform);
    const rest = startIdx >= 0 ? chain.slice(startIdx + 1) : chain.filter((p) => p !== plan.platform);
    const reasons = [plan.platform + '：' + res.reason];
    for (const platform of rest) {
      const fallbackPlan = planForPlatform(store, plan, platform);
      if (!fallbackPlan.model && ['text', 'model', 'compress'].includes(plan.kind)) continue;
      updateJob(store, job.id, { degradedFrom: plan.platform, platform });
      const res2 = await attemptSequence(store, job, fallbackPlan, null, o, true);
      if (res2.ok) return succeedJob(store, job, fallbackPlan, res2.result, res2.accountId, o);
      reasons.push(platform + '：' + res2.reason);
    }
    // 看图链全灭：最后降级纯文本（提示词注明图片引用），与原行为一致
    if (plan.visionImage && ['text', 'model'].includes(plan.kind)) {
      const textPlan = planForPlatform(store, Object.assign({}, plan, { visionImage: null, prompt: '（上游有参考图片，视觉模型调用失败，以下按文本理解）\n' + plan.prompt }), 'zhipu');
      const res3 = await attemptSequence(store, job, textPlan, null, o, true);
      if (res3.ok) return succeedJob(store, job, textPlan, res3.result, res3.accountId, o);
      reasons.push('zhipu-text：' + res3.reason);
    }
    if (rest.length || plan.visionImage) {
      const noKeys = reasons.every((r) => /未配置密钥|没有可用的|账号池里没有/.test(r));
      if (['text', 'model', 'compress'].includes(plan.kind) && noKeys) {
        return failJob(store, job, '未配置密钥：文本生成需要 DEEPSEEK_API_KEY 或 ZHIPU_API_KEY（智谱 glm-4-flash 免费），请在服务端环境变量设置后重试');
      }
      if (plan.kind === 'image') return failJob(store, job, '生图路由链全部失败：' + reasons.join('；'));
      if (['text', 'model', 'compress'].includes(plan.kind)) return failJob(store, job, '文本路由链全部失败：' + reasons.join('；'));
    }
  }

  // 降级：音频智谱全灭（额度/故障）-> Edge TTS 兜底（固定账号不降级，fail-closed）
  if (!res.pinned && plan.kind === 'audio' && plan.platform === 'zhipu') {
    const edgePlan = Object.assign({}, plan, { platform: 'edge', provider: 'edge' });
    updateJob(store, job.id, { degradedFrom: 'zhipu', platform: 'edge', progress: 60 });
    try {
      const result = await runAdapter(edgePlan, '', o, null);
      return succeedJob(store, job, edgePlan, result, null, o);
    } catch (e) {
      return failJob(store, job, res.reason + '；Edge TTS 兜底也失败：' + e.message);
    }
  }

  // 视频只走 Dola Seedance（用户定）：Dola 不可用明确报错，不降级智谱
  if (plan.kind === 'video') {
    return failJob(store, job, 'Dola 视频生成不可用：' + res.reason + '（视频只走 Dola Seedance，不降级智谱；请确认 Dola 池网关/浏览器/隧道在运行）');
  }
  return failJob(store, job, res.reason);
}

// 项目级并行调度：把整个剧本按依赖分层，同层互不依赖的镜头同时开工、分给不同账号并行；
// 有依赖的链（续接/上下游）保持串行接力，链内固定账号保一致性，不同链可并行用不同账号。
function dispatchProject(store, projectId, opts) {
  const pid = resolveProjectId(store, projectId);
  const canvas = loadCanvasOf(store, pid);
  const started = [];
  const jobsData = store.load('jobs', seedJobs());
  const busy = new Set(jobsData.jobs.filter((j) => j.projectId === pid && ['queued', 'running'].includes(j.status)).map((j) => j.nodeId));
  for (const n of canvas.nodes || []) {
    if (!GENERATABLE.includes(n.nodeType)) continue;
    if (n.status === 'running' || busy.has(n.id)) continue;
    // 已有成功结果的段不重跑（运行全部只补未完成/失败段，防整本重生烧额度）；上游重生后下游由 chainDownstream 接力
    if (n.status === 'success' && n.result) continue;
    const ups = upstreamNodes(canvas, n.id);
    const rootsReady = ups.every((u) => u.status === 'success' || (u.nodeType === 'upload' && !!u.result) || u.nodeType === 'account' || u.nodeType === 'storyboard');
    if (!rootsReady) continue;
    if (n.nodeType === 'compose') {
      const seg = collectComposeSegments(canvas, n);
      if (!seg.segments.length || seg.missing.length) continue;
    }
    try {
      const job = createJob(store, n.id, null, pid, { chainId: 'root:' + n.id, chainAccountId: null, autoChainedFrom: null });
      if (job._deduped) continue; // 同键任务已在跑，不重复派发
      started.push(job.id);
      setImmediate(() => {
        executeJob(store, job.id, opts || {}).catch((e) => {
          try { failJob(store, job, '生成执行异常：' + e.message); } catch (e2) { /* 忽略 */ }
        });
      });
    } catch (e) { /* 连线不合法的节点跳过 */ }
  }
  return started;
}

function handleRunProject(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  return readBody(req, res, (body) => {
    try {
      const started = dispatchProject(store, body.projectId || null, {});
      sendJson(res, 200, { ok: true, started, count: started.length });
    } catch (e) {
      sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  });
}

function handleGenerate(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  return readBody(req, res, (body) => {
    try {
      const job = createJob(store, asStr(body.nodeId, 100), body.kind, body.projectId || null, { manual: true });
      const deduped = !!job._deduped;
      sendJson(res, 200, { ok: true, jobId: job.id, job, deduped });
      if (deduped) return; // 同键任务已在跑或刚成功：不重复执行、不重复烧额度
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

// 统一调度状态：队列、账号健康/额度/冷却/锁、路由链（给前端与监控看）
function handleSchedulerStatus(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  const jobsData = loadJobs();
  const accountsData = store.load('accounts', seedAccounts());
  const nowMs = Date.now();
  const accounts = (accountsData.accounts || []).map((a) => {
    const lock = accountLocks.get(a.id);
    return {
      id: a.id, name: a.name, platform: a.platform, region: a.region || null, enabled: !!a.enabled,
      quotaRemaining: a.quotaRemaining === undefined ? null : a.quotaRemaining,
      quotaResetAt: a.quotaResetAt || null,
      cooldownUntil: a.cooldownUntil || null,
      cooling: !!(a.cooldownUntil && Date.parse(a.cooldownUntil) > nowMs),
      running: !!(lock && lock.running),
      callCount: a.callCount || 0, successCount: a.successCount || 0, failureCount: a.failureCount || 0,
      lastUsedAt: a.lastUsedAt || null,
      dolaQuota: a.platform === 'dola' ? dolaQuotaSummary(a, nowMs) : null,
    };
  });
  const active = jobsData.jobs.filter((j) => ['queued', 'running'].includes(j.status));
  return sendJson(res, 200, {
    ok: true,
    queue: {
      queued: jobsData.jobs.filter((j) => j.status === 'queued').length,
      running: jobsData.jobs.filter((j) => j.status === 'running').length,
      active: active.slice(-20).map((j) => ({ id: j.id, nodeId: j.nodeId, projectId: j.projectId, kind: j.kind, platform: j.platform, status: j.status, progress: j.progress, accountId: j.accountId, chainId: j.chainId || null, autoChainedFrom: j.autoChainedFrom || null })),
    },
    accounts,
    routes: ROUTES,
    accountGapMs: accountGapMs({}),
    dolaDisabled: dolaDisabled(),
    dolaLimits: dolaLimits(),
    rules: accountsData.schedulerRules || null,
  });
}

// ---------------------------------------------------------------------------
// 许愿代理：规划（严格 JSON）-> 服务端校验 -> 结构动作 -> 拓扑序生成 -> 快照撤销
// ---------------------------------------------------------------------------
const ACTION_TYPES = ['createProject', 'switchProject', 'createNode', 'setNodeTitle', 'setNodePrompt', 'connectNodes', 'setNodePositions', 'triggerGeneration', 'deleteNode', 'deleteEdge', 'autoLayout'];

// 动作词表说明（规划提示词与直连桥 pending 上下文共用同一份，避免两边漂移）
const ACTION_VOCABULARY = '每个动作的 type 只能是：createProject、switchProject、createNode、setNodeTitle、setNodePrompt、connectNodes、setNodePositions、triggerGeneration、deleteNode、deleteEdge、autoLayout。\n'
  + 'createProject 字段：name（新项目名）。用户要新建项目/新建画布/另开一个项目时用它；它之后的动作都落到新项目里。不要用分镜节点代替新建项目。\n'
  + 'switchProject 字段：projectId（从项目列表选）。你要自己判断许愿该落到哪个项目：许愿主题和某个已有项目对得上就 switchProject 切过去；对不上、是新主题就 createProject 新建；用户明说项目名时按用户说的。切换之后的动作都落到目标项目。\n'
  + 'createNode 可带 accountId：把这个节点固定给指定账号生成（账号 id 从可用账号列表选）。用户点名某账号、或要多账号并行分工时，给不同链的节点分别带不同 accountId；没带则由调度器自动挑账号。\n'
  + 'createNode 字段：nodeType（text/image/video/model/compress/storyboard/account/audio/compose/upload）、title、prompt、可选 position{x,y}、可选 ref（字符串别名，供后续动作引用新节点）、storyboard 节点需带 storyboard{shotNumber,description,dialogue,durationSeconds,referenceImage,groupId}、account 节点可带 accountId、model 节点可带 modelId、video 节点固定走 Dola Seedance（platform 填 dola 或不填）、compose 节点可带 segmentOrder（上游视频 ref/id 有序表）、audio 节点可带 voice。image/video 节点可带 ratio（16:9/9:16/1:1/4:3/3:4）和 durationSeconds（video）。\n'
  + '生图/生视频 prompt 只写画面内容本身：不要加 "Generate image:" 之类元前缀，不要在 prompt 末尾拼比例数字（如 ", 4:3"）；比例只通过 ratio 字段给。用户说竖屏/竖版就 ratio=9:16，横屏 16:9。prompt 里写了比例词与 ratio 字段必须一致，不许一个写 9:16 一个给 4:3。\n'
  + '连线必须符合上下游分支矩阵：文本->图片/视频/音频/分镜/文本/模型/压缩；分镜->图片/视频/文本；图片->视频/图片/合成/文本/模型；视频->视频/文本/音频/合成；音频->视频/合成；合成无下游；账号->图片/视频/音频/文本；模型/压缩->文本；上传图片->视频/图片/文本/合成/模型；上传视频->合成/视频/文本；上传音频->合成/视频。做成片时搭 分镜->逐镜图片->逐镜视频->合成 链，并对合成节点 triggerGeneration。\n'
  + '分镜口径：用户只说分镜/拆镜/分镜表时，只建分镜节点排好镜，绝不 triggerGeneration 图片/视频/合成/音频（分镜只是分好镜，不要生成）；只有用户明确说生成/出图/出视频/成片时才搭生成链并触发生成。\n'
  + '一致性镜头设计：分镜每镜不超过 10 秒，切点落在动作或视线转换处；人物身份关键的镜头避开大转头、长特写、正侧脸大幅切换，优先中景与短特写；同场戏保持镜头同侧与视线方向连续；每镜写清角色服装、场景、动作起点姿态，续接镜从上一镜尾帧姿态继续。\n'
  + '做剧/长剧时先建角色定妆锚点图片节点（标题含角色名与「定妆」，prompt 写清脸型、发型、服装、标志物）和风格锁定文本节点，锚点节点建好即可、是否生成听用户指令；分镜每镜写清出场角色名与服装，与锚点保持一致。\n'
  + 'setNodeTitle/setNodePrompt 字段：nodeId（已有节点 id）或 nodeRef（别名）、title/prompt。\n'
  + 'connectNodes 字段：source/target（已有节点 id）或 sourceRef/targetRef（别名）。\n'
  + 'setNodePositions 字段：positions[{nodeId 或 nodeRef, x, y}]。\n'
  + 'triggerGeneration 字段：nodeId（已有节点 id）或 nodeRef（别名）。\n'
  + 'deleteNode 字段：nodeId（已有节点 id）或 nodeRef（别名）；删除节点会连带删除与它相连的连线。\n'
  + 'deleteEdge 字段：edgeId（已有连线 id），或 source/target（已有节点 id）或 sourceRef/targetRef（别名）组成的连线两端。\n'
  + 'autoLayout 无字段：按连线依赖分层自动排布全部节点位置（整理画布时用它，不要逐个 setNodePositions 猜坐标）。\n'
  + '只能引用画布中已存在的节点 id 或本方案中 createNode 的 ref，不要虚构节点；已删除的节点不要再引用。';

function buildPlanningPrompt(canvas, text, settings, accounts, models, projects, currentProjectId) {
  const nodeLines = (canvas.nodes || []).map((n) => 'id=' + n.id + ' 类型=' + n.nodeType + ' 标题=' + n.title + ' 提示词=' + (n.prompt || ''));
  const projectLines = (projects || []).map((p) => 'id=' + p.id + ' 名称=' + p.name + (p.id === currentProjectId ? '（许愿当前项目）' : ''));
  const edgeLines = (canvas.edges || []).map((e) => e.source + ' -> ' + e.target);
  const accountLines = (accounts || []).map((a) => 'id=' + a.id + ' 平台=' + a.platform + ' 名称=' + a.name + (a.enabled ? '' : '（已停用）'));
  const modelLines = (models || []).filter((m) => m.enabled).map((m) => 'id=' + m.id + ' 供应商=' + m.provider + ' 名称=' + m.displayName);
  const extra = settings && settings.systemPrompt ? '\n额外指令：' + settings.systemPrompt : '';
  return '你是一个画布创作代理。根据用户的一句中文许愿，规划一组画布动作，并只输出严格 JSON，不要任何解释或代码块标记。\n'
    + '输出格式：{"reply":"给用户的一句话回话","actions":[ ... ]}。reply 由你自己写：用一两句话告诉用户你听懂了什么、打算怎么做、预计花多少生成额度（图片几张/视频几条；不生成就说不花生成额度）。像助手跟用户说话，口语自然，不要模板腔、不要罗列动作清单。用户只是讨论、提问、商量方案时，actions 给空数组 []，在 reply 里认真回答、讨论利弊、给出你的判断，不要硬凑动作；只有用户明确要求动手（建/切项目、建节点、连线、改提示词、生成）才给动作。' + ACTION_VOCABULARY + '\n'
    + '第一步先定项目：用户说新建项目/新建画布/新开一个/另建，或许愿是与现有项目无关的新主题，第一个动作必须是 createProject；许愿提到某个已有项目名、或主题明显属于某个已有项目，第一个动作 switchProject 切过去；都不沾才留在许愿当前项目、不发项目动作。项目动作之后的全部动作都落到目标项目，不要拿分镜节点代替新建项目。\n'
    + '默认分镜帧数：' + (settings ? settings.defaultFrameCount : 6) + '（仅当用户明确要分镜/拆镜/剧本成片流水线时才用这个数；普通许愿不要拆分镜）。\n'
    + '按许愿的规模选最简结构：要一张图就只建一个 image 节点并 triggerGeneration；要一段视频就只建一个 video 节点；改标题/改提示词就只发对应动作。不要什么都套"分镜->图片->视频->合成"流水线，只有用户要成片/剧本拆镜时才搭那条链。\n'
    + '现有画布节点：\n' + (nodeLines.length ? nodeLines.join('\n') : '（空）') + '\n'
    + '现有连线：\n' + (edgeLines.length ? edgeLines.join('\n') : '（空）') + '\n'
    + '可用账号：\n' + (accountLines.length ? accountLines.join('\n') : '（空）') + '\n'
    + '可用模型：\n' + (modelLines.length ? modelLines.join('\n') : '（空）') + '\n'
    + '项目列表（你自己判断许愿该落到哪个项目：对得上就 switchProject 切过去，新主题或用户要新建就 createProject）：\n' + (projectLines.length ? projectLines.join('\n') : '（空）') + '\n'
    + '用户许愿：' + text + extra;
}

// 规划解析（含大脑回话 reply）：返回 {actions, reply}
function parsePlanReply(text) {
  const raw = String(text || '').trim();
  const candidates = [raw];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) candidates.push(fenced[1].trim());
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  const arrFirst = raw.indexOf('[');
  const arrLast = raw.lastIndexOf(']');
  if (arrFirst >= 0 && arrLast > arrFirst) candidates.push(raw.slice(arrFirst, arrLast + 1));
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (Array.isArray(parsed)) return { actions: parsed, reply: '' };
      if (parsed && Array.isArray(parsed.actions)) return { actions: parsed.actions, reply: asStr(parsed.reply, 1000) };
    } catch (e) { /* 继续试下一个候选 */ }
  }
  throw new ProviderError('规划模型未返回可解析的 JSON 方案', 200, 'provider');
}

function parsePlanText(text) {
  const raw = String(text || '').trim();
  const candidates = [raw];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) candidates.push(fenced[1].trim());
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  const arrFirst = raw.indexOf('[');
  const arrLast = raw.lastIndexOf(']');
  if (arrFirst >= 0 && arrLast > arrFirst) candidates.push(raw.slice(arrFirst, arrLast + 1));
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.actions)) return parsed.actions;
    } catch (e) { /* 继续试下一个候选 */ }
  }
  throw new ProviderError('规划模型未返回可解析的 JSON 方案', 200, 'provider');
}

// 校验规划：未知引用/无效动作一律丢弃并记录原因（不静默）；引用只走显式 ref 表
function validatePlan(rawActions, canvas) {
  const actions = [];
  const dropped = [];
  const refs = new Map(); // ref -> nodeType
  const existingIds = new Set((canvas.nodes || []).map((n) => n.id));
  const existingType = new Map((canvas.nodes || []).map((n) => [n.id, n.nodeType]));
  const existingTitle = new Map((canvas.nodes || []).map((n) => [n.id, n.title]));
  const edgeKeys = new Set((canvas.edges || []).map((e) => e.source + '->' + e.target));
  const plannedEdges = (canvas.edges || []).map((e) => ({ source: e.source, target: e.target }));
  const edgeById = new Map((canvas.edges || []).map((e) => [e.id, e]));
  const deletedIds = new Set(); // 本方案已删的已有节点，后续引用一律无效
  const deletedRefs = new Set(); // 本方案已删的新建节点别名

  function resolveTarget(rawId, rawRef) {
    if (rawRef) {
      return refs.has(rawRef) && !deletedRefs.has(rawRef) ? { nodeRef: rawRef } : null;
    }
    if (rawId) {
      if (existingIds.has(rawId)) return deletedIds.has(rawId) ? null : { nodeId: rawId };
      if (refs.has(rawId)) return deletedRefs.has(rawId) ? null : { nodeRef: rawId };
    }
    return null;
  }
  function targetType(t) {
    if (!t) return null;
    return t.nodeId ? existingType.get(t.nodeId) : refs.get(t.nodeRef);
  }
  function targetKey(t) { return t.nodeId || ('ref:' + t.nodeRef); }

  (rawActions || []).forEach((raw, index) => {
    const type = raw && raw.type;
    const drop = (reason) => dropped.push({ index, type: type || 'unknown', reason });
    if (!ACTION_TYPES.includes(type)) { drop('未知动作类型：' + String(type)); return; }

    if (type === 'createProject') {
      actions.push({ type, name: asStr(raw.name, 100).trim() || '未命名项目', description: '新建项目「' + (asStr(raw.name, 100).trim() || '未命名项目') + '」' });
      return;
    }
    if (type === 'switchProject') {
      const pid = asStr(raw.projectId, 100);
      if (!pid) { drop('switchProject 缺 projectId'); return; }
      actions.push({ type, projectId: pid, description: '切换到项目 ' + pid });
      return;
    }

    if (type === 'createNode') {
      if (!NODE_TYPES.includes(raw.nodeType)) { drop('未知节点类型：' + String(raw.nodeType)); return; }
      const ref = raw.ref ? asStr(raw.ref, 64) : null;
      if (ref && refs.has(ref)) { drop('ref 别名重复：' + ref); return; }
      if (ref) refs.set(ref, raw.nodeType);
      const title = asStr(raw.title, 200) || NODE_TYPE_LABELS[raw.nodeType];
      const action = {
        type, nodeType: raw.nodeType, title, prompt: asStr(raw.prompt, 20000),
        position: raw.position && Number.isFinite(raw.position.x) && Number.isFinite(raw.position.y)
          ? { x: raw.position.x, y: raw.position.y } : null,
        ref,
        storyboard: null,
        accountId: raw.accountId ? asStr(raw.accountId, 100) : '',
        modelId: raw.modelId ? asStr(raw.modelId, 100) : '',
        platform: PLATFORMS.includes(raw.platform) ? raw.platform : '',
        voice: raw.voice ? asStr(raw.voice, 50) : '',
        segmentOrder: Array.isArray(raw.segmentOrder) ? raw.segmentOrder.map((x) => asStr(x, 100)).filter(Boolean) : [],
        description: '新建' + NODE_TYPE_LABELS[raw.nodeType] + '节点「' + title + '」',
      };
      if (raw.nodeType === 'storyboard') {
        const s = raw.storyboard || {};
        action.storyboard = {
          shotNumber: Math.max(1, Math.floor(clampNum(s.shotNumber, 1, 9999, 1))),
          description: asStr(s.description, 4000),
          dialogue: asStr(s.dialogue, 2000),
          durationSeconds: clampNum(s.durationSeconds, 0.5, 600, 3),
          referenceImage: s.referenceImage ? asStr(s.referenceImage, 2000) : null,
          groupId: asStr(s.groupId, 100) || 'wish',
        };
      }
      actions.push(action);
      return;
    }

    if (type === 'setNodeTitle' || type === 'setNodePrompt') {
      const t = resolveTarget(raw.nodeId, raw.nodeRef);
      if (!t) { drop('引用了不存在的节点：' + String(raw.nodeRef || raw.nodeId || '（空）')); return; }
      if (type === 'setNodeTitle') {
        actions.push(Object.assign({ type, title: asStr(raw.title, 200), description: '改节点标题为「' + asStr(raw.title, 200) + '」' }, t));
      } else {
        actions.push(Object.assign({ type, prompt: asStr(raw.prompt, 20000), description: '改节点提示词' }, t));
      }
      return;
    }

    if (type === 'connectNodes') {
      const s = resolveTarget(raw.source, raw.sourceRef);
      const t = resolveTarget(raw.target, raw.targetRef);
      if (!s || !t) { drop('连线端点不存在（source=' + String(raw.sourceRef || raw.source || '空') + ', target=' + String(raw.targetRef || raw.target || '空') + '）'); return; }
      if (targetKey(s) === targetKey(t)) { drop('不能把节点连到自己'); return; }
      const sType = targetType(s);
      const tType = targetType(t);
      const existingById = new Map((canvas.nodes || []).map((n) => [n.id, n]));
      const fakeSource = s.nodeId && existingById.has(s.nodeId)
        ? existingById.get(s.nodeId) : { id: 'src', nodeType: sType, title: '' };
      const fakeTarget = t.nodeId && existingById.has(t.nodeId)
        ? existingById.get(t.nodeId) : { id: 'tgt', nodeType: tType, title: '' };
      const mv = validateConnectionTypes(fakeSource, fakeTarget);
      if (!mv.ok) { drop('连线不合法：' + mv.reason); return; }
      const key = targetKey(s) + '->' + targetKey(t);
      if (edgeKeys.has(key) || (s.nodeId && t.nodeId && edgeKeys.has(s.nodeId + '->' + t.nodeId))) { drop('连线已存在'); return; }
      const tBlock = transitivePairBlock(plannedEdges, targetKey(s), targetKey(t), sType, tType);
      if (tBlock) { drop('连线不合法：' + tBlock); return; }
      edgeKeys.add(key);
      plannedEdges.push({ source: targetKey(s), target: targetKey(t) });
      actions.push({
        type,
        sourceId: s.nodeId || null, sourceRef: s.nodeRef || null,
        targetId: t.nodeId || null, targetRef: t.nodeRef || null,
        description: '连线 ' + targetKey(s) + ' -> ' + targetKey(t),
      });
      return;
    }

    if (type === 'setNodePositions') {
      const positions = [];
      const list = Array.isArray(raw.positions) ? raw.positions : [];
      list.forEach((p) => {
        const t = p ? resolveTarget(p.nodeId, p.nodeRef) : null;
        if (!t || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
          dropped.push({ index, type, reason: '位置条目引用了不存在的节点或坐标无效' });
          return;
        }
        positions.push(Object.assign({ x: p.x, y: p.y }, t));
      });
      if (positions.length === 0) { drop('没有有效的位置条目'); return; }
      actions.push({ type, positions, description: '调整 ' + positions.length + ' 个节点位置' });
      return;
    }

    if (type === 'triggerGeneration') {
      const t = resolveTarget(raw.nodeId, raw.nodeRef);
      if (!t) { drop('引用了不存在的节点：' + String(raw.nodeRef || raw.nodeId || '（空）')); return; }
      const nt = targetType(t);
      if (!GENERATABLE.includes(nt)) { drop('该节点类型不支持生成：' + String(nt)); return; }
      actions.push(Object.assign({ type, description: '触发节点生成' }, t));
      return;
    }

    if (type === 'deleteNode') {
      const t = resolveTarget(raw.nodeId, raw.nodeRef);
      if (!t) { drop('要删除的节点不存在：' + String(raw.nodeRef || raw.nodeId || '（空）')); return; }
      if (t.nodeId) deletedIds.add(t.nodeId);
      else deletedRefs.add(t.nodeRef);
      // 连带移除与该节点相关的连线键，后续连线校验按删后状态算
      for (const key of Array.from(edgeKeys)) {
        const [s, tg] = key.split('->');
        if (s === targetKey(t) || tg === targetKey(t)) edgeKeys.delete(key);
      }
      const label = t.nodeId ? (existingTitle.get(t.nodeId) || t.nodeId) : t.nodeRef;
      actions.push(Object.assign({ type, description: '删除节点「' + label + '」' }, t));
      return;
    }

    if (type === 'deleteEdge') {
      if (raw.edgeId) {
        const edge = edgeById.get(asStr(raw.edgeId, 100));
        if (!edge) { drop('要删除的连线不存在：' + String(raw.edgeId)); return; }
        if (deletedIds.has(edge.source) || deletedIds.has(edge.target)) { drop('该连线的端点已被删除'); return; }
        edgeKeys.delete(edge.source + '->' + edge.target);
        actions.push({ type, edgeId: edge.id, sourceId: edge.source, sourceRef: null, targetId: edge.target, targetRef: null, description: '删除连线 ' + edge.source + ' -> ' + edge.target });
        return;
      }
      const s = resolveTarget(raw.source, raw.sourceRef);
      const t = resolveTarget(raw.target, raw.targetRef);
      if (!s || !t) { drop('要删除的连线端点不存在'); return; }
      const key = targetKey(s) + '->' + targetKey(t);
      const plainKey = s.nodeId && t.nodeId ? s.nodeId + '->' + t.nodeId : null;
      if (!edgeKeys.has(key) && !(plainKey && edgeKeys.has(plainKey))) { drop('要删除的连线不存在：' + key); return; }
      edgeKeys.delete(key);
      if (plainKey) edgeKeys.delete(plainKey);
      actions.push({
        type, edgeId: null,
        sourceId: s.nodeId || null, sourceRef: s.nodeRef || null,
        targetId: t.nodeId || null, targetRef: t.nodeRef || null,
        description: '删除连线 ' + targetKey(s) + ' -> ' + targetKey(t),
      });
      return;
    }

    if (type === 'autoLayout') {
      actions.push({ type, description: '自动整理画布布局' });
    }
  });

  return { actions, dropped };
}

function topoOrder(ids, edges) {
  const idSet = new Set(ids);
  const indeg = new Map(ids.map((id) => [id, 0]));
  const adj = new Map(ids.map((id) => [id, []]));
  for (const e of edges || []) {
    if (idSet.has(e.source) && idSet.has(e.target) && e.source !== e.target) {
      adj.get(e.source).push(e.target);
      indeg.set(e.target, indeg.get(e.target) + 1);
    }
  }
  const queue = ids.filter((id) => indeg.get(id) === 0);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const next of adj.get(id)) {
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  const cycle = ids.filter((id) => !order.includes(id));
  return { order, cycle };
}

// 自动排布：按连线依赖分层（上游在左、下游在右），列宽取本层最大节点宽 + 间距，
// 列内按节点高逐个堆叠，保证任意两个节点矩形不重叠；循环依赖节点排到最后几层。
// 分层图布局（与演示第十四批同一算法与参数）：弱连通分量分带、最长路径分层、
// barycenter 两轮、坐标松弛 48 轮阻尼 0.5、跨层长线避让 10 轮、孤立节点在下方横排
// batch 25 (LibTV final tidy calibration): column net gap ~100, row net gap ~180, branch children centered on parent y, group interiors compact grid, isolated 4-column grid below-left, idempotent
const LAYOUT_PARAMS = { originX: 60, originY: 60, hGap: 100, vGap: 180, compGap: 120, isoGap: 48, lineClear: 14, maxWidth: 1500, maxLayersPerRow: 4, rowGap: 180, targetAspect: 1.6 };
function layeredLayout(items, edges, opts) {
var P = Object.assign({}, LAYOUT_PARAMS, opts || {});
if (P.cluster) items.forEach(function (u) { if (P.cluster[u.id]) u.cluster = P.cluster[u.id]; });
var out = {};
if (!items.length) return out;
var byId = new Map(items.map(function (u) { return [u.id, u];}));
var preds = new Map(), succs = new Map();
items.forEach(function (u) { preds.set(u.id, []); succs.set(u.id, []);});
var seenE = new Set();
(edges || []).forEach(function (e) {
if (!byId.has(e.source) || !byId.has(e.target) || e.source === e.target) return;
var k = e.source + '>' + e.target;
if (seenE.has(k)) return;
seenE.add(k);
preds.get(e.target).push(e.source);
succs.get(e.source).push(e.target);
});
var linked = items.filter(function (u) { return preds.get(u.id).length || succs.get(u.id).length;});
var isolated = items.filter(function (u) { return !preds.get(u.id).length && !succs.get(u.id).length;});
// 弱连通分量
var parent = new Map(linked.map(function (u) { return [u.id, u.id];}));
function findRoot(a) { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a);} return a;}
linked.forEach(function (u) {
preds.get(u.id).concat(succs.get(u.id)).forEach(function (nb) {
var ra = findRoot(u.id), rb = findRoot(nb);
if (ra !== rb) parent.set(ra, rb);
});
});
var comps = new Map();
linked.forEach(function (u) { var r = findRoot(u.id); if (!comps.has(r)) comps.set(r, []); comps.get(r).push(u);});
/* stress batch: component order by smallest item id (deterministic from
   the graph alone, so a second tidy reproduces the first exactly). */
var compList = Array.from(comps.values()).sort(function (A, B) {
var ai = A.map(function (u) { return u.id; }).sort()[0], bi = B.map(function (u) { return u.id; }).sort()[0];
return ai < bi? -1: ai > bi? 1: 0;
});
/* stress sync: member order inside each component by id too, so the layout
   is a pure function of the graph (input item order cannot leak in). */
compList.forEach(function (comp) { comp.sort(function (a, b) { return a.id < b.id? -1: a.id > b.id? 1: 0;}); });
function layoutComponent(comp) {
// 最长路径分层（Kahn，环内剩余按序追加层）
var ids = comp.map(function (u) { return u.id;});
var indeg = new Map(ids.map(function (id) { return [id, preds.get(id).filter(function (p) { return byId.has(p) && comp.some(function (c) { return c.id === p;});}).length];}));
var layer = new Map();
var queue = ids.filter(function (id) { return indeg.get(id) === 0;});
queue.forEach(function (id) { layer.set(id, 0);});
while (queue.length) {
var cur = queue.shift();
succs.get(cur).forEach(function (nx) {
if (!indeg.has(nx)) return;
layer.set(nx, Math.max(layer.has(nx)? layer.get(nx): 0, layer.get(cur) + 1));
indeg.set(nx, indeg.get(nx) - 1);
if (indeg.get(nx) === 0) queue.push(nx);
});
}
var maxL = layer.size? Math.max.apply(null, Array.from(layer.values())): -1;
ids.forEach(function (id) { if (!layer.has(id)) { maxL += 1; layer.set(id, maxL);} });
var layers = [];
comp.forEach(function (u) { var l = layer.get(u.id); if (!layers[l]) layers[l] = []; layers[l].push(u);});
layers.forEach(function (col) { col.sort(function (a, b) { return a.id < b.id? -1: a.id > b.id? 1: 0;});});
// 纵向：初始堆叠中心
var center = new Map();
function restack() {
layers.forEach(function (col) {
var y = 0;
col.forEach(function (u) { center.set(u.id, y + u.h / 2); y += u.h + P.vGap;});
});
}
restack();
function bary(id, neighbors) {
var ns = neighbors.filter(function (n) { return center.has(n);});
if (!ns.length) return center.get(id);
return ns.reduce(function (s, n) { return s + center.get(n);}, 0) / ns.length;
}
/* stress batch: port-aware ordering. Group units carry member terminals at
   fixed offsets from the unit center (opts.ports, built by tidyCanvas from
   internal group layouts). Barycenters and crossing counts use effective
   port positions (center + offset), so treating a group as one unit no
   longer destroys ordering quality for its external wires. Without ports
   every helper reduces to the plain center-based behavior. */
var portList = (P.ports || []).filter(function (p) { return byId.has(p.source) && byId.has(p.target); });
var portsBySource = new Map(), portsByTarget = new Map(), portByPair = new Map();
portList.forEach(function (p) {
if (!portsBySource.has(p.source)) portsBySource.set(p.source, []);
portsBySource.get(p.source).push(p);
if (!portsByTarget.has(p.target)) portsByTarget.set(p.target, []);
portsByTarget.get(p.target).push(p);
var pk = p.source + '>' + p.target;
if (!portByPair.has(pk)) portByPair.set(pk, p);
});
/* stress batch: external anchors (two-level group layout). opts.anchors
   maps an item id to {predOff, succOff}: offsets of external neighbors'
   effective centers from this component's unit center. Anchor terms enter
   barycenters as (component mean center + offset), aligning member
   terminals toward their external neighbors during internal re-layout. */
var anchorMap = P.anchors || {};
function compMeanCenter() {
var s = 0, c = 0;
center.forEach(function (v) { s += v; c++; });
return c? s / c: 0;
}
function baryPreds(id) {
var sum = 0, cnt = 0, covered = {};
(portsByTarget.get(id) || []).forEach(function (p) { covered[p.source] = true; if (center.has(p.source)) { sum += center.get(p.source) + (p.sOff || 0) - (p.tOff || 0); cnt++; } });
preds.get(id).forEach(function (n) { if (!covered[n] && center.has(n)) { sum += center.get(n); cnt++; } });
var anch = anchorMap[id];
if (anch && anch.predOff && anch.predOff.length) { var mc = compMeanCenter(); anch.predOff.forEach(function (off) { sum += mc + off; cnt++; }); }
return cnt? sum / cnt: center.get(id);
}
function barySuccs(id) {
var sum = 0, cnt = 0, covered = {};
(portsBySource.get(id) || []).forEach(function (p) { covered[p.target] = true; if (center.has(p.target)) { sum += center.get(p.target) + (p.tOff || 0) - (p.sOff || 0); cnt++; } });
succs.get(id).forEach(function (n) { if (!covered[n] && center.has(n)) { sum += center.get(n); cnt++; } });
var anch = anchorMap[id];
if (anch && anch.succOff && anch.succOff.length) { var mc = compMeanCenter(); anch.succOff.forEach(function (off) { sum += mc + off; cnt++; }); }
return cnt? sum / cnt: center.get(id);
}
function baryAll(id, ns) {
var allow = {};
(ns || []).forEach(function (n) { allow[n] = true; });
var sum = 0, cnt = 0, covered = {};
(portsBySource.get(id) || []).forEach(function (p) { if (allow[p.target] && center.has(p.target)) { covered[p.target] = true; sum += center.get(p.target) + (p.tOff || 0) - (p.sOff || 0); cnt++; } });
(portsByTarget.get(id) || []).forEach(function (p) { if (allow[p.source] && center.has(p.source)) { covered[p.source] = true; sum += center.get(p.source) + (p.sOff || 0) - (p.tOff || 0); cnt++; } });
(ns || []).forEach(function (n) { if (!covered[n] && center.has(n)) { sum += center.get(n); cnt++; } });
var anch = anchorMap[id];
if (anch && ((anch.predOff && anch.predOff.length) || (anch.succOff && anch.succOff.length))) {
var mc = compMeanCenter();
(anch.predOff || []).forEach(function (off) { sum += mc + off; cnt++; });
(anch.succOff || []).forEach(function (off) { sum += mc + off; cnt++; });
}
return cnt? sum / cnt: center.get(id);
}
/* stress batch: cluster-aware ordering. Items sharing a cluster (group
   members) stay contiguous within each layer: sort by cluster mean
   barycenter first, then by member barycenter. Ungrouped items are their
   own singleton clusters. */
function sortLayerByBary(col, baryFn) {
var scored = col.map(function (u, i) { return { u: u, i: i, b: baryFn(u.id) }; });
var clusterMean = {};
scored.forEach(function (s) {
var k = s.u.cluster || ('solo:' + s.u.id);
if (!clusterMean[k]) clusterMean[k] = { sum: 0, cnt: 0 };
clusterMean[k].sum += s.b; clusterMean[k].cnt++;
});
Object.keys(clusterMean).forEach(function (k) { clusterMean[k] = clusterMean[k].sum / clusterMean[k].cnt; });
scored.sort(function (a, b) {
var ka = a.u.cluster || ('solo:' + a.u.id), kb = b.u.cluster || ('solo:' + b.u.id);
var ra = clusterMean[ka], rb = clusterMean[kb];
if (ra !== rb) return ra - rb;
if (ka !== kb) return a.u.cluster? -1: 1;
return (a.b - b.b) || (a.i - b.i);
});
return scored.map(function (s) { return s.u; });
}
function barycenterRounds() {
for (var round = 0; round < 4; round++) {
for (var l1 = 1; l1 < layers.length; l1++) {
layers[l1] = sortLayerByBary(layers[l1], baryPreds);
restack();
}
for (var l2 = layers.length - 2; l2 >= 0; l2--) {
layers[l2] = sortLayerByBary(layers[l2], barySuccs);
restack();
}
}
}
function pairCrossings(l) {
var list = [];
layers[l].forEach(function (u) {
var ps = portsBySource.get(u.id) || [];
var coveredT = {};
ps.forEach(function (p) { coveredT[p.target] = true; if (layer.get(p.target) === l + 1) list.push([center.get(u.id) + (p.sOff || 0), center.get(p.target) + (p.tOff || 0)]); });
succs.get(u.id).forEach(function (nx) { if (layer.get(nx) === l + 1 && !coveredT[nx]) list.push([center.get(u.id), center.get(nx)]); });
});
var c = 0;
for (var i = 0; i < list.length; i++) for (var j = i + 1; j < list.length; j++) if ((list[i][0] - list[j][0]) * (list[i][1] - list[j][1]) < 0) c++;
return c;
}
function totalCrossings() { var c = 0; for (var l = 0; l < layers.length - 1; l++) c += pairCrossings(l); return c; }
function layerBlocks(col) {
var blocks = [];
col.forEach(function (u) {
var key = u.cluster || ('solo:' + u.id);
if (blocks.length && blocks[blocks.length - 1].key === key) blocks[blocks.length - 1].items.push(u);
else blocks.push({ key: key, items: [u] });
});
return blocks;
}
function swapOptimum() {
/* adjacent swaps operate on cluster blocks so group contiguity survives */
for (var swapPass = 0; swapPass < 24; swapPass++) {
var improved = false;
for (var sl = 0; sl < layers.length; sl++) {
var blocks = layerBlocks(layers[sl]);
for (var bi = 0; bi + 1 < blocks.length; bi++) {
var beforeC = totalCrossings();
var nb = blocks.slice();
var tB = nb[bi]; nb[bi] = nb[bi + 1]; nb[bi + 1] = tB;
var savedCol = layers[sl];
layers[sl] = nb.reduce(function (acc, b) { return acc.concat(b.items); }, []);
restack();
var afterC = totalCrossings();
if (afterC < beforeC) { improved = true; blocks = nb; }
else { layers[sl] = savedCol; restack(); }
}
}
if (!improved) break;
}
}
function orderSignature() { return layers.map(function (col) { return col.map(function (u) { return u.id; }).join(','); }).join('|'); }
/* stress batch: iterate ordering to a fixed point so tidy is idempotent (a
   second tidy starts at the fixed-point order and reproduces it exactly).
   Cycle-safe: on a repeated signature restore the lowest-crossing order
   visited (ties broken by signature), which a rerun reaches again. */
var seenSigs = {};
var bestSig = orderSignature(), bestCross = totalCrossings(), bestOrder = layers.map(function (col) { return col.slice(); });
seenSigs[bestSig] = true;
for (var outer = 0; outer < 16; outer++) {
var sigBefore = orderSignature();
barycenterRounds();
swapOptimum();
restack();
var sigAfter = orderSignature();
var cr = totalCrossings();
if (cr < bestCross || (cr === bestCross && sigAfter < bestSig)) { bestCross = cr; bestSig = sigAfter; bestOrder = layers.map(function (col) { return col.slice(); }); }
if (sigAfter === sigBefore) break;
if (seenSigs[sigAfter]) { layers = bestOrder.map(function (col) { return col.slice(); }); restack(); break; }
seenSigs[sigAfter] = true;
}
// 坐标松弛：desired = 邻居中心均值；层内约束保持顺序与 vGap，并整体对齐 desired 中心
function constrainLayer(col, desired) {
/* stress batch: forward-only priority spacing. The previous forward+backward
   passes plus mean re-alignment coupled with the barycenter update into a
   linear drift (centers walked ~17k per 600 relax iterations on some
   graphs). Anchoring the first node at its desired center and only pushing
   later nodes down keeps every update a contraction toward neighbor means. */
var tops = col.map(function (u) { return desired.get(u.id) - u.h / 2;});
for (var i = 1; i < col.length; i++) tops[i] = Math.max(tops[i], tops[i - 1] + col[i - 1].h + P.vGap);
col.forEach(function (u, j) { center.set(u.id, tops[j] + u.h / 2);});
}
var desired = new Map(center);
var maxLayerSpread = 0;
layers.forEach(function (col) {
var sp = col.reduce(function (s, u) { return s + u.h;}, 0) + P.vGap * Math.max(0, col.length - 1);
if (sp > maxLayerSpread) maxLayerSpread = sp;
});
function centerRange(map) {
var mn = 1e18, mx = -1e18;
map.forEach(function (v) { if (v < mn) mn = v; if (v > mx) mx = v; });
return mx - mn;
}
function restoreCenters(snap) {
center.clear();
snap.forEach(function (v, k) { center.set(k, v); });
}
function relaxCenters(n, pinned) {
/* stress batch: divergence guard. Legit centers stay within the entry range
   plus one layer spread; if iteration ever walks past that, restore the
   tightest snapshot seen and stop (deterministic, keeps tidy idempotent). */
var cap = centerRange(center) + maxLayerSpread + 1000;
var best = new Map(center), bestRange = centerRange(center);
for (var it = 0; it < n; it++) {
var before = new Map(center);
var clusterMean = {};
comp.forEach(function (u) { if (u.cluster) { if (!clusterMean[u.cluster]) clusterMean[u.cluster] = { sum: 0, cnt: 0 }; clusterMean[u.cluster].sum += center.get(u.id); clusterMean[u.cluster].cnt++; } });
Object.keys(clusterMean).forEach(function (k) { clusterMean[k] = clusterMean[k].sum / clusterMean[k].cnt; });
layers.forEach(function (col) {
col.forEach(function (u) {
var ns = preds.get(u.id).concat(succs.get(u.id)).filter(function (n) { return !(pinned && pinned.has(n) && layer.get(n) > layer.get(u.id));});
var cur = center.get(u.id);
if (pinned && pinned.has(u.id)) { desired.set(u.id, cur); return; }
var base = ns.length? cur + (baryAll(u.id, ns) - cur) * 0.5: cur;
/* cluster pull: group members also drift toward their band center so the
   derived group frame stays tight across layers */
desired.set(u.id, u.cluster? base + (clusterMean[u.cluster] - base) * 0.25: base);
});
constrainLayer(col, desired);
});
var maxDelta = 0;
comp.forEach(function (u) { maxDelta = Math.max(maxDelta, Math.abs(center.get(u.id) - before.get(u.id)));});
var rng = centerRange(center);
if (rng < bestRange) { bestRange = rng; best = new Map(center); }
if (rng > cap) { restoreCenters(best); break; }
if (maxDelta < 0.05) break;
}
}
function centerBranchBlocks() {
/* batch 25: branch children spread centered around their parent's y */
for (var iter = 0; iter < 3; iter++) {
for (var l = 1; l < layers.length; l++) {
var col = layers[l];
var runs = [];
col.forEach(function (u) {
var ps = preds.get(u.id);
var key = ps.length === 1? ps[0]: null;
if (key && runs.length && runs[runs.length - 1].key === key) runs[runs.length - 1].items.push(u);
else runs.push({ key: key, items: [u] });
});
var des = new Map(center);
runs.forEach(function (run) {
if (!run.key || !center.has(run.key)) return;
var mean = run.items.reduce(function (s, u) { return s + center.get(u.id); }, 0) / run.items.length;
var delta = center.get(run.key) - mean;
run.items.forEach(function (u) { des.set(u.id, center.get(u.id) + delta); });
});
constrainLayer(col, des);
}
}
}
relaxCenters(48);
centerBranchBlocks();
// 折行与 x：层数 ≤4 单行；更多层时在 2/3/4 层每行中按整体宽高比最接近 targetAspect 选（行宽 ≤ maxWidth），蛇形续排成紧凑多行
var layerW = layers.map(function (col) { return Math.max.apply(null, col.map(function (u) { return u.w;}));});
function buildRows(k) {
var rs = [], cur = [], curW = 0;
layers.forEach(function (col, l) {
var addW = layerW[l] + (cur.length? P.hGap: 0);
if (cur.length && (cur.length >= k || curW + addW > P.maxWidth)) { rs.push(cur); cur = []; curW = 0; addW = layerW[l];}
cur.push(l); curW += addW;
});
if (cur.length) rs.push(cur);
return rs;
}
function rowExtent(row) {
var mn = Infinity, mx = -Infinity;
row.forEach(function (l) { layers[l].forEach(function (u) { mn = Math.min(mn, center.get(u.id) - u.h / 2); mx = Math.max(mx, center.get(u.id) + u.h / 2);});});
return mx - mn;
}
var rows;
var singleRowW = layerW.reduce(function (sum, w) { return sum + w; }, 0) + P.hGap * Math.max(0, layers.length - 1);
if (singleRowW <= P.maxWidth) {
rows = [layers.map(function (col, l) { return l;})];
} else {
var bestK = P.maxLayersPerRow, bestScore = Infinity;
[2, 3, 4].forEach(function (k) {
if (k > P.maxLayersPerRow) return;
var rs = buildRows(k);
var estW = Math.max.apply(null, rs.map(function (row) { return row.reduce(function (sum, l) { return sum + layerW[l];}, 0) + P.hGap * (row.length - 1);}));
var estH = rs.reduce(function (sum, row) { return sum + rowExtent(row);}, 0) + P.rowGap * (rs.length - 1);
var score = Math.abs(Math.log((estW / Math.max(1, estH)) / P.targetAspect));
if (score < bestScore - 1e-9) { bestScore = score; bestK = k;}
});
rows = buildRows(bestK);
}
var rowOfLayer = new Map();
rows.forEach(function (row, r) { row.forEach(function (l) { rowOfLayer.set(l, r);});});
var rowWidths = rows.map(function (row) { return row.reduce(function (sum, l) { return sum + layerW[l];}, 0) + P.hGap * (row.length - 1);});
var maxRowW = Math.max.apply(null, rowWidths);
var xs = [];
rows.forEach(function (row, r) {
var prefix = 0;
row.forEach(function (l) {
xs[l] = r % 2 === 0? P.originX + prefix: P.originX + maxRowW - prefix - layerW[l];
prefix += layerW[l] + P.hGap;
});
});
comp.forEach(function (u) { u._lx = xs[layer.get(u.id)];});
// 行带纵向偏移：每行按其层内中心范围定高，行间 rowGap
function rowOffsets() {
var offs = [], y = 0;
rows.forEach(function (row) {
var mn = Infinity, mx = -Infinity;
row.forEach(function (l) { layers[l].forEach(function (u) { mn = Math.min(mn, center.get(u.id) - u.h / 2); mx = Math.max(mx, center.get(u.id) + u.h / 2);});});
offs.push(y - mn);
y += (mx - mn) + P.rowGap;
});
return { offs: offs, height: y - P.rowGap};
}
function finalRect(u, offs) { return { x: u._lx, y: center.get(u.id) - u.h / 2 + offs[rowOfLayer.get(layer.get(u.id))], w: u.w, h: u.h}; }
// 与第十六批连线几何一致的采样：分离走三次曲线，重叠/反向/跨行走经纵向间隙的绕行折线
function wirePts(s, t, offs) {
var sr = finalRect(s, offs), tr = finalRect(t, offs);
var port = portByPair.get(s.id + '>' + t.id);
var sOff = port? (port.sOff || 0): 0, tOff = port? (port.tOff || 0): 0;
var sRight = (tr.x + tr.w / 2) >= (sr.x + sr.w / 2);
var a = { x: sRight? sr.x + sr.w: sr.x, y: sr.y + sr.h / 2 + sOff};
var b = { x: sRight? tr.x: tr.x + tr.w, y: tr.y + tr.h / 2 + tOff};
var dirA = sRight? 1: -1, dirB = -dirA;
var separated = dirA > 0? (b.x > a.x + 20): (b.x < a.x - 20);
var pts = [];
if (separated) {
var dx = Math.max(40, Math.abs(b.x - a.x) * 0.45);
var p1 = { x: a.x + dirA * dx, y: a.y}, p2 = { x: b.x + dirB * dx, y: b.y};
for (var i = 0; i <= 40; i++) {
var tt = i / 40, uu = 1 - tt;
pts.push({ x: uu * uu * uu * a.x + 3 * uu * uu * tt * p1.x + 3 * uu * tt * tt * p2.x + tt * tt * tt * b.x, y: uu * uu * uu * a.y + 3 * uu * uu * tt * p1.y + 3 * uu * tt * tt * p2.y + tt * tt * tt * b.y});
}
} else {
var sBot = sr.y + sr.h, tBot = tr.y + tr.h;
var gy = tBot < sr.y? (tBot + sr.y) / 2: (sBot < tr.y? (sBot + tr.y) / 2: (a.y + b.y) / 2);
if (sBot < tr.y || tBot < sr.y) {
var obs = comp.filter(function (u) { return u.id !== s.id && u.id !== t.id;}).map(function (u) { var r = finalRect(u, offs); return { x: r.x - 8, y: r.y - 8, w: r.w + 16, h: r.h + 16};});
var ex1 = a.x + dirA * 48, ex2 = b.x + dirB * 48;
var hC = function (y) { return !obs.some(function (r) { return y > r.y && y < r.y + r.h && Math.max(ex1, ex2) > r.x && Math.min(ex1, ex2) < r.x + r.w;});};
var vC = function (x, ya, yb) { return !obs.some(function (r) { return x > r.x && x < r.x + r.w && Math.max(ya, yb) > r.y && Math.min(ya, yb) < r.y + r.h;});};
var cands = sBot < tr.y? [sBot + 24, tr.y - 24, gy]: [tBot + 24, sr.y - 24, gy];
for (var ci = 0; ci < cands.length; ci++) { if (hC(cands[ci]) && vC(ex1, a.y, cands[ci]) && vC(ex2, cands[ci], b.y)) { gy = cands[ci]; break;} }
}
var raw = [a, { x: a.x + dirA * 48, y: a.y}, { x: a.x + dirA * 48, y: gy}, { x: b.x + dirB * 48, y: gy}, { x: b.x + dirB * 48, y: b.y}, b];
for (var k = 1; k < raw.length; k++) {
var l0 = raw[k - 1], l1 = raw[k];
var steps = Math.max(1, Math.ceil(Math.hypot(l1.x - l0.x, l1.y - l0.y) / 8));
for (var j = (k === 1? 0: 1); j <= steps; j++) pts.push({ x: l0.x + (l1.x - l0.x) * j / steps, y: l0.y + (l1.y - l0.y) * j / steps});
}
}
return pts;
}
function ptsHitRect(pts, r) {
return pts.some(function (p) { return p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h;});
}
function pathYAt(pts, x) {
var best = pts[0], bd = Infinity;
pts.forEach(function (p) { var d = Math.abs(p.x - x); if (d < bd) { bd = d; best = p;} });
return best.y;
}
// 长线与跨行线避让：按最终位置采样连线，压到节点时纵向让位后重约束该层；返回是否仍有冲突
function avoidPasses() {
var nudged = new Set();
for (var pass = 0; pass < 6; pass++) {
var offsNow = rowOffsets().offs;
var conflict = null;
for (var ei = 0; ei < comp.length && !conflict; ei++) {
var s = comp[ei];
var outs = succs.get(s.id);
for (var oi = 0; oi < outs.length && !conflict; oi++) {
var t = byId.get(outs[oi]);
if (!t || !layer.has(t.id)) continue;
var crossRow = rowOfLayer.get(layer.get(t.id)) !== rowOfLayer.get(layer.get(s.id));
if (layer.get(t.id) - layer.get(s.id) < 2 && !crossRow) continue;
var srB = finalRect(s, offsNow), trB = finalRect(t, offsNow);
var pbx1 = Math.min(srB.x, trB.x) - 60, pbx2 = Math.max(srB.x + srB.w, trB.x + trB.w) + 60;
var pby1 = Math.min(srB.y, trB.y) - 60, pby2 = Math.max(srB.y + srB.h, trB.y + trB.h) + 60;
var pts = null;
for (var mi = 0; mi < comp.length; mi++) {
var m = comp[mi];
if (m.id === s.id || m.id === t.id) continue;
var ml = layer.get(m.id);
if (!crossRow && (ml <= layer.get(s.id) || ml >= layer.get(t.id))) continue;
var mr = finalRect(m, offsNow);
var rect = { x: mr.x - P.lineClear, y: mr.y - P.lineClear, w: mr.w + P.lineClear * 2, h: mr.h + P.lineClear * 2};
if (rect.x > pbx2 || rect.x + rect.w < pbx1 || rect.y > pby2 || rect.y + rect.h < pby1) continue;
if (!pts) pts = wirePts(s, t, offsNow);
if (ptsHitRect(pts, rect)) { conflict = { m: m, pts: pts}; break;}
}
}
}
if (!conflict) return nudged;
var m2 = conflict.m;
var mr2 = finalRect(m2, offsNow);
var spanPts = conflict.pts.filter(function (p) { return p.x >= mr2.x && p.x <= mr2.x + mr2.w;});
var lineYMin = spanPts.length? Math.min.apply(null, spanPts.map(function (p) { return p.y;})): pathYAt(conflict.pts, mr2.x + mr2.w / 2);
var lineYMax = spanPts.length? Math.max.apply(null, spanPts.map(function (p) { return p.y;})): lineYMin;
var curFinalC = mr2.y + mr2.h / 2;
var upC = lineYMin - P.lineClear - m2.h / 2 - 4;
var downC = lineYMax + P.lineClear + m2.h / 2 + 4;
var targetFinal = Math.abs(upC - curFinalC) <= Math.abs(downC - curFinalC)? upC: downC;
layers[layer.get(m2.id)].forEach(function (u) { nudged.add(u.id);});
desired.set(m2.id, targetFinal - offsNow[rowOfLayer.get(layer.get(m2.id))]);
comp.forEach(function (u) { if (u.id !== m2.id) desired.set(u.id, center.get(u.id));});
constrainLayer(layers[layer.get(m2.id)], desired);
}
return nudged;
}
function findConflict() {
var offsNow = rowOffsets().offs;
for (var ei = 0; ei < comp.length; ei++) {
var s = comp[ei];
var outs = succs.get(s.id);
for (var oi = 0; oi < outs.length; oi++) {
var t = byId.get(outs[oi]);
if (!t || !layer.has(t.id)) continue;
var crossRow = rowOfLayer.get(layer.get(t.id)) !== rowOfLayer.get(layer.get(s.id));
if (layer.get(t.id) - layer.get(s.id) < 2 && !crossRow) continue;
var srB = finalRect(s, offsNow), trB = finalRect(t, offsNow);
var pbx1 = Math.min(srB.x, trB.x) - 60, pbx2 = Math.max(srB.x + srB.w, trB.x + trB.w) + 60;
var pby1 = Math.min(srB.y, trB.y) - 60, pby2 = Math.max(srB.y + srB.h, trB.y + trB.h) + 60;
var pts = null;
for (var mi = 0; mi < comp.length; mi++) {
var m = comp[mi];
if (m.id === s.id || m.id === t.id) continue;
var ml = layer.get(m.id);
if (!crossRow && (ml <= layer.get(s.id) || ml >= layer.get(t.id))) continue;
var mr = finalRect(m, offsNow);
var rect = { x: mr.x - P.lineClear, y: mr.y - P.lineClear, w: mr.w + P.lineClear * 2, h: mr.h + P.lineClear * 2};
if (rect.x > pbx2 || rect.x + rect.w < pbx1 || rect.y > pby2 || rect.y + rect.h < pby1) continue;
if (!pts) pts = wirePts(s, t, offsNow);
if (ptsHitRect(pts, rect)) return { m: m, pts: pts};
}
}
}
return null;
}
var pinnedNodes = new Set();
var preRound2 = new Map(center);
var round2Cap = centerRange(center) + maxLayerSpread + 1000;
for (var round2 = 0; round2 < 5; round2++) {
relaxCenters(240, pinnedNodes);
if (!findConflict()) break;
avoidPasses().forEach(function (id) { pinnedNodes.add(id);});
if (centerRange(center) > round2Cap) { restoreCenters(preRound2); break; }
}
if (centerRange(center) <= round2Cap && findConflict()) avoidPasses();
if (centerRange(center) > round2Cap) restoreCenters(preRound2);
centerBranchBlocks();
if (centerRange(center) <= round2Cap && findConflict()) avoidPasses();
var roFinal = rowOffsets();
comp.forEach(function (u) { u._ly = center.get(u.id) - u.h / 2 + roFinal.offs[rowOfLayer.get(layer.get(u.id))];});
return roFinal.height;
}
var bandY = P.originY;
compList.forEach(function (comp) {
var h = layoutComponent(comp);
comp.forEach(function (u) { out[u.id] = { x: Math.round(u._lx), y: Math.round(bandY + u._ly)};});
bandY += h + P.compGap;
});
/* batch 25: isolated nodes form a compact 4-column grid block below-left of the main graph, separated by compGap */
if (isolated.length) {
var isoSorted = isolated.slice().sort(function (a, b) { return a.id < b.id? -1: a.id > b.id? 1: 0;});
var isoCols = Math.min(4, isoSorted.length);
var isoColW = [], isoRowH2 = [];
isoSorted.forEach(function (u, i) {
var c = i % isoCols, r = Math.floor(i / isoCols);
isoColW[c] = Math.max(isoColW[c] || 0, u.w);
isoRowH2[r] = Math.max(isoRowH2[r] || 0, u.h);
});
var isoXs = [], isoYs = [], isoAcc = P.originX;
isoColW.forEach(function (w) { isoXs.push(isoAcc); isoAcc += w + P.isoGap; });
isoAcc = bandY;
isoRowH2.forEach(function (h) { isoYs.push(isoAcc); isoAcc += h + P.isoGap; });
isoSorted.forEach(function (u, i) {
out[u.id] = { x: Math.round(isoXs[i % isoCols]), y: Math.round(isoYs[Math.floor(i / isoCols)]) };
});
}
items.forEach(function (u) { delete u._lx; delete u._ly;});
return out;
}

function groupGridLayout(items, edges, anchors) {
/* batch 25: group members re-laid as a compact grid (2x2 style): order by
   internal layer, then external-anchor barycenter, then id; fill row-major
   into ceil(sqrt(n)) columns. Pure function of the graph -> idempotent. */
var out = {};
if (!items.length) return out;
var byId = new Map(items.map(function (u) { return [u.id, u]; }));
var preds = new Map(), succs = new Map();
items.forEach(function (u) { preds.set(u.id, []); succs.set(u.id, []); });
(edges || []).forEach(function (e) {
if (!byId.has(e.source) || !byId.has(e.target) || e.source === e.target) return;
preds.get(e.target).push(e.source); succs.get(e.source).push(e.target);
});
var layer = new Map();
var indeg = new Map(items.map(function (u) { return [u.id, preds.get(u.id).length]; }));
var queue = items.filter(function (u) { return !preds.get(u.id).length; }).map(function (u) { return u.id; });
queue.forEach(function (id) { layer.set(id, 0); });
while (queue.length) {
var cur = queue.shift();
succs.get(cur).forEach(function (nx) {
layer.set(nx, Math.max(layer.has(nx)? layer.get(nx): 0, layer.get(cur) + 1));
indeg.set(nx, indeg.get(nx) - 1);
if (indeg.get(nx) === 0) queue.push(nx);
});
}
var maxL = layer.size? Math.max.apply(null, Array.from(layer.values())): -1;
items.forEach(function (u) { if (!layer.has(u.id)) { maxL += 1; layer.set(u.id, maxL); } });
function anchorScore(id) {
var a = (anchors || {})[id];
if (!a) return 0;
var offs = (a.predOff || []).concat(a.succOff || []);
if (!offs.length) return 0;
return offs.reduce(function (s, v) { return s + v; }, 0) / offs.length;
}
var ordered = items.slice().sort(function (a, b) {
return (layer.get(a.id) - layer.get(b.id)) || (anchorScore(a.id) - anchorScore(b.id)) || (a.id < b.id? -1: a.id > b.id? 1: 0);
});
var cols = Math.ceil(Math.sqrt(ordered.length));
var gap = 24;
var colW = [], rowH = [];
ordered.forEach(function (u, i) {
var c = i % cols, r = Math.floor(i / cols);
colW[c] = Math.max(colW[c] || 0, u.w);
rowH[r] = Math.max(rowH[r] || 0, u.h);
});
var xs = [], ys = [], acc = 0;
colW.forEach(function (w) { xs.push(acc); acc += w + gap; });
acc = 0;
rowH.forEach(function (h) { ys.push(acc); acc += h + gap; });
ordered.forEach(function (u, i) {
out[u.id] = { x: Math.round(xs[i % cols]), y: Math.round(ys[Math.floor(i / cols)]) };
});
return out;
}
function autoLayoutCanvas(canvas) {
  const nodes = canvas.nodes || [];
  if (!nodes.length) return 0;
  const edges = canvas.edges || [];
  const groups = (canvas.groups || []).filter((g) => (g.memberIds || []).length >= 2);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const memberGroup = {};
  groups.forEach((g) => (g.memberIds || []).forEach((id) => { if (byId.has(id)) memberGroup[id] = g.id; }));
  function sizeOf(n) {
    const s = n.size || NODE_DEFAULT_SIZE[n.nodeType] || { width: 300, height: 200 };
    return { w: s.width, h: s.height + 24 };
  }
  // stress batch (demo sync): node-level layered layout (members interleaved
  // per layer, cluster-contiguous), then group compaction with external
  // anchors; foreign nodes step aside with minimal deterministic displacement.
  // Every phase is a deterministic function of the graph, so tidy is idempotent.
  const items = nodes.map((n) => {
    const sz = sizeOf(n);
    return { id: n.id, kind: n.nodeType, w: sz.w, h: sz.h, x: n.position.x, y: n.position.y };
  });
  const pos = layeredLayout(items, edges, { cluster: memberGroup });
  function rectAt(id, p) {
    const sz = sizeOf(byId.get(id));
    return { id, x: p.x, y: p.y, w: sz.w, h: sz.h };
  }
  function centerYOf(id, p) { const r = rectAt(id, p); return r.y + r.h / 2; }
  const placedBlocks = [];
  const finalPos = {};
  nodes.forEach((n) => { finalPos[n.id] = pos[n.id] || { x: n.position.x, y: n.position.y }; });
  const sortedGroups = groups.slice().sort((a, b) => (a.id < b.id ? -1 : 1));
  sortedGroups.forEach((g) => {
    const members = (g.memberIds || []).filter((id) => byId.has(id)).map((id) => byId.get(id));
    if (members.length < 2) return;
    const ids = {};
    members.forEach((n) => { ids[n.id] = true; });
    let centroidY = 0, centroidX = 0;
    members.forEach((n) => {
      const r = rectAt(n.id, pos[n.id]);
      centroidX += r.x + r.w / 2; centroidY += r.y + r.h / 2;
    });
    centroidX /= members.length; centroidY /= members.length;
    const anchors = {};
    edges.forEach((e) => {
      if (ids[e.source] && !ids[e.target] && pos[e.target]) {
        if (!anchors[e.source]) anchors[e.source] = { predOff: [], succOff: [] };
        anchors[e.source].succOff.push(centerYOf(e.target, pos[e.target]) - centroidY);
      }
      if (ids[e.target] && !ids[e.source] && pos[e.source]) {
        if (!anchors[e.target]) anchors[e.target] = { predOff: [], succOff: [] };
        anchors[e.target].predOff.push(centerYOf(e.source, pos[e.source]) - centroidY);
      }
    });
    const internal = edges.filter((e) => ids[e.source] && ids[e.target]);
    const mItems = members.map((n) => {
      const sz = sizeOf(n);
      return { id: n.id, kind: n.nodeType, w: sz.w, h: sz.h, x: pos[n.id].x, y: pos[n.id].y };
    });
    const lp = groupGridLayout(mItems, internal, anchors); // batch 25: compact grid interior
    let minX = 1e18, minY = 1e18, maxX = -1e18, maxY = -1e18;
    members.forEach((n) => {
      const r = rectAt(n.id, lp[n.id]);
      minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
    });
    const p = clampNum(g.pad, 8, 160, 18);
    const frame = {
      x: Math.round(minX - p), y: Math.round(minY - p - 20),
      width: Math.round((maxX - minX) + p * 2), height: Math.round((maxY - minY) + p * 2 + 20),
    };
    const block = { gid: g.id, x: Math.round(centroidX - frame.width / 2), y: Math.round(centroidY - frame.height / 2), w: frame.width, h: frame.height };
    if (block.w < 1500) block.x = Math.max(0, Math.min(block.x, 1500 - block.w));
    else block.x = Math.max(0, block.x);
    let guard = 0;
    while (guard++ < 40) {
      let hit = null;
      for (let bi = 0; bi < placedBlocks.length; bi++) {
        const b = placedBlocks[bi];
        if (block.x < b.x + b.w + 8 && b.x < block.x + block.w + 8 && block.y < b.y + b.h + 8 && b.y < block.y + block.h + 8) { hit = b; break; }
      }
      if (!hit) break;
      block.y = hit.y + hit.h + 8;
    }
    placedBlocks.push(block);
    const dx = block.x - frame.x, dy = block.y - frame.y;
    members.forEach((n) => { finalPos[n.id] = { x: Math.round(lp[n.id].x + dx), y: Math.round(lp[n.id].y + dy) }; });
  });
  function overlapsBlock(r, b) {
    return r.x < b.x + b.w + 4 && b.x < r.x + r.w + 4 && r.y < b.y + b.h + 4 && b.y < r.y + r.h + 4;
  }
  function rectFree(r, selfId) {
    for (let bi = 0; bi < placedBlocks.length; bi++) if (overlapsBlock(r, placedBlocks[bi])) return false;
    for (let ni = 0; ni < nodes.length; ni++) {
      const n = nodes[ni];
      if (n.id === selfId || memberGroup[n.id]) continue;
      const o = rectAt(n.id, finalPos[n.id]);
      if (r.x < o.x + o.w + 4 && o.x < r.x + r.w + 4 && r.y < o.y + o.h + 4 && o.y < r.y + r.h + 4) return false;
    }
    return true;
  }
  const foreign = nodes.filter((n) => !memberGroup[n.id]).sort((a, b) => (a.id < b.id ? -1 : 1));
  foreign.forEach((n) => {
    const r = rectAt(n.id, finalPos[n.id]);
    let blocking = null;
    for (let bi = 0; bi < placedBlocks.length; bi++) if (overlapsBlock(r, placedBlocks[bi])) { blocking = placedBlocks[bi]; break; }
    if (!blocking) return;
    const candidates = [
      { x: r.x, y: blocking.y + blocking.h + 8 },
      { x: r.x, y: blocking.y - r.h - 8 },
      { x: blocking.x - r.w - 8, y: r.y },
      { x: blocking.x + blocking.w + 8, y: r.y },
    ];
    let placed = false;
    for (let ci = 0; ci < candidates.length && !placed; ci++) {
      const cand = { id: n.id, x: candidates[ci].x, y: candidates[ci].y, w: r.w, h: r.h };
      if (cand.x < 0 || cand.x + cand.w > 1500) continue;
      if (rectFree(cand, n.id)) { finalPos[n.id] = { x: cand.x, y: cand.y }; placed = true; }
    }
    const scanCols = [r.x, 0, 1500 - r.w];
    for (let colI = 0; colI < scanCols.length && !placed; colI++) {
      const sx = Math.max(0, Math.min(scanCols[colI], 1500 - r.w));
      for (let step = 0; step < 90 && !placed; step++) {
        const cand2 = { id: n.id, x: sx, y: blocking.y + blocking.h + 8 + step * 60, w: r.w, h: r.h };
        if (rectFree(cand2, n.id)) { finalPos[n.id] = { x: cand2.x, y: cand2.y }; placed = true; }
      }
    }
  });
  nodes.forEach((n) => { if (finalPos[n.id]) n.position = { x: finalPos[n.id].x, y: finalPos[n.id].y }; });
  sortedGroups.forEach((g) => { g.frame = groupFrameFromMembers(canvas, g.memberIds, g.pad); });
  return nodes.length;
}

function plannerApiConfig(planner, env) {
  const e = env || process.env;
  let baseUrl = (planner.baseUrl || '').replace(/\/$/, '');
  if (!baseUrl && planner.id === 'muse-api') baseUrl = (e.MUSE_API_BASE || '').replace(/\/$/, '');
  let model = planner.model || '';
  if (planner.id === 'muse-api' && e.MUSE_API_MODEL) model = e.MUSE_API_MODEL;
  const credentialRef = planner.credentialRef || '';
  return { baseUrl, model, credentialRef, key: credentialRef ? (e[credentialRef] || '') : '' };
}

// 通用 api 大脑规划：POST {baseUrl}/chat/completions（OpenAI 兼容），只出文本规划，不走生成
async function apiPlannerChat(planner, promptText, opts) {
  const cfg = plannerApiConfig(planner, (opts && opts.env) || process.env);
  if (!cfg.baseUrl) throw new ProviderError('未配置 baseUrl', 0, 'auth');
  if (!cfg.key) throw new ProviderError('未配置密钥：请在服务端环境变量设置 ' + (cfg.credentialRef || '（未填 credentialRef）') + ' 后重试', 0, 'auth');
  return chatCompletion({
    fetchImpl: (opts && opts.fetchImpl) || fetch, provider: 'openai',
    baseUrl: cfg.baseUrl, modelName: cfg.model,
    apiKey: cfg.key, prompt: promptText,
  });
}

// 兼容旧入口：DeepSeek 大脑即普通 api 项，走通用调用
async function plannerChat(store, promptText, opts) {
  const settings = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
  const planner = findPlanner(settings, 'deepseek')
    || presetPlanners((opts && opts.env) || process.env).find((p) => p.id === 'deepseek');
  return apiPlannerChat(planner, promptText, opts);
}

// 兼容旧入口：Muse 账号 API 大脑走通用调用
async function museApiChat(promptText, opts) {
  const env = (opts && opts.env) || process.env;
  const planner = presetPlanners(env).find((p) => p.id === 'muse-api');
  return apiPlannerChat(planner, promptText, opts);
}

function publicWish(wish) {
  const out = Object.assign({}, wish);
  out.hasSnapshot = !!wish.snapshot;
  delete out.snapshot;
  return out;
}

function updateWish(store, wishId, patch) {
  const data = store.load('jobs', seedJobs());
  const wish = data.wishes.find((w) => w.id === wishId);
  if (!wish) return null;
  Object.assign(wish, patch, { updatedAt: nowIso() });
  store.save('jobs', data);
  return wish;
}

// 大脑回话：ack=接单回话，progress=每轮进展，ask=卡住提问，summary=做完总结。回话由大脑模型自己写，缺失时用事实兜底文案
function appendWishReply(store, wishId, kind, text, plannerLabel) {
  const clean = asStr(text, 1000).trim();
  if (!clean) return null;
  const data = store.load('jobs', seedJobs());
  const wish = data.wishes.find((w) => w.id === wishId);
  if (!wish) return null;
  const entry = { kind, text: clean, planner: plannerLabel || wish.plannerUsed || '', at: nowIso() };
  wish.replies = (wish.replies || []).concat([entry]);
  wish.updatedAt = nowIso();
  store.save('jobs', data);
  appendBrainMessage(store, wish.projectId, { role: 'brain', kind: entry.kind, text: entry.text, planner: entry.planner, wishId: wish.id });
  return wish;
}

function fallbackAckReply(actions) {
  const gens = (actions || []).filter((a) => a.type === 'triggerGeneration').length;
  const creates = (actions || []).filter((a) => a.type === 'createNode').length;
  const proj = (actions || []).find((a) => a.type === 'createProject');
  const parts = ['听懂了。'];
  if (proj) parts.push('我先新建项目「' + (proj.name || proj.title || '新项目') + '」，');
  if (creates) parts.push('建 ' + creates + ' 个节点');
  if (gens) parts.push('，生成 ' + gens + ' 次（按实际产物张数记额度）');
  else parts.push('，这次不触发真实生成、不花生成额度');
  return parts.join('') + '。';
}

function fallbackProgressReply(round, generatedCount, failedCount, qaText) {
  return '第 ' + round + ' 轮做完了：生成成功 ' + generatedCount + ' 个、失败 ' + failedCount + ' 个。' + (qaText ? qaText + '。' : '') + '我看下画布现状再决定下一步。';
}

function fallbackSummaryReply(wish) {
  const results = wish.results || [];
  const okCount = results.filter((r) => r.outcome === 'success' && r.actionType !== 'qa').length;
  const failCount = results.filter((r) => r.outcome === 'failed' && r.actionType !== 'qa').length;
  const qa = results.filter((r) => r.actionType === 'qa');
  const qaText = qa.length ? '验收：' + qa.map((r) => r.outcome === 'success' ? '粗检未发现明显问题' : r.outcome === 'skipped' ? '跳过' : '不过').join('、') + '。' : '';
  return '做完了：成功 ' + okCount + ' 个动作' + (failCount ? '，失败 ' + failCount + ' 个（详见动作日志）' : '') + '。' + qaText + (failCount ? '还剩失败项没处理，你说一声我接着弄。' : '没有剩下的了。');
}

// 大脑会话：按项目存消息流（用户↔大脑），打开页面能看历史；许愿的回话同步进会话流
function seedBrain() { return { sessions: {} }; }
function appendBrainMessage(store, projectId, msg) {
  const pid = resolveProjectId(store, projectId);
  const data = store.load('brain', seedBrain());
  data.sessions = data.sessions || {};
  const list = data.sessions[pid] || (data.sessions[pid] = []);
  const entry = Object.assign({ id: 'm_' + Date.now().toString(36) + '_' + randSuffix(), at: nowIso() }, msg);
  list.push(entry);
  if (list.length > 500) data.sessions[pid] = list.slice(-500);
  store.save('brain', data);
  return entry;
}
function brainSessionOf(store, projectId) {
  let pid;
  try { pid = resolveProjectId(store, projectId); } catch (e) { return { projectId: projectId || null, messages: [], wishes: [] }; }
  const data = store.load('brain', seedBrain());
  const messages = (data.sessions && data.sessions[pid]) || [];
  const wishIds = new Set(messages.map((m) => m.wishId).filter(Boolean));
  const wishes = store.load('jobs', seedJobs()).wishes
    .filter((w) => w.projectId === pid || wishIds.has(w.id))
    .map((w) => publicWish(w));
  return { projectId: pid, messages, wishes };
}

function createWish(store, text, mode, projectId, clientMsgId) {
  const settings = store.load('models', seedModels()).agentSettings;
  const data = store.load('jobs', seedJobs());
  // 前端网络重试去重：同一 clientMsgId 只建一条许愿
  if (clientMsgId) {
    const dup = data.wishes.find((w) => w.clientMsgId === clientMsgId);
    if (dup) { dup._dup = true; return dup; }
  }
  const wish = {
    id: nextId(data, 'w'), text: asStr(text, 4000), clientMsgId: clientMsgId || null,
    projectId: resolveProjectId(store, projectId),
    mode: mode === 'auto' || mode === 'confirm' ? mode : settings.defaultMode,
    status: 'thinking', plan: [], results: [], replies: [], error: null, question: null, userAnswers: [],
    plannerUsed: null, plannerLog: [], plannerStage: null, planDeadline: null,
    snapshot: null, stopRequested: false, undoneAt: null,
    createdAt: nowIso(), updatedAt: nowIso(),
  };
  data.wishes.push(wish);
  store.save('jobs', data);
  appendBrainMessage(store, wish.projectId, { role: 'user', text: wish.text, wishId: wish.id });
  return wish;
}

// 规划日志：哪个大脑接的单、是否兜底切换，都记在这里（前端许愿卡展示）；planner 存 id、label 存显示名
function plannerLog(store, wishId, planner, event, detail, nowMs) {
  const data = store.load('jobs', seedJobs());
  const wish = data.wishes.find((w) => w.id === wishId);
  if (!wish) return null;
  wish.plannerLog = wish.plannerLog || [];
  wish.plannerLog.push({ at: nowIso(nowMs), planner: plannerIdOf(planner), label: plannerLabelOf(planner), event, detail: detail || '' });
  wish.updatedAt = nowIso(nowMs);
  store.save('jobs', data);
  return wish;
}

function wishPlanningPrompt(store, wish) {
  const canvas = loadCanvasOf(store, wish.projectId);
  const settings = store.load('models', seedModels()).agentSettings;
  const accounts = store.load('accounts', seedAccounts()).accounts;
  const models = store.load('models', seedModels()).models;
  return buildPlanningPrompt(canvas, wish.text, settings, accounts, models, loadProjects(store).projects, wish.projectId);
}

// 项目路由兜底：大脑没发项目动作时，按许愿原文确定性补上（新建意图必建、点名已有项目必切），不靠模型自觉
function ensureProjectRouting(store, wish, actions) {
  if ((actions || []).some((a) => a.type === 'createProject' || a.type === 'switchProject')) return actions;
  const text = String((wish && wish.text) || '');
  if (/新建(一个)?(项目|画布)|新开(一个)?(项目|画布)|另建|另开一个|新项目|新画布/.test(text)) {
    const m = text.match(/(?:叫|名为|名叫)[「"“]?([^」"”，。；,：:\s]{1,20})/);
    let name = m ? m[1].trim() : '';
    if (!name) {
      name = text.replace(/^(请)?(帮我)?(新建|新开|另建|另开)(一个)?(项目|画布)?[：:，,]?\s*/, '').split(/[，。；,]/)[0].slice(0, 12).trim() || '新项目';
    }
    return [{ type: 'createProject', name, description: '新建项目「' + name + '」' }].concat(actions || []);
  }
  const projects = loadProjects(store).projects || [];
  const hit = projects
    .filter((p) => p.id !== wish.projectId && p.name && p.name.length >= 2 && text.includes(p.name))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (hit) return [{ type: 'switchProject', projectId: hit.id, description: '切换到项目「' + hit.name + '」' }].concat(actions || []);
  return actions;
}

// 分镜口径（用户定）：只说分镜/拆镜时只分好镜，不触发图片/视频/合成/音频生成；明确说生成/成片才生成
function stripStoryboardGeneration(wish, actions, canvas) {
  const text = String((wish && wish.text) || '');
  const storyboardOnly = /分镜|拆镜|镜头表|分镜表/.test(text) && !/生成|出图|出视频|出片|成片|做视频|生图|生视频|做成|拍成|转视频|转成视频|拍视频/.test(text);
  if (!storyboardOnly) return { actions, dropped: [] };
  const refType = new Map();
  for (const a of actions || []) if (a.type === 'createNode' && a.ref) refType.set(a.ref, a.nodeType);
  const existingType = new Map(((canvas && canvas.nodes) || []).map((n) => [n.id, n.nodeType]));
  const mediaTypes = ['image', 'video', 'compose', 'audio'];
  const dropped = [];
  const kept = (actions || []).filter((a) => {
    if (a.type !== 'triggerGeneration') return true;
    const t = a.nodeRef ? refType.get(a.nodeRef) : (a.nodeId ? existingType.get(a.nodeId) : null);
    if (t && mediaTypes.includes(t)) {
      dropped.push({ index: -1, type: 'triggerGeneration', reason: '分镜只拆镜不生成，已去掉' + t + '生成动作（用户明确说生成时再动）' });
      return false;
    }
    return true;
  });
  return { actions: kept, dropped };
}

// 接受一份规划（所有大脑共用）：校验 -> 记 plannerUsed（大脑 label）-> confirm 等确认 / auto 待执行
function acceptPlan(store, wishId, rawActions, planner, opts, brainReply) {
  const wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  if (!wish) return null;
  const canvas = loadCanvasOf(store, wish.projectId);
  const validated = validatePlan(rawActions, canvas);
  const stripped = stripStoryboardGeneration(wish, validated.actions, canvas);
  const actions = ensureProjectRouting(store, wish, stripped.actions);
  const dropped = validated.dropped.concat(stripped.dropped);
  const results = dropped.map((d) => ({
    actionType: d.type, targetNodeId: null, outcome: 'skipped',
    reason: '规划校验丢弃：' + d.reason, description: '',
  }));
  const plannerId = plannerIdOf(planner);
  const plannerLabel = plannerLabelOf(planner);
  plannerLog(store, wishId, planner, 'planned', '由' + plannerLabel + '规划，共 ' + actions.length + ' 个动作' + (dropped.length ? '，校验丢弃 ' + dropped.length + ' 个' : ''), opts && opts.nowMs);
  appendWishReply(store, wishId, 'ack', (brainReply || '').trim() || fallbackAckReply(actions), plannerLabel);
  if (wish.stopRequested) {
    return { wish: updateWish(store, wishId, { status: 'stopped', plan: actions, results, plannerUsed: plannerLabel, plannerStage: plannerId, planDeadline: null }), execute: false };
  }
  updateWish(store, wishId, { plan: actions, results, error: null, plannerUsed: plannerLabel, plannerStage: plannerId, planDeadline: null });
  if (wish.mode === 'confirm') {
    return { wish: updateWish(store, wishId, { status: 'awaitingConfirm' }), execute: false };
  }
  return { wish: store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId), execute: true };
}

// 试一个大脑：done=true 表示已规划/已进入等待，不再往下试；done=false 表示失败或跳过，继续下一个
async function tryPlanner(store, wishId, planner, opts) {
  const o = opts || {};
  const nowMs = o.nowMs === undefined ? Date.now() : o.nowMs;
  const wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  if (!wish) return { done: true, wish: null };
  if (wish.stopRequested) return { done: true, wish: updateWish(store, wishId, { status: 'stopped', planDeadline: null }) };
  // 兼容旧调用：传 id 字符串时从设置/预置里解析成大脑项
  let p = planner;
  if (typeof p === 'string') {
    const s = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
    p = findPlanner(s, p) || presetPlanners(o.env || process.env).find((x) => x.id === p) || { id: p, kind: p === 'muse-bridge' ? 'bridge' : 'api', label: PLANNER_LABELS[p] || p, baseUrl: '', model: '', credentialRef: '', enabled: true };
  }
  const label = plannerLabelOf(p);

  if (p.kind === 'bridge') {
    const settings = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
    const timeoutSec = settings.bridgeTimeoutSec || 120;
    const deadline = nowIso(nowMs + timeoutSec * 1000);
    plannerLog(store, wishId, p, 'awaiting', '等待 ' + label + ' 接单规划（' + timeoutSec + ' 秒内未接单自动切换下一个大脑）', nowMs);
    const w = updateWish(store, wishId, { status: 'awaitingPlan', plannerStage: p.id, planDeadline: deadline });
    return { done: true, wish: w };
  }

  // api 大脑：未配 baseUrl 或密钥则跳过记日志；HTTP 错误/解析失败记原因切下一个
  const cfg = plannerApiConfig(p, o.env || process.env);
  if (!cfg.baseUrl || !cfg.key) {
    const why = !cfg.baseUrl ? '未配置 baseUrl' : '未配置密钥环境变量 ' + (cfg.credentialRef || '（未填 credentialRef）');
    plannerLog(store, wishId, p, 'skipped', label + ' ' + why + '，跳过', nowMs);
    return { done: false, reason: why };
  }
  try {
    const reply = await apiPlannerChat(p, wishPlanningPrompt(store, wish), o);
    const parsedPlan = parsePlanReply(reply);
    const accepted = acceptPlan(store, wishId, parsedPlan.actions, p, o, parsedPlan.reply);
    if (accepted.execute) return { done: true, wish: await executeWish(store, wishId, o) };
    return { done: true, wish: accepted.wish };
  } catch (e) {
    plannerLog(store, wishId, p, 'failed', label + ' 规划失败：' + e.message, nowMs);
    return { done: false, reason: e.message };
  }
}

async function runPlannerChain(store, wishId, planners, opts) {
  const list = planners || [];
  if (!list.length) {
    return updateWish(store, wishId, { status: 'failed', planDeadline: null, error: '没有启用的许愿大脑，请在设置里启用至少一个大脑' });
  }
  const reasons = [];
  for (const planner of list) {
    const r = await tryPlanner(store, wishId, planner, opts);
    if (r.done) return r.wish;
    reasons.push(plannerLabelOf(planner) + '：' + r.reason);
  }
  return updateWish(store, wishId, { status: 'failed', planDeadline: null, error: '所有大脑都失败了（' + reasons.join('；') + '）' });
}

async function planWish(store, wishId, opts) {
  const wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  if (!wish) return null;
  const settings = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
  return runPlannerChain(store, wishId, enabledPlanners(settings), opts);
}

// 直连桥超时：切到大脑列表里该桥后面的 enabled 大脑继续
async function advanceAfterBridgeTimeout(store, wishId, opts) {
  const o = opts || {};
  const wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  if (!wish || wish.status !== 'awaitingPlan') return wish || null;
  const settings = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
  const enabled = enabledPlanners(settings);
  const stageId = wish.plannerStage || 'muse-bridge';
  const idx = enabled.findIndex((p) => p.id === stageId);
  const rest = idx >= 0 ? enabled.slice(idx + 1) : enabled.filter((p) => p.kind !== 'bridge');
  const stagePlanner = findPlanner(settings, stageId) || { id: stageId, kind: 'bridge', label: PLANNER_LABELS[stageId] || stageId };
  plannerLog(store, wishId, stagePlanner, 'timeout', plannerLabelOf(stagePlanner) + ' 未在时限内接单，已切换到' + (rest.length ? rest.map((p) => p.label).join(' / ') : '（无后续大脑）'), o.nowMs);
  updateWish(store, wishId, { status: 'thinking', planDeadline: null });
  if (!rest.length) {
    return updateWish(store, wishId, { status: 'failed', error: plannerLabelOf(stagePlanner) + ' 未在时限内接单，且没有配置后续大脑' });
  }
  return runPlannerChain(store, wishId, rest, o);
}

// 定时/惰性检查：awaitingPlan 超过 deadline 的许愿自动兜底
async function checkBridgeTimeouts(store, opts) {
  const o = opts || {};
  const nowMs = o.nowMs === undefined ? Date.now() : o.nowMs;
  const data = store.load('jobs', seedJobs());
  const overdue = data.wishes.filter((w) => w.status === 'awaitingPlan' && w.planDeadline && Date.parse(w.planDeadline) <= nowMs);
  for (const w of overdue) {
    await advanceAfterBridgeTimeout(store, w.id, o);
  }
  return overdue.length;
}

// Muse 本人经直连桥提交规划（plannerUsed 记当前等待阶段的大脑 label）
async function submitBridgePlan(store, wishId, rawActions, opts) {
  const wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  if (!wish) throw new ProviderError('许愿不存在', 404, 'provider');
  if (wish.status !== 'awaitingPlan') throw new ProviderError('这次许愿不在等待 Muse 规划状态（当前：' + wish.status + '）', 400, 'provider');
  const settings = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
  const stageId = wish.plannerStage || 'muse-bridge';
  const planner = findPlanner(settings, stageId) || { id: stageId, kind: 'bridge', label: PLANNER_LABELS[stageId] || stageId };
  const accepted = acceptPlan(store, wishId, rawActions, planner, opts);
  if (accepted.execute) return executeWish(store, wishId, opts);
  return accepted.wish;
}

function failBridgeWish(store, wishId, reason, opts) {
  const wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  if (!wish) throw new ProviderError('许愿不存在', 404, 'provider');
  // 状态守卫：只有还在等规划的许愿能被桥报失败，已完成/执行中的不能翻成失败
  if (!['awaitingPlan', 'thinking', 'planning'].includes(wish.status)) {
    throw new ProviderError('许愿当前状态为 ' + wish.status + '，不能再标记规划失败', 409, 'provider');
  }
  const settings = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
  const stageId = wish.plannerStage || 'muse-bridge';
  const planner = findPlanner(settings, stageId) || { id: stageId, kind: 'bridge', label: PLANNER_LABELS[stageId] || stageId };
  plannerLog(store, wishId, planner, 'failed', plannerLabelOf(planner) + ' 报告规划失败：' + asStr(reason, 1000), opts && opts.nowMs);
  return updateWish(store, wishId, { status: 'failed', planDeadline: null, error: plannerLabelOf(planner) + ' 规划失败：' + asStr(reason, 1000) });
}

// 聊天直达：Muse 在聊天里被口头指挥时直接带 plan 建许愿
async function createWishFromPlan(store, text, mode, rawActions, opts) {
  const wish = createWish(store, text || '（聊天直达）', mode, opts && opts.projectId);
  plannerLog(store, wish.id, 'muse-chat', 'direct', '由 Muse 在聊天里直接下达规划', opts && opts.nowMs);
  const accepted = acceptPlan(store, wish.id, rawActions, 'muse-chat', opts);
  if (accepted.execute) return executeWish(store, wish.id, opts);
  return accepted.wish;
}

// 直连桥 pending 上下文：Muse 读完就能出规划（不含任何密钥）
function buildPendingContext(store, wish) {
  const canvas = loadCanvasOf(store, wish.projectId);
  const settings = store.load('models', seedModels()).agentSettings;
  const accounts = store.load('accounts', seedAccounts()).accounts;
  const models = store.load('models', seedModels()).models;
  return {
    wish: { id: wish.id, text: wish.text, mode: wish.mode, projectId: wish.projectId || null, createdAt: wish.createdAt, planDeadline: wish.planDeadline },
    canvas: {
      nodes: (canvas.nodes || []).map((n) => ({ id: n.id, nodeType: n.nodeType, title: n.title, prompt: n.prompt, position: n.position, status: n.status })),
      edges: (canvas.edges || []).map((e) => ({ id: e.id, source: e.source, target: e.target })),
    },
    accounts: accounts.map((a) => ({ id: a.id, platform: a.platform, name: a.name, enabled: a.enabled, region: a.region, quotaRemaining: a.quotaRemaining })),
    models: models.filter((m) => m.enabled).map((m) => ({ id: m.id, provider: m.provider, displayName: m.displayName, modelName: m.modelName })),
    settings: { defaultMode: settings.defaultMode, defaultFrameCount: settings.defaultFrameCount, systemPrompt: settings.systemPrompt, planners: enabledPlanners(sanitizeAgentSettings(null, settings)).map((p) => ({ id: p.id, kind: p.kind, label: p.label })) },
    actionVocabulary: ACTION_VOCABULARY,
    planningPrompt: buildPlanningPrompt(canvas, wish.text, settings, accounts, models, loadProjects(store).projects, wish.projectId),
  };
}

// 单轮执行：项目路由 -> 结构动作 -> 拓扑生成。循环驱动在 executeWish 里多轮调用本函数
async function executeWishRound(store, wishId, actions, opts) {
  const wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  if (!wish) return null;
  let pid = resolveProjectId(store, wish.projectId);
  // 大脑自主选项目：计划里的 createProject/switchProject 先行，后续动作落到目标项目
  const projectResults = [];
  for (const action of actions || []) {
    if (action.type === 'createProject') {
      const data = loadProjects(store);
      const now = nowIso();
      const project = { id: nextId(data, 'p'), name: asStr(action.name, 100).trim() || ('未命名项目 ' + (data.projects.length + 1)), createdAt: now, updatedAt: now, cover: null };
      data.projects.push(project);
      store.save('projects', data);
      store.save('canvas:' + project.id, emptyCanvas());
      pid = project.id;
      projectResults.push({ actionType: 'createProject', targetNodeId: null, outcome: 'success', reason: '', description: '新建项目「' + project.name + '」' });
    } else if (action.type === 'switchProject') {
      const data = loadProjects(store);
      const target = data.projects.find((p) => p.id === action.projectId);
      if (target) { pid = target.id; projectResults.push({ actionType: 'switchProject', targetNodeId: null, outcome: 'success', reason: '', description: '切换到项目「' + target.name + '」' }); }
      else projectResults.push({ actionType: 'switchProject', targetNodeId: null, outcome: 'skipped', reason: '目标项目不存在', description: '' });
    }
  }
  if (pid !== wish.projectId) updateWish(store, wishId, { projectId: pid });
  const canvasBefore = loadCanvasOf(store, pid);
  // 快照只在第一轮存（撤销回到许愿开始前），后续轮次不覆盖
  updateWish(store, wishId, wish.snapshot
    ? { status: 'executing', error: null }
    : { status: 'executing', snapshot: JSON.parse(JSON.stringify(canvasBefore)), error: null });

  const canvas = loadCanvasOf(store, pid);
  const results = (store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId).results || []).slice().concat(projectResults);
  const refMap = {};
  let autoIndex = 0;
  const baseX = canvas.nodes.reduce((mx, n) => Math.max(mx, n.position.x + n.size.width), 0) + 80;
  const autoPos = () => {
    const i = autoIndex++;
    return { x: baseX + (i % 2) * 380, y: 80 + Math.floor(i / 2) * 300 };
  };
  const resolveId = (a) => a.nodeId || (a.nodeRef ? refMap[a.nodeRef] : null);
  const pushResult = (actionType, targetNodeId, outcome, reason, description) => {
    results.push({ actionType, targetNodeId: targetNodeId || null, outcome, reason: reason || '', description: description || '' });
  };

  // 结构动作先行（autoLayout 延后到结构动作全部完成后再排，覆盖最终节点集）
  let wantAutoLayout = false;
  for (const action of actions || []) {
    if (action.type === 'triggerGeneration') continue;
    if (action.type === 'autoLayout') { wantAutoLayout = true; continue; }
    try {
      if (action.type === 'createNode') {
        const content = {};
        if (action.nodeType === 'storyboard' && action.storyboard) Object.assign(content, action.storyboard);
        if (action.nodeType === 'account') content.accountId = action.accountId || '';
        if (action.nodeType === 'model') content.modelId = action.modelId || '';
        if (action.nodeType === 'video') content.platform = action.platform || 'dola';
        if (action.nodeType === 'image') content.platform = action.platform || 'dola';
        if (action.nodeType === 'audio') { content.platform = action.platform || 'zhipu'; if (action.voice) content.voice = action.voice; }
        if (action.nodeType === 'compose') content.segmentOrder = (action.segmentOrder || []).map((x) => refMap[x] || x);
        if (action.nodeType === 'compress') content.compressionLevel = 'standard';
        content.promptOrigin = 'wish'; // 大脑写的提示词（生成时可润色但不许新增主体）；用户手改后由画布保存翻回 user
        if (action.accountId && action.nodeType !== 'account') content.pinnedAccountId = action.accountId;
        // 许愿大脑的 prompt 清洗：去掉元前缀与末尾拼的比例数字，比例改走 ratio 字段（大脑常写 9:16 又拼 , 4:3 打架）
        let wishPrompt = String(action.prompt || '');
        let wishRatio = NODE_RATIOS.includes(action.ratio) ? action.ratio : null;
        if (action.nodeType === 'image' || action.nodeType === 'video') {
          wishPrompt = wishPrompt.replace(/^\s*(generate\s+image|generate\s+video|生成图片|生成视频)\s*[:：]\s*/i, '');
          const tailRatio = wishPrompt.match(/[,，]\s*(16:9|9:16|1:1|4:3|3:4)\s*$/);
          if (tailRatio) { if (!wishRatio) wishRatio = tailRatio[1]; wishPrompt = wishPrompt.slice(0, tailRatio.index).trim(); }
          const innerRatio = wishPrompt.match(/\b(16:9|9:16|1:1|4:3|3:4)\b/);
          if (innerRatio) wishRatio = innerRatio[1];
        }
        const node = sanitizeNode({
          id: 'tmp_wish', nodeType: action.nodeType, title: action.title,
          prompt: wishPrompt, position: action.position || autoPos(),
          ratio: wishRatio, durationSec: Number.isFinite(action.durationSeconds) ? action.durationSeconds : null,
          content, status: 'idle', result: null, error: null,
        }, canvas, {}, new Set(canvas.nodes.map((n) => n.id)));
        canvas.nodes.push(node);
        if (action.ref) refMap[action.ref] = node.id;
        pushResult('createNode', node.id, 'success', '', action.description);
      } else if (action.type === 'setNodeTitle' || action.type === 'setNodePrompt') {
        const id = resolveId(action);
        const node = id ? findNode(canvas, id) : null;
        if (!node) { pushResult(action.type, null, 'skipped', '目标节点不存在', action.description); continue; }
        if (action.type === 'setNodeTitle') node.title = action.title;
        else { node.prompt = action.prompt; const nc = parseContent(node); nc.promptOrigin = 'wish'; node.content = serializeContent(nc); }
        pushResult(action.type, id, 'success', '', action.description);
      } else if (action.type === 'connectNodes') {
        const source = action.sourceId || (action.sourceRef ? refMap[action.sourceRef] : null);
        const target = action.targetId || (action.targetRef ? refMap[action.targetRef] : null);
        if (!source || !target || !findNode(canvas, source) || !findNode(canvas, target)) {
          pushResult('connectNodes', null, 'skipped', '连线端点不存在', action.description); continue;
        }
        if (source === target) { pushResult('connectNodes', null, 'skipped', '不能把节点连到自己', action.description); continue; }
        const mv = validateConnection(canvas, source, target);
        if (!mv.ok) { pushResult('connectNodes', null, 'skipped', '连线不合法：' + mv.reason, action.description); continue; }
        if (canvas.edges.some((e) => e.source === source && e.target === target)) {
          pushResult('connectNodes', null, 'skipped', '连线已存在', action.description); continue;
        }
        canvas.edges.push({ id: nextId(canvas, 'e'), source, target });
        pushResult('connectNodes', target, 'success', '', action.description);
      } else if (action.type === 'setNodePositions') {
        let moved = 0;
        for (const p of action.positions) {
          const id = p.nodeId || (p.nodeRef ? refMap[p.nodeRef] : null);
          const node = id ? findNode(canvas, id) : null;
          if (node) { node.position = { x: p.x, y: p.y }; moved++; }
        }
        pushResult('setNodePositions', null, moved ? 'success' : 'skipped', moved ? '' : '没有可移动的节点', action.description);
      } else if (action.type === 'deleteNode') {
        const id = resolveId(action);
        const idx = id ? canvas.nodes.findIndex((n) => n.id === id) : -1;
        if (idx < 0) { pushResult('deleteNode', null, 'skipped', '目标节点不存在', action.description); continue; }
        canvas.nodes.splice(idx, 1);
        canvas.edges = canvas.edges.filter((e) => e.source !== id && e.target !== id);
        // 同步清理悬空引用：分组 memberIds 与合成 segmentOrder
        for (const g of canvas.groups || []) {
          if (Array.isArray(g.memberIds)) g.memberIds = g.memberIds.filter((mid) => mid !== id);
        }
        for (const n of canvas.nodes) {
          if (n.nodeType !== 'compose') continue;
          const c = parseContent(n);
          if (Array.isArray(c.segmentOrder) && c.segmentOrder.includes(id)) {
            c.segmentOrder = c.segmentOrder.filter((sid) => sid !== id);
            n.content = serializeContent(c);
          }
        }
        pushResult('deleteNode', id, 'success', '', action.description);
      } else if (action.type === 'deleteEdge') {
        const source = action.sourceId || (action.sourceRef ? refMap[action.sourceRef] : null);
        const target = action.targetId || (action.targetRef ? refMap[action.targetRef] : null);
        const before = canvas.edges.length;
        canvas.edges = canvas.edges.filter((e) => {
          if (action.edgeId && e.id === action.edgeId) return false;
          if (source && target && e.source === source && e.target === target) return false;
          return true;
        });
        pushResult('deleteEdge', target || null, canvas.edges.length < before ? 'success' : 'skipped', canvas.edges.length < before ? '' : '要删除的连线不存在', action.description);
      }
    } catch (e) {
      pushResult(action.type, null, 'failed', e.message, action.description);
    }
  }
  if (wantAutoLayout) {
    const count = autoLayoutCanvas(canvas);
    pushResult('autoLayout', null, 'success', '已排布 ' + count + ' 个节点', '自动整理画布布局');
  }
  // 第二遍统一解析 compose 的 segmentOrder（compose 可能建在视频节点之前，第一遍 refMap 还没全）
  for (const n of canvas.nodes) {
    if (n.nodeType !== 'compose') continue;
    const c = parseContent(n);
    if (Array.isArray(c.segmentOrder)) {
      c.segmentOrder = c.segmentOrder.map((x) => refMap[x] || x)
        .filter((x, i, arr) => canvas.nodes.some((m) => m.id === x) && arr.indexOf(x) === i);
      n.content = serializeContent(c);
    }
  }
  // 落盘前过一遍 sanitize 清洗悬空引用（分组/边/segmentOrder），保留既有 counters
  const cleaned = sanitizeCanvas(canvas, canvas).canvas;
  cleaned.counters = canvas.counters || cleaned.counters;
  saveCanvasOf(store, pid, cleaned);
  updateWish(store, wishId, { results });

  // 生成动作：拓扑序执行，下游等上游完成；循环依赖直接判失败
  const targets = [];
  for (const action of actions || []) {
    if (action.type !== 'triggerGeneration') continue;
    const id = resolveId(action);
    if (id && !targets.includes(id)) targets.push(id);
    else if (!id) pushResult('triggerGeneration', null, 'skipped', '目标节点不存在', action.description);
  }
  const freshCanvas = loadCanvasOf(store, pid);
  const { order, cycle } = topoOrder(targets, freshCanvas.edges);
  const failedSet = new Set();
  for (const id of cycle) {
    failedSet.add(id);
    pushResult('triggerGeneration', id, 'failed', '存在循环依赖，无法确定生成顺序', '');
  }
  let stopped = false;
  const generatedNodeIds = [];
  const failedNodeIds = [];
  let attempted = 0;
  // 统一调度：按依赖分波并行派发——同一波内互不依赖的段并行（不同链不同账号并行，账号锁保证同账号串行），
  // 失败只标记失败段及其下游，已开工的其他链不受影响；单账号时自动退化为串行（账号锁排队）。
  const doneSet = new Set();
  const pending = order.slice();
  const upstreamOf = (id) => {
    const c = loadCanvasOf(store, pid);
    return upstreamNodes(c, id).map((n) => n.id).filter((x) => targets.includes(x));
  };
  while (pending.length) {
    const cur = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
    if (cur && cur.stopRequested) { stopped = true; break; }
    const ready = pending.filter((id) => upstreamOf(id).every((u) => doneSet.has(u) || failedSet.has(u)));
    if (!ready.length) break; // 理论上 topo 已排除环，防御性退出
    await Promise.all(ready.map(async (id) => {
      const blockedBy = upstreamOf(id).filter((u) => failedSet.has(u));
      if (blockedBy.length) {
        failedSet.add(id);
        pushResult('triggerGeneration', id, 'skipped', '上游节点生成失败，已跳过', '');
        return;
      }
      try {
        if (opts && Number.isFinite(opts.genBudget) && attempted >= opts.genBudget) {
          failedSet.add(id);
          pushResult('triggerGeneration', id, 'skipped', '已达本次许愿生成次数上限', '');
          return;
        }
        const job = createJob(store, id, null, pid);
        attempted++;
        const done = await executeJob(store, job.id, opts);
        if (done && done.status === 'success') {
          generatedNodeIds.push(id);
          pushResult('triggerGeneration', id, 'success', '', '');
        } else if (done && done.status === 'queued') {
          pushResult('triggerGeneration', id, 'success', '已排队：' + (done.reason || '后端待接入'), '');
        } else {
          failedSet.add(id);
          failedNodeIds.push(id);
          pushResult('triggerGeneration', id, 'failed', (done && done.error) || '生成失败', '');
        }
      } catch (e) {
        failedSet.add(id);
        failedNodeIds.push(id);
        pushResult('triggerGeneration', id, 'failed', e.message, '');
      }
    }));
    for (const id of ready) { doneSet.add(id); pending.splice(pending.indexOf(id), 1); }
    updateWish(store, wishId, { results });
  }

  const failedCount = results.filter((r) => r.outcome === 'failed').length;
  updateWish(store, wishId, { results });
  return { stopped, failedCount, generatedNodeIds, failedNodeIds, attempted, results, projectId: pid };
}

// ---------------------------------------------------------------------------
// 许愿循环自主：每轮执行后把画布快照+验收结果喂回大脑决定下一步；生成后看图验收，不过只重做该节点
// ---------------------------------------------------------------------------
function wishSettings(store) {
  return sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
}

function nodeMediaDataUrl(node, opts) {
  const src = String((node && node.result) || '');
  if (!src) return null;
  if (/^https?:\/\//.test(src) || src.startsWith('data:')) return src;
  const name = path.basename(src.split('?')[0]);
  const file = path.join(outputsDirOf(opts || {}), name);
  try {
    const buf = fs.readFileSync(file);
    const ext = path.extname(name).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
    return 'data:' + mime + ';base64,' + buf.toString('base64');
  } catch (e) { return null; }
}

function pickVisionModel(store) {
  const models = store.load('models', seedModels()).models;
  return pickModel(models, (m) => m.provider === 'workbuddy' && /glm-5\.3-flash/i.test(m.modelName || ''))
    || pickModel(models, (m) => m.provider === 'antling' && /ling-3\.2/i.test(m.modelName || ''))
    || pickModel(models, (m) => m.provider === 'zhipu' && /glm-4v/i.test(m.modelName || ''))
    || null;
}

// 看图验收：按节点提示词逐项核对（人物特征/比例/无文字等以提示词原文为准），只出 JSON 结论
async function qaNodeMedia(store, node, opts) {
  const o = opts || {};
  if (!node || !['image', 'video'].includes(node.nodeType) || node.status !== 'success' || !node.result) {
    return { nodeId: node && node.id, skipped: true, reason: '非图片/视频成功节点，不验收' };
  }
  let imageUrl = null;
  if (node.nodeType === 'video') {
    imageUrl = await extractTailFrame(node.result, o).catch(() => null);
    if (!imageUrl) return { nodeId: node.id, skipped: true, reason: '视频抽帧失败，跳过验收' };
  } else {
    imageUrl = nodeMediaDataUrl(node, o);
    if (!imageUrl) return { nodeId: node.id, skipped: true, reason: '图片文件读不到，跳过验收' };
  }
  const model = pickVisionModel(store);
  if (!model) return { nodeId: node.id, skipped: true, reason: '没有可用的看图模型' };
  const accounts = store.load('accounts', seedAccounts()).accounts;
  const account = accounts.find((a) => a.enabled && a.platform === model.provider) || null;
  const apiKey = resolveKey(account, model, model.provider, model.provider, o.env || process.env);
  if (!apiKey) return { nodeId: node.id, skipped: true, reason: '看图模型未配置密钥' };
  const baseUrl = model.baseUrl || (model.provider === 'workbuddy' ? (((o.env || process.env).WORKBUDDY_GATEWAY_URL) || '') : '');
  // 一致性对比参考：锚点角色图 + 上游参考图/续接尾帧。看图只能粗判明显漂移，不能保证一致性
  const refImages = [];
  try {
    const jobsData = store.load('jobs', seedJobs());
    const job = (jobsData.jobs || []).filter((j) => j.nodeId === node.id).pop();
    const canvas = loadCanvasOf(store, resolveProjectId(store, job ? job.projectId : null));
    const pushRef = (url) => { if (url && url !== imageUrl && !refImages.includes(url) && refImages.length < 3) refImages.push(url); };
    const anchorIds = (job && job.anchorPack && job.anchorPack.refNodeIds) || [];
    for (const rid of anchorIds) {
      const rn = findNode(canvas, rid);
      if (rn) pushRef(nodeMediaDataUrl(rn, o));
    }
    const up = upstreamImage(canvas, node.id);
    if (up) pushRef(/^https?:\/\//.test(up) || up.startsWith('data:') ? up : nodeMediaDataUrl({ result: up }, o));
    // 续接段：上一段尾帧也进对比（接点漂移最容易漏检）
    const continuedFrom = parseContent(node).continuedFrom;
    if (continuedFrom) {
      const prev = findNode(canvas, continuedFrom);
      if (prev && prev.result) {
        const tail = await extractTailFrame(prev.result, o).catch(() => null);
        if (tail) pushRef(tail);
      }
    }
  } catch (e) { /* 参考图收集失败不阻断验收 */ }
  const criteria = '验收标准（逐项核对，任一明显不符判不过）：\n'
    + (refImages.length ? '图片顺序：第一张是生成结果，后面是角色参考图/上一段尾帧，请逐张对比。\n' : '')
    + '1. 画面内容与提示词一致：' + (node.prompt || '') + '\n'
    + '2. 比例：' + (node.ratio || '提示词要求') + '\n'
    + '3. 提示词写了无文字/不要文字时，画面不得出现可读文字、水印、logo\n'
    + '4. 人物/主体完整，无明显畸形、穿模、多余肢体\n'
    + '5. 画面完整可用，不是空白、纯色或严重模糊\n'
    + (refImages.length ? '6. 与参考图对比一致性：人物是否同一人（脸型、发型、服装、标志物）、场景是否延续；明显漂移判不过并写明漂移点。注意：你只能粗判明显漂移，细微差异可能漏检，不要声称保证一致。\n' : '')
    + (refImages.length ? '7. 画风一致性：渲染风格与质感须与参考图一致（写实保持写实、3D国漫保持3D国漫）；变成绘画、插画、动漫或油画感而参考图不是该风格时，判不过并写明画风漂移。\n' : '')
    + (refImages.length ? '8. 场景一致性：场景布局、关键道具、光线氛围须与参考图/上一段延续；场景明显换样判不过并写明。\n' : '')
    + '9. 剧情一致性：画面事件、人物关系与情绪状态须与提示词及剧情承接一致，不得出现提示词没有的人物或事件；明显跳戏判不过并写明。\n'
    + '10. 动作与摄影机：主体动作须是完整过程（初始→触发→过程→终点），摄影机运动与主体运动不混淆；动作断裂或运镜明显错位判不过并写明。\n'
    + '11. 光线材质与特效层：光源方向、色彩、材质质感与提示词/参考一致；特效层（粒子/流体/发光）方向范围密度合理、不无故遮挡主体；明显偏差判不过并写明。\n'
    + '只输出严格 JSON：{"pass":true或false,"issues":["问题1"],"fixPrompt":"不过时给出改好的完整提示词（只改有问题处），过时为空"}';
  try {
    const text = await zhipuVisionChat({ fetchImpl: o.fetchImpl || fetch, baseUrl, modelName: model.modelName, apiKey, imageUrl, extraImages: refImages, prompt: criteria });
    const m = String(text).match(/\{[\s\S]*\}/);
    const v = m ? JSON.parse(m[0]) : null;
    if (!v || typeof v.pass !== 'boolean') return { nodeId: node.id, skipped: true, reason: '看图模型未返回可解析结论' };
    return { nodeId: node.id, pass: v.pass, issues: Array.isArray(v.issues) ? v.issues.map((x) => asStr(x, 200)) : [], fixPrompt: asStr(v.fixPrompt, 4000), modelUsed: model.displayName || model.modelName };
  } catch (e) {
    return { nodeId: node.id, skipped: true, reason: '看图验收调用失败：' + e.message };
  }
}

function wishSnapshotText(store, wish, extra) {
  const pid = resolveProjectId(store, wish.projectId);
  const canvas = loadCanvasOf(store, pid);
  const project = loadProjects(store).projects.find((p) => p.id === pid);
  const accounts = store.load('accounts', seedAccounts()).accounts;
  const dola = accounts.find((a) => a.platform === 'dola');
  const nodeLines = (canvas.nodes || []).map((n) => 'id=' + n.id + ' 类型=' + n.nodeType + ' 标题=' + n.title + ' 状态=' + n.status + (n.error ? ' 失败原因=' + n.error : '') + ' 提示词=' + String(n.prompt || '').slice(0, 200));
  const parts = [
    '项目：' + (project ? project.name : pid),
    '节点：\n' + (nodeLines.length ? nodeLines.join('\n') : '（空）'),
    '连线：\n' + ((canvas.edges || []).map((e) => e.source + ' -> ' + e.target).join('\n') || '（空）'),
    '剩余额度：' + (dola ? JSON.stringify(dolaQuotaSummary(dola, Date.now())) : '无 Dola 账号'),
  ];
  if (extra) parts.push(extra);
  return parts.join('\n');
}

function parseLoopDecision(text) {
  const raw = String(text || '').trim();
  const candidates = [raw];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) candidates.push(fenced[1].trim());
  const first = raw.indexOf('{'); const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (Array.isArray(parsed)) return { actions: parsed, reply: '' };
      if (parsed && parsed.done) return { done: true, summary: asStr(parsed.summary, 1000), reply: asStr(parsed.reply, 1000) };
      if (parsed && parsed.askUser) return { askUser: asStr(parsed.askUser, 1000), reply: asStr(parsed.reply, 1000) };
      if (parsed && Array.isArray(parsed.actions)) return { actions: parsed.actions, reply: asStr(parsed.reply, 1000) };
    } catch (e) { /* 继续 */ }
  }
  return null;
}

// 循环决策：把快照喂回大脑（api 大脑链，桥大脑不参与循环决策），决定完成/问用户/下一步动作
async function loopDecide(store, wish, contextText, opts) {
  const settings = wishSettings(store);
  const planners = enabledPlanners(settings).filter((p) => p.kind !== 'bridge');
  const prompt = '你是画布创作代理的循环决策大脑。用户许愿：' + wish.text + '\n'
    + '下面是当前画布快照与本轮执行/验收结果。判断许愿是否已经真正完成（节点生成成功且粗检未发现明显问题才算完成；看图粗检不能保证人物一致性，不要把粗检通过当成一致性保证）。\n'
    + contextText + '\n'
    + '只输出严格 JSON，三选一，每个分支都必须带 reply 字段——你亲口跟用户说的话，口语自然，不要模板腔：\n'
    + '{"done":true,"summary":"完成说明","reply":"做完的总结回话：产出了什么、验收结论、还剩什么"} —— 已完成\n'
    + '{"askUser":"要问用户的问题","reply":"提问前先跟用户交代来龙去脉：卡在哪、为什么需要他裁决"} —— 卡住或需要用户裁决（连续失败、意图不明、要花大额度、验收不过）\n'
    + '{"actions":[...],"reply":"进展回话：这轮做了什么、结果如何、下一步干什么"} —— 还没完成，给出下一步动作。动作词表：' + ACTION_VOCABULARY + '\n'
    + '只重做有问题的节点，不要推倒重来；生成失败的节点先改提示词再 triggerGeneration。验收不过时不要自己重生，askUser 问用户。';
  for (const planner of planners) {
    const cfg = plannerApiConfig(planner, (opts && opts.env) || process.env);
    if (!cfg.baseUrl || !cfg.key) continue;
    try {
      const reply = await apiPlannerChat(planner, prompt, opts);
      const decision = parseLoopDecision(reply);
      if (decision) { decision.plannerLabel = plannerLabelOf(planner); return decision; }
    } catch (e) { /* 换下一个大脑 */ }
  }
  return null;
}

// 卡住提问：文案由大脑自己写（走强脑力链）；大脑没给问题时用事实兜底文案。只取文案，不执行大脑顺带给的动作（验收不过不自动重生的纪律不变）
async function brainAskText(store, wish, contextText, fallbackText, opts) {
  try {
    const decision = await loopDecide(store, wish, contextText, opts);
    if (decision) {
      if (decision.askUser) return decision.askUser;
      if (decision.reply) return decision.reply;
    }
  } catch (e) { /* 兜底文案 */ }
  return fallbackText;
}

function appendWishResults(store, wishId, entries) {
  const data = store.load('jobs', seedJobs());
  const wish = data.wishes.find((w) => w.id === wishId);
  if (!wish) return null;
  wish.results = (wish.results || []).concat(entries);
  wish.updatedAt = nowIso();
  store.save('jobs', data);
  return wish;
}

async function executeWish(store, wishId, opts) {
  const o = opts || {};
  let wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  if (!wish) return null;
  const settings = wishSettings(store);
  const maxRounds = settings.maxWishRounds;
  const maxGenerations = settings.maxWishGenerations;
  let round = 0;
  let generations = 0;
  const qaRetries = {};
  const failStreak = {};
  let actions = o.resume ? null : (wish.plan || []);
  let lastQa = [];

  const finish = (status, error) => updateWish(store, wishId, { status, error: error || null, question: null });
  const askUser = (question, plannerLabel) => {
    appendWishReply(store, wishId, 'ask', question, plannerLabel);
    return updateWish(store, wishId, { status: 'needsUser', question, error: null });
  };
  let lastRoundStats = { generated: 0, failed: 0 };

  // 纯讨论：大脑规划没给动作（只是回答/商量方案），接单回话即答复，不进循环、不生成
  if (!o.resume && !(actions && actions.length)) return finish('completed', null);

  // 回答恢复：有待裁决的验收重生时，先按用户回复处理（保留/按建议重生/用用户给的提示词重生），重生是用户发话的真实使用
  if (o.resume && wish.pendingQaRetry) {
    const pending = wish.pendingQaRetry;
    const answer = (wish.userAnswers || [])[(wish.userAnswers || []).length - 1] || '';
    updateWish(store, wishId, { pendingQaRetry: null });
    if (/就这样|保留|不用改|算了/.test(answer)) {
      appendWishResults(store, wishId, [{ actionType: 'qa-keep', targetNodeId: pending.nodeId, outcome: 'success', reason: '用户决定保留验收不过的产物', description: '按用户回复保留' }]);
    } else {
      const pid = resolveProjectId(store, wish.projectId);
      const custom = answer.match(/(?:改成|提示词|用这个)[:：]?\s*([\s\S]+)/);
      const newPrompt = (custom && custom[1].trim()) || pending.fixPrompt || '';
      const c = loadCanvasOf(store, pid);
      const n = findNode(c, pending.nodeId);
      if (!n) return askUser('要重生的节点已经不在画布上了。你看下一步怎么弄？');
      if (newPrompt) n.prompt = newPrompt;
      n.status = 'idle'; n.error = null;
      saveCanvasOf(store, pid, c);
      const job = createJob(store, pending.nodeId, null, pid);
      generations++;
      const done = await executeJob(store, job.id, o);
      appendWishResults(store, wishId, [{ actionType: 'qa-retry', targetNodeId: pending.nodeId, outcome: done && done.status === 'success' ? 'success' : 'failed', reason: done && done.status === 'success' ? '按用户回复改提示词重生完成' : ((done && done.error) || '重生失败'), description: '用户发话后只重做该节点' }]);
      if (!done || done.status !== 'success') {
        return askUser('节点「' + n.title + '」重生失败：' + ((done && done.error) || '未知原因') + '。你看是再试一次、换提示词，还是先跳过？');
      }
      if (settings.qaEnabled) {
        const verdict = await qaNodeMedia(store, findNode(loadCanvasOf(store, pid), pending.nodeId), o);
        appendWishResults(store, wishId, [{ actionType: 'qa', targetNodeId: pending.nodeId, outcome: verdict.skipped ? 'skipped' : (verdict.pass ? 'success' : 'failed'), reason: verdict.skipped ? verdict.reason : (verdict.pass ? '重生后粗检未发现明显问题（看图只能粗判，不能保证一致性）' : '重生后仍不过：' + (verdict.issues || []).join('；')), description: '看图复验' }]);
        lastQa = [verdict];
        if (!verdict.skipped && !verdict.pass) {
          updateWish(store, wishId, { pendingQaRetry: { nodeId: pending.nodeId, fixPrompt: verdict.fixPrompt || '', issues: verdict.issues || [] } });
          return askUser('节点「' + n.title + '」重生后验收仍不过：' + (verdict.issues || []).join('；') + '。回复「重生」再改一版，或把你的提示词发我，或回复「就这样」保留。');
        }
      }
    }
  }

  while (true) {
    wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
    if (wish.stopRequested) return finish('stopped', null);

    if (actions) {
      if (generations >= maxGenerations) {
        return askUser('已达到本次许愿的生成次数上限（' + maxGenerations + ' 次）。当前进度见动作日志。要继续的话回复我，我接着做；不继续就停在这里。');
      }
      const r = await executeWishRound(store, wishId, actions, Object.assign({}, o, { genBudget: Math.max(0, maxGenerations - generations) }));
      if (!r) return null;
      generations += r.attempted;
      lastRoundStats = { generated: r.generatedNodeIds.length, failed: r.failedNodeIds.length };
      if (r.stopped) return finish('stopped', null);
      for (const id of r.failedNodeIds) failStreak[id] = (failStreak[id] || 0) + 1;
      for (const id of r.generatedNodeIds) failStreak[id] = 0;
      const stuck = Object.keys(failStreak).find((id) => failStreak[id] >= 2);
      if (stuck) {
        const c = loadCanvasOf(store, resolveProjectId(store, wish.projectId));
        const n = findNode(c, stuck);
        const fallback = '节点「' + (n ? n.title : stuck) + '」连续生成失败 2 次' + (n && n.error ? '（' + n.error + '）' : '') + '。你看是换个提示词、换账号，还是先跳过它？回复我再继续。';
        const ctx = wishSnapshotText(store, wish, '卡点：节点「' + (n ? n.title : stuck) + '」连续生成失败 2 次' + (n && n.error ? '，错误：' + n.error : '') + '。请用 askUser 向用户说明卡点并请他裁决（换提示词/换账号/跳过），不要自己继续生成。');
        return askUser(await brainAskText(store, wish, ctx, fallback, o));
      }

      // 看图验收：本轮新生成的图片/视频逐个验收。额度纪律（用户定）：验收不过不自动重生烧额度，
      // 只在对话里报告不合格原因与建议提示词，等用户发话才重生（pendingQaRetry 在回答恢复时执行）
      lastQa = [];
      if (settings.qaEnabled) {
        for (const nodeId of r.generatedNodeIds) {
          const verdict = await qaNodeMedia(store, findNode(loadCanvasOf(store, resolveProjectId(store, wish.projectId)), nodeId), o);
          appendWishResults(store, wishId, [{ actionType: 'qa', targetNodeId: nodeId, outcome: verdict.skipped ? 'skipped' : (verdict.pass ? 'success' : 'failed'), reason: verdict.skipped ? verdict.reason : (verdict.pass ? '粗检未发现明显问题（看图只能粗判，不能保证一致性）' : '验收不过：' + (verdict.issues || []).join('；')), description: '看图验收' + (verdict.modelUsed ? '（' + verdict.modelUsed + '）' : '') }]);
          lastQa.push(verdict);
          if (!verdict.skipped && !verdict.pass) {
            const c = loadCanvasOf(store, resolveProjectId(store, wish.projectId));
            const n = findNode(c, nodeId);
            updateWish(store, wishId, { pendingQaRetry: { nodeId, fixPrompt: verdict.fixPrompt || '', issues: verdict.issues || [] } });
            const fallback = '节点「' + (n ? n.title : nodeId) + '」看图验收不过：' + (verdict.issues || []).join('；') + '。我不会自动重生烧额度。' + (verdict.fixPrompt ? '建议把提示词改成：' + verdict.fixPrompt + '。' : '') + '回复「重生」我就改了重生这个节点；想自己改就把新提示词发我；回复「就这样」则保留这张继续。';
            const ctx = wishSnapshotText(store, wish, '验收不过：节点「' + (n ? n.title : nodeId) + '」问题：' + (verdict.issues || []).join('；') + (verdict.fixPrompt ? '。建议提示词：' + verdict.fixPrompt : '') + '。纪律：验收不过不许自动重生。请用 askUser 向用户报告不合格原因与建议，并请他回复「重生」/发新提示词/「就这样」保留。');
            return askUser(await brainAskText(store, wish, ctx, fallback, o));
          }
        }
      }
      actions = null;
    }

    if (!settings.loopEnabled) break;
    if (round >= maxRounds) {
      return askUser('已执行 ' + round + ' 轮、生成 ' + generations + ' 次，达到本次许愿上限。当前进度见动作日志。要我继续就回复，我接着往下做。');
    }
    round++;
    wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
    const answers = (wish.userAnswers || []).map((a) => '用户回复：' + a).join('\n');
    const qaText = lastQa.length ? '本轮验收：' + lastQa.map((v) => v.nodeId + '=' + (v.skipped ? '跳过(' + v.reason + ')' : v.pass ? '通过' : '不过(' + (v.issues || []).join('；') + ')')).join('；') : '';
    const context = wishSnapshotText(store, wish, [answers, qaText, '已用轮数 ' + round + '/' + maxRounds + '，已生成 ' + generations + '/' + maxGenerations + ' 次'].filter(Boolean).join('\n'));
    plannerLog(store, wishId, wish.plannerStage || 'loop', 'round', '第 ' + round + ' 轮：把最新画布快照喂回大脑决定下一步');
    const decision = await loopDecide(store, wish, context, o);
    if (!decision) break; // 没有可用大脑做循环决策：按单轮结果收尾，不假装循环
    if (decision.done) {
      appendWishResults(store, wishId, [{ actionType: 'loop-done', targetNodeId: null, outcome: 'success', reason: '', description: decision.summary || '大脑判断许愿已完成' }]);
      appendWishReply(store, wishId, 'summary', decision.reply || decision.summary || fallbackSummaryReply(store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId)), decision.plannerLabel);
      return finish('completed', null);
    }
    if (decision.askUser) {
      if (decision.reply) appendWishReply(store, wishId, 'progress', decision.reply, decision.plannerLabel);
      return askUser(decision.askUser, decision.plannerLabel);
    }
    const canvas = loadCanvasOf(store, resolveProjectId(store, wish.projectId));
    const validated = validatePlan(decision.actions || [], canvas);
    actions = ensureProjectRouting(store, wish, validated.actions);
    if (!actions.length) break;
    appendWishReply(store, wishId, 'progress', decision.reply || fallbackProgressReply(round, lastRoundStats.generated, lastRoundStats.failed, qaText), decision.plannerLabel);
    updateWish(store, wishId, { plan: actions });
  }

  const finalWish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === wishId);
  const failedCount = (finalWish.results || []).filter((r) => r.outcome === 'failed' && r.actionType !== 'qa').length;
  // 做完回话总结：优先大脑自己写（强脑力链），大脑不可用时用事实兜底
  let summaryText = '';
  try {
    const sctx = wishSnapshotText(store, finalWish, '许愿已执行完毕，请用 done 分支回话总结：产出了什么、验收结论、还剩什么没处理。');
    const sDecision = await loopDecide(store, finalWish, sctx, o);
    if (sDecision) summaryText = sDecision.reply || sDecision.summary || '';
    if (sDecision && summaryText) appendWishReply(store, wishId, 'summary', summaryText, sDecision.plannerLabel);
  } catch (e) { /* 兜底 */ }
  if (!summaryText) appendWishReply(store, wishId, 'summary', fallbackSummaryReply(finalWish));
  return finish('completed', failedCount ? failedCount + ' 个动作失败，详见动作日志' : null);
}

function undoWish(store, wishId) {
  const data = store.load('jobs', seedJobs());
  const wish = data.wishes.find((w) => w.id === wishId);
  if (!wish) throw new ProviderError('许愿不存在', 404, 'provider');
  if (!wish.snapshot) throw new ProviderError('这次许愿没有可撤销的快照（可能还没执行）', 400, 'provider');
  if (wish.undoneAt) throw new ProviderError('这次许愿已经撤销过了，不能重复撤销', 409, 'provider');
  if (['executing', 'thinking', 'planning', 'awaitingPlan'].includes(wish.status)) {
    throw new ProviderError('许愿还在执行中，等它完成或停止后再撤销', 409, 'provider');
  }
  const pid = resolveProjectId(store, wish.projectId);
  const current = loadCanvasOf(store, pid);
  const restored = JSON.parse(JSON.stringify(wish.snapshot));
  // 计数器取两边最大值，避免撤销后重发已用过的 id
  restored.counters = restored.counters || {};
  for (const k of Object.keys(current.counters || {})) {
    restored.counters[k] = Math.max(restored.counters[k] || 0, current.counters[k] || 0);
  }
  saveCanvasOf(store, pid, restored);
  wish.undoneAt = nowIso();
  wish.results.push({ actionType: 'undo', targetNodeId: null, outcome: 'success', reason: '已恢复到许愿执行前的画布', description: '撤销本次' });
  wish.updatedAt = nowIso();
  store.save('jobs', data);
  return wish;
}

function handleWish(req, res, id, action) {
  if (req.method === 'GET' && !id) {
    // 惰性超时检查：桥超时未接单的许愿在列表刷新时自动兜底（另有 5 秒定时检查）
    return checkBridgeTimeouts(store).catch(() => 0).then(() => {
      const data = loadJobs();
      sendJson(res, 200, { ok: true, wishes: data.wishes.slice(-30).reverse().map(publicWish) });
    });
  }
  if (req.method === 'GET' && id) {
    const wish = loadJobs().wishes.find((w) => w.id === id);
    if (!wish) return sendJson(res, 404, { ok: false, error: '许愿不存在' });
    return sendJson(res, 200, { ok: true, wish: publicWish(wish) });
  }
  if (req.method === 'POST' && !id) {
    return readBody(req, res, (body) => {
      // 聊天直达：带 plan 时直接校验执行（写操作已过 ACCESS_TOKEN 门）
      if (body.plan !== undefined) {
        const rawActions = Array.isArray(body.plan) ? body.plan : (body.plan && body.plan.actions);
        if (!Array.isArray(rawActions)) return sendJson(res, 400, { ok: false, error: 'plan 必须是动作数组或 {actions:[...]}' });
        const wish = createWish(store, asStr(body.text, 4000).trim() || '（聊天直达）', body.mode, body.projectId || null);
        plannerLog(store, wish.id, 'muse-chat', 'direct', '由 Muse 在聊天里直接下达规划');
        const accepted = acceptPlan(store, wish.id, rawActions, 'muse-chat');
        sendJson(res, 200, { ok: true, wish: publicWish(accepted.wish) });
        if (accepted.execute) {
          setImmediate(() => {
            executeWish(store, wish.id).catch((e) => {
              try { updateWish(store, wish.id, { status: 'failed', error: '执行失败：' + e.message }); } catch (e2) { /* 忽略 */ }
            });
          });
        }
        return;
      }
      const text = asStr(body.text, 4000).trim();
      if (!text) return sendJson(res, 400, { ok: false, error: '许愿文本不能为空' });
      const wish = createWish(store, text, body.mode, body.projectId || null);
      sendJson(res, 200, { ok: true, wish: publicWish(wish) });
      setImmediate(() => {
        planWish(store, wish.id).catch((e) => {
          try { updateWish(store, wish.id, { status: 'failed', error: '规划失败：' + e.message }); } catch (e2) { /* 忽略 */ }
        });
      });
    });
  }
  if (req.method === 'POST' && id && action === 'confirm') {
    const wish = loadJobs().wishes.find((w) => w.id === id);
    if (!wish) return sendJson(res, 404, { ok: false, error: '许愿不存在' });
    if (wish.status !== 'awaitingConfirm') return sendJson(res, 400, { ok: false, error: '这次许愿不在待确认状态' });
    sendJson(res, 200, { ok: true, wish: publicWish(updateWish(store, id, { status: 'executing' })) });
    setImmediate(() => {
      executeWish(store, id).catch((e) => {
        try { updateWish(store, id, { status: 'failed', error: '执行失败：' + e.message }); } catch (e2) { /* 忽略 */ }
      });
    });
    return;
  }
  if (req.method === 'POST' && id && action === 'undo') {
    try {
      const wish = undoWish(store, id);
      const pid = resolveProjectId(store, wish.projectId);
      return sendJson(res, 200, { ok: true, wish: publicWish(wish), state: publicCanvas(loadCanvasOf(store, pid), pid) });
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  }
  if (req.method === 'POST' && id && action === 'answer') {
    return readBody(req, res, (body) => {
      const text = asStr(body && body.text, 2000).trim();
      if (!text) return sendJson(res, 400, { ok: false, error: '回复不能为空' });
      const data = loadJobs();
      const wish = data.wishes.find((w) => w.id === id);
      if (!wish) return sendJson(res, 404, { ok: false, error: '许愿不存在' });
      if (wish.status !== 'needsUser') return sendJson(res, 400, { ok: false, error: '这次许愿不在等你回复状态' });
      wish.userAnswers = (wish.userAnswers || []).concat([text]);
      wish.question = null;
      wish.status = 'executing';
      wish.updatedAt = nowIso();
      store.save('jobs', data);
      appendBrainMessage(store, wish.projectId, { role: 'user', text, wishId: wish.id });
      sendJson(res, 200, { ok: true, wish: publicWish(wish) });
      setImmediate(() => {
        executeWish(store, id, { resume: true }).catch((e) => {
          try { updateWish(store, id, { status: 'failed', error: '执行失败：' + e.message }); } catch (e2) { /* 忽略 */ }
        });
      });
    });
  }
  if (req.method === 'POST' && id && action === 'stop') {
    const wish = loadJobs().wishes.find((w) => w.id === id);
    if (!wish) return sendJson(res, 404, { ok: false, error: '许愿不存在' });
    const patch = { stopRequested: true };
    if (['thinking', 'awaitingConfirm', 'awaitingPlan', 'needsUser'].includes(wish.status)) { patch.status = 'stopped'; patch.planDeadline = null; }
    return sendJson(res, 200, { ok: true, wish: publicWish(updateWish(store, id, patch)) });
  }
  return sendJson(res, 405, { ok: false, error: '方法不支持' });
}

// ---------------------------------------------------------------------------
// Muse 直连桥：Muse 本人读 pending 上下文出规划（只出文本与动作，不走生成）
// 三个端点全部走 ACCESS_TOKEN 门（GET pending 显式校验，不走公开读）
// ---------------------------------------------------------------------------
function requireBridgeAuth(req, res) {
  if (!isAuthorized(req)) {
    sendJson(res, 401, { ok: false, error: '需要访问令牌：请在请求头带 x-access-token' });
    return false;
  }
  return true;
}

function handleAgentPending(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  if (!requireBridgeAuth(req, res)) return;
  return checkBridgeTimeouts(store).catch(() => 0).then(() => {
    const data = loadJobs();
    const pending = data.wishes
      .filter((w) => w.status === 'awaitingPlan')
      .map((w) => buildPendingContext(store, w));
    sendJson(res, 200, { ok: true, pending });
  });
}

function handleAgentWishPlan(req, res, id) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  if (!requireBridgeAuth(req, res)) return;
  return readBody(req, res, (body) => {
    const rawActions = Array.isArray(body.actions) ? body.actions : (body.plan && body.plan.actions);
    if (!Array.isArray(rawActions)) return sendJson(res, 400, { ok: false, error: 'body 必须带 actions 数组' });
    try {
      const wish = store.load('jobs', seedJobs()).wishes.find((w) => w.id === id);
      if (!wish) return sendJson(res, 404, { ok: false, error: '许愿不存在' });
      if (wish.status !== 'awaitingPlan') return sendJson(res, 400, { ok: false, error: '这次许愿不在等待 Muse 规划状态（当前：' + wish.status + '）' });
      const settings = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
      const stageId = wish.plannerStage || 'muse-bridge';
      const planner = findPlanner(settings, stageId) || { id: stageId, kind: 'bridge', label: PLANNER_LABELS[stageId] || stageId };
      const accepted = acceptPlan(store, id, rawActions, planner);
      sendJson(res, 200, { ok: true, wish: publicWish(accepted.wish) });
      if (accepted.execute) {
        setImmediate(() => {
          executeWish(store, id).catch((e) => {
            try { updateWish(store, id, { status: 'failed', error: '执行失败：' + e.message }); } catch (e2) { /* 忽略 */ }
          });
        });
      }
    } catch (e) {
      sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  });
}

function handleAgentWishFail(req, res, id) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  if (!requireBridgeAuth(req, res)) return;
  return readBody(req, res, (body) => {
    try {
      const wish = failBridgeWish(store, id, asStr(body.reason, 1000) || '未说明原因');
      sendJson(res, 200, { ok: true, wish: publicWish(wish) });
    } catch (e) {
      sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  });
}

// 大脑连通测试：api 项发极小 completion（max_tokens 8）验连通；错误脱敏（不回密钥、不回完整响应体）
function sanitizeTestError(msg, key) {
  let s = String(msg || '').slice(0, 300);
  if (key) s = s.split(key).join('***');
  return s;
}

async function testPlanner(store, plannerId, opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const settings = sanitizeAgentSettings(null, store.load('models', seedModels()).agentSettings);
  const planner = findPlanner(settings, plannerId);
  if (!planner) throw new ProviderError('大脑不存在', 404, 'provider');
  if (planner.kind === 'bridge') return { ok: true, kind: 'bridge', note: '直连大脑：等待 Muse 接单规划' };
  const cfg = plannerApiConfig(planner, env);
  if (!cfg.baseUrl) return { ok: false, kind: 'api', error: '未配置 baseUrl' };
  if (!cfg.key) return { ok: false, kind: 'api', error: '未配置密钥环境变量 ' + (cfg.credentialRef || '（未填 credentialRef）') };
  const fetchImpl = o.fetchImpl || fetch;
  const started = Date.now();
  let res;
  try {
    const reqOpts = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key },
      body: JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 }),
    };
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) reqOpts.signal = AbortSignal.timeout(o.timeoutMs || 15000);
    res = await fetchImpl(cfg.baseUrl + '/chat/completions', reqOpts);
  } catch (e) {
    return { ok: false, kind: 'api', latencyMs: Date.now() - started, error: sanitizeTestError('网络请求失败：' + e.message, cfg.key) };
  }
  const latencyMs = Date.now() - started;
  if (res.ok) {
    try { await res.text(); } catch (e) { /* 忽略 */ }
    return { ok: true, kind: 'api', latencyMs };
  }
  let code = '';
  try {
    const j = JSON.parse(await res.text());
    code = (j && j.error && (j.error.code || j.error.type)) || '';
  } catch (e) { /* 非 JSON 响应体不回传 */ }
  return { ok: false, kind: 'api', latencyMs, error: sanitizeTestError('供应商返回 HTTP ' + res.status + (code ? '（' + code + '）' : ''), cfg.key) };
}


function buildOptimizePrompt(text, nodeType) {
  return '请把下面这段生成提示词改写得更具体、更适合 AI 生成：补齐主体、场景、光影、镜头与氛围细节，保留原意和关键名词，不要解释，只输出改写后的提示词。\n'
    + (nodeType ? '节点类型：' + nodeType + '\n' : '') + '原提示词：' + String(text || '');
}

async function optimizePromptText(storeArg, text, opts) {
  const o = opts || {};
  const clean = asStr(text, 8000).trim();
  if (!clean) throw new ProviderError('先写一句画面描述', 400, 'provider');
  const settings = sanitizeAgentSettings(null, storeArg.load('models', seedModels()).agentSettings);
  const log = [];
  for (const planner of enabledPlanners(settings)) {
    const label = plannerLabelOf(planner);
    if (planner.kind === 'bridge') {
      log.push({ planner: plannerIdOf(planner), label, event: 'skipped', detail: '直连大脑不能同步改写，跳过' });
      continue;
    }
    const cfg = plannerApiConfig(planner, o.env || process.env);
    if (!cfg.baseUrl || !cfg.key) {
      log.push({ planner: plannerIdOf(planner), label, event: 'skipped', detail: !cfg.baseUrl ? '未配置 baseUrl' : '未配置密钥环境变量 ' + (cfg.credentialRef || '') });
      continue;
    }
    try {
      const reply = await apiPlannerChat(planner, buildOptimizePrompt(clean, o.nodeType), o);
      const out = String(reply || '').trim();
      if (!out) throw new Error('大脑返回为空');
      log.push({ planner: plannerIdOf(planner), label, event: 'optimized', detail: '已改写提示词' });
      return { ok: true, text: out, plannerUsed: label, plannerLog: log };
    } catch (e) {
      log.push({ planner: plannerIdOf(planner), label, event: 'failed', detail: e.message });
    }
  }
  throw new ProviderError('没有可用的 API 大脑能改写提示词，请在「我的」里启用并配置一个 API 大脑，或用对话许愿改提示词', 400, 'provider');
}

function handleOptimizePrompt(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  return readBody(req, res, async (body) => {
    try {
      const result = await optimizePromptText(store, body && (body.text || body.prompt), { nodeType: body && body.nodeType });
      sendJson(res, 200, result);
    } catch (e) { sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  });
}

function handlePlannerTest(req, res, id) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  if (!requireBridgeAuth(req, res)) return;
  return readBody(req, res, async () => {
    try {
      const result = await testPlanner(store, id);
      sendJson(res, 200, Object.assign({ ok: result.ok }, result));
    } catch (e) {
      sendJson(res, e.status || 400, { ok: false, error: e.message });
    }
  });
}

// 产物下载：随机文件名、GET 开放（与现有 GET 口径一致）；支持 Range 以便手机端拖动播放
const OUTPUT_CONTENT_TYPES = {
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
};

function handleOutputs(req, res, filename) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  const name = path.basename(String(filename || ''));
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) || name.includes('..')) {
    return sendJson(res, 400, { ok: false, error: '文件名不合法' });
  }
  const file = path.join(OUTPUTS_DIR, name);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    return sendJson(res, 404, { ok: false, error: '产物不存在' });
  }
  const ext = name.split('.').pop().toLowerCase();
  const contentType = OUTPUT_CONTENT_TYPES[ext] || 'application/octet-stream';
  const range = req.headers.range;
  const rangeMatch = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (rangeMatch) {
    // 后缀请求 bytes=-N 表示最后 N 字节（Safari 媒体拖动会用），start 不能算成 0
    let start;
    let end;
    if (!rangeMatch[1] && rangeMatch[2]) {
      const suffixLen = parseInt(rangeMatch[2], 10);
      start = Math.max(0, stat.size - suffixLen);
      end = stat.size - 1;
    } else {
      start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : 0;
      end = rangeMatch[2] ? Math.min(parseInt(rangeMatch[2], 10), stat.size - 1) : stat.size - 1;
    }
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': contentType, 'Accept-Ranges': 'bytes',
      'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size,
      'Content-Length': end - start + 1,
    });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size });
  return fs.createReadStream(file).pipe(res);
}

// 上传素材：POST {filename, dataUrl}（base64），落 outputs 并回 URL 与媒体类型（写接口已过令牌门）
function handleUpload(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不支持' });
  return readBody(req, res, (body) => {
    try {
      const up = saveDataUrlUpload(body || {});
      sendJson(res, 200, { ok: true, url: up.url, mediaType: up.mediaType, filename: asStr(body && body.filename, 200), storedFilename: up.filename, size: up.size });
    } catch (e) { sendJson(res, e.status || 400, { ok: false, error: e.message }); }
  });
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; } // 畸形百分号编码不打崩进程，按原样当 id（查不到自然 404）
}

const server = http.createServer((req, res) => {
  try {
    routeRequest(req, res);
  } catch (e) {
    console.error('[route-error]', req.method, req.url, e && e.stack || e);
    try { sendJson(res, 500, { ok: false, error: '服务内部错误' }); } catch (e2) { /* 响应已发出 */ }
  }
});
server.on('connection', (s) => { try { s.setNoDelay(true); } catch (e) {} });

function routeRequest(req, res) {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = url.pathname;
  let m;

  if (!requireAuth(req, res)) return;

  if (req.method === 'GET' && pathname === '/') {
    return serveFile(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8', { 'Cache-Control': 'no-cache' });
  }
  if (req.method === 'GET' && pathname === '/manifest.webmanifest') {
    return serveFile(res, path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'application/manifest+json; charset=utf-8', { 'Cache-Control': 'no-cache' });
  }
  if (req.method === 'GET' && pathname === '/sw.js') {
    return serveFile(res, path.join(PUBLIC_DIR, 'sw.js'), 'text/javascript; charset=utf-8', { 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
  }
  m = pathname.match(/^\/icons\/(icon-192|icon-512|maskable-512|apple-touch-icon)\.png$/);
  if (req.method === 'GET' && m) {
    return serveFile(res, path.join(PUBLIC_DIR, 'icons', m[1] + '.png'), 'image/png', { 'Cache-Control': 'public, max-age=86400' });
  }
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: STORE_HEALTH.bad.length === 0, time: new Date().toISOString(), storeHealth: STORE_HEALTH });
  }
  if (pathname === '/api/video/state') return handleState(req, res, 'video');
  if (pathname === '/api/image/state') return handleState(req, res, 'image');
  if (pathname === '/api/projects') return handleProjects(req, res, null);
  m = pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (m) return handleProjects(req, res, safeDecode(m[1]));
  if (pathname === '/api/canvas/state') return handleCanvasState(req, res, url);
  if (pathname === '/api/upload') return handleUpload(req, res);
  if (pathname === '/api/assets/move') return handleAssetMove(req, res);
  if (pathname === '/api/assets/upload') return handleAssetUpload(req, res);
  if (pathname === '/api/assets/tags') return handleAssetTags(req, res);
  if (pathname === '/api/assets/folders') return handleAssetFolders(req, res, null);
  m = pathname.match(/^\/api\/assets\/folders\/([^/]+)$/);
  if (m) return handleAssetFolders(req, res, safeDecode(m[1]));
  if (pathname === '/api/assets') return handleAssets(req, res, null, url);
  m = pathname.match(/^\/api\/assets\/([^/]+)$/);
  if (m) return handleAssets(req, res, safeDecode(m[1]), url);
  if (pathname === '/api/history/star') return handleHistoryStar(req, res);
  if (pathname === '/api/history') return handleHistory(req, res, url, null, null);
  m = pathname.match(/^\/api\/history\/([^/]+)\/([^/]+)$/);
  if (m) return handleHistory(req, res, url, safeDecode(m[1]), safeDecode(m[2]));
  if (pathname === '/api/prompt/optimize') return handleOptimizePrompt(req, res);
  m = pathname.match(/^\/api\/outputs\/([^/]+)$/);
  if (m) return handleOutputs(req, res, safeDecode(m[1]));
  if (pathname === '/api/accounts') return handleAccounts(req, res, null);
  m = pathname.match(/^\/api\/accounts\/([^/]+)$/);
  if (m) return handleAccounts(req, res, safeDecode(m[1]));
  if (pathname === '/api/models') return handleModels(req, res, null);
  m = pathname.match(/^\/api\/models\/([^/]+)$/);
  if (m) return handleModels(req, res, safeDecode(m[1]));
  if (pathname === '/api/scheduler/rules') return handleSchedulerRules(req, res);
  if (pathname === '/api/scheduler/status') return handleSchedulerStatus(req, res);
  if (pathname === '/api/agent/settings') return handleAgentSettings(req, res);
  m = pathname.match(/^\/api\/agent\/planners\/([^/]+)\/test$/);
  if (m) return handlePlannerTest(req, res, safeDecode(m[1]));
  if (pathname === '/api/agent/pending') return handleAgentPending(req, res);
  m = pathname.match(/^\/api\/agent\/wishes\/([^/]+)\/plan$/);
  if (m) return handleAgentWishPlan(req, res, safeDecode(m[1]));
  m = pathname.match(/^\/api\/agent\/wishes\/([^/]+)\/fail$/);
  if (m) return handleAgentWishFail(req, res, safeDecode(m[1]));
  if (pathname === '/api/generate') return handleGenerate(req, res);
  if (pathname === '/api/projects/run') return handleRunProject(req, res);
  if (pathname === '/api/jobs') return handleJobs(req, res, null);
  m = pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (m) return handleJobs(req, res, safeDecode(m[1]));
  if (pathname === '/api/brain/session' && req.method === 'GET') {
    return sendJson(res, 200, Object.assign({ ok: true }, brainSessionOf(store, url.searchParams.get('projectId'))));
  }
  if (pathname === '/api/brain/message' && req.method === 'POST') {
    return readBody(req, res, (body) => {
      const text = asStr(body.text, 4000).trim();
      if (!text) return sendJson(res, 400, { ok: false, error: '消息不能为空' });
      const wish = createWish(store, text, body.mode, body.projectId || null, asStr(body.clientMsgId, 80) || null);
      sendJson(res, 200, { ok: true, wishId: wish.id, session: brainSessionOf(store, wish.projectId) });
      if (!wish._dup) {
        setImmediate(() => {
          planWish(store, wish.id).catch((e) => {
            try { updateWish(store, wish.id, { status: 'failed', error: '规划失败：' + e.message }); } catch (e2) { /* 忽略 */ }
          });
        });
      }
    });
  }
  if (pathname === '/api/wish') return handleWish(req, res, null, null);
  m = pathname.match(/^\/api\/wish\/([^/]+)\/(confirm|undo|stop|answer)$/);
  if (m) return handleWish(req, res, safeDecode(m[1]), m[2]);
  m = pathname.match(/^\/api\/wish\/([^/]+)$/);
  if (m) return handleWish(req, res, safeDecode(m[1]), null);
  // __ROUTES_DISPATCH__
  res.writeHead(404);
  res.end('Not found');
}

// 启动恢复：服务重启（guava 深睡/保活重启）后，在途 running 任务永远不会回来——标失败并置节点失败，
// 让用户能重跑失败段，而不是节点永远转圈。queued 的 GPU 桩任务保持排队。
function recoverInterruptedJobs(store) {
  const data = store.load('jobs', seedJobs());
  let recovered = 0;
  for (const job of data.jobs) {
    if (job.status !== 'running') continue;
    job.status = 'failed';
    job.progress = 100;
    job.error = '服务重启，任务中断：请重新生成（失败段单独重跑即可）';
    job.updatedAt = nowIso();
    job.attemptLog.push({ accountId: job.accountId || null, accountName: '启动恢复', outcome: 'interrupted', reason: '服务重启时任务在途，已标失败' });
    recovered += 1;
    try {
      updateNode(store, job.nodeId, (n) => { if (n.status === 'running') { n.status = 'failed'; n.error = job.error; } }, job.projectId);
    } catch (e) { /* 节点可能已删 */ }
  }
  if (recovered) store.save('jobs', data);
  return recovered;
}

if (require.main === module) {
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.stack || e));
  process.on('uncaughtException', (e) => console.error('[uncaughtException]', e && e.stack || e));
  const recovered = recoverInterruptedJobs(store);
  if (recovered) console.error('[boot-recovery] 已标记 ' + recovered + ' 个中断任务为失败');
  // 许愿卡在 thinking（规划没跑起来就中断）→ 启动时重新规划，别让消息石沉大海
  try {
    const stuck = store.load('jobs', seedJobs()).wishes.filter((w) => w.status === 'thinking');
    for (const w of stuck) {
      setImmediate(() => {
        planWish(store, w.id).catch((e) => {
          try { updateWish(store, w.id, { status: 'failed', error: '规划失败：' + e.message }); } catch (e2) { /* 忽略 */ }
        });
      });
    }
    if (stuck.length) console.error('[boot-recovery] 重新规划 ' + stuck.length + ' 条卡住的许愿');
  } catch (e) { console.error('[boot-recovery] 许愿恢复失败: ' + e.message); }
  server.listen(PORT, HOST, () => {
    console.log('创作工作台已启动: http://' + HOST + ':' + PORT + ' (视频 ' + FILES.video + ' / 生图 ' + FILES.image + ' / 画布 ' + FILES.canvas + ')');
  });
  // 直连桥超时兜底：每 5 秒扫一次 awaitingPlan（另有 GET 时的惰性检查）
  setInterval(() => { checkBridgeTimeouts(store).catch(() => {}); }, 5000);
}

// __EXPORTS__
module.exports = {
  createFileStore, createMemoryStore, seedCanvas, emptyCanvas, seedAccounts, seedModels, seedJobs, seedProjects, seedAssets,
  nextId, parseContent, serializeContent, findNode, upstreamNodes, upstreamText,
  upstreamImage, upstreamStoryboardDuration, findPinnedAccountId,
  ensureProjects, loadProjects, resolveProjectId, loadCanvasOf, saveCanvasOf,
  computeCover, computeTextThumb, projectProgress, publicProject,
  nodeMediaType, downstreamTypes, upstreamTypes, branchLabel,
  validateConnectionTypes, validateConnection, validateNodeConnections, reachableIds, transitivePairBlock,
  CONNECTION_MATRIX, UPLOAD_DOWNSTREAM, GROUP_COLORS, NODE_RATIOS,
  collectComposeSegments, upstreamVideoNode,
  resolveFfmpeg, runProcess, probeMedia, materializeMedia, executeCompose, extractTailFrame,
  zhipuTts, zhipuVisionChat, edgeTts, edgeTtsGec, edgeTtsSsml, wsEncodeTextFrame, wsParseFrames,
  saveOutputBuffer, outputUrl, outputsDirOf, probeAudioDuration, resolveProviderImageUrl,
  sanitizeCanvas, sanitizeNode, sanitizeGroups, publicCanvas, groupFrameFromMembers,
  loadAssetsData, allAssetTags, sanitizeAssetTags, inferAssetType, sanitizeAssetInput, publicAsset, publicFolder,
  filterAssets, historyKey, historyTypeOfNode, collectHistory, filterHistoryItems, setHistoryStar, deleteHistoryItem,
  hasFilmHistoryJob, clearHistoryDeleted,
  saveDataUrlUpload, buildOptimizePrompt, optimizePromptText, ASSET_TYPES, ASSET_PRESET_TAGS,
  maskAccount, maskModel, sanitizeAccountInput, sanitizeModelInput,
  sanitizeAgentSettings, sanitizeSchedulerRules, isAuthorized,
  NODE_TYPES, PLATFORMS, PROVIDERS, PLATFORM_ALLOWED_REGIONS, GENERATABLE,
  ProviderError, classifyError, cooldownUntilFor, regionOk, accountUsable,
  withAccountLock, accountGapMs, ROUTES, routeChainFor, planForPlatform, downstreamNodes, upstreamReady, chainDownstream, accountLocks, dispatchProject,
  quotaExhausted, quotaResetPassed, dolaLimits, dolaLedgerOf, dolaQuotaExhausted, recordDolaQuota, markDolaQuotaExhausted, dolaQuotaSummary,
  STYLE_LOCK, buildReferenceNote, referenceVideoDataUrl, buildPrevBreakdownText, analyzePrevSegment, buildRelayPackage, isRelayPrimed, markRelayPrimed, CONTINUATION_RESTRICTION, ANCHOR_RESTRICTION, dolaDisabled, dolaPrecheck, chainKeyForNode, getChainPin, setChainPin, getChainModel, setChainModel, buildAnchorPack, anchorPrefixOf,
  jobIdempotencyKey, MAX_MANUAL_RETRIES, recoverInterruptedJobs, waitForJobTerminal, executingJobs,
  selectCandidates, pinnedCheck, recordAttempt, resolveKey,
  chatCompletion, zhipuImage, zhipuVideo, dolaImage, dolaVideo, dolaGenerate, refineDolaPrompt, ensureDolaSeeds, planGeneration, jobKindForNode,
  createJob, executeJob, attemptSequence, updateNode, updateJob,
  buildPlanningPrompt, parsePlanText, validatePlan, topoOrder,
  createWish, planWish, executeWish, executeWishRound, qaNodeMedia, parseLoopDecision, loopDecide, undoWish, publicWish, updateWish, plannerChat,
  PLANNERS, PLANNER_LABELS, PLANNER_KINDS, ACTION_TYPES, ACTION_VOCABULARY,
  sanitizePlannerPriority, autoLayoutCanvas, layeredLayout, groupGridLayout, LAYOUT_PARAMS, succeedJob, museApiChat, plannerLog,
  presetPlanners, defaultPlanners, plannersFromPriority, validatePlanners, sanitizePlanners,
  publicPlanner, publicAgentSettings, enabledPlanners, findPlanner, plannerIdOf, plannerLabelOf,
  seedBrain, appendBrainMessage, brainSessionOf, parsePlanReply, appendWishReply, fallbackAckReply, plannerApiConfig, apiPlannerChat, testPlanner,
  acceptPlan, tryPlanner, runPlannerChain, advanceAfterBridgeTimeout, checkBridgeTimeouts,
  submitBridgePlan, failBridgeWish, createWishFromPlan, buildPendingContext, ensureProjectRouting, stripStoryboardGeneration,
};
