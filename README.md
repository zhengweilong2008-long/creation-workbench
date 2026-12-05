# 创作工作台 (Creation Workbench)

AI 视频 + 生图 + 无限画布的**执行工作台（三合一）**：一个应用，三个区——
🎬 **视频**：项目 / 分镜 / 生成任务 / 成片与验收；
🖼 **生图**：项目 / 生图任务 / 提示词 / 参考图 / 成图 / 交付 + 画廊；
🧩 **画布**：无限画布节点编排（文本/图像/视频/模型/压缩/分镜/账号七类节点）、
账号池统一调度、服务端真实生成（DeepSeek 文本、智谱生图/生视频）、许愿代理。

视频/生图区只做记录与跟踪；画布区的真实生成在服务端调供应商 API，
密钥只从环境变量读，数据文件里只存环境变量名。GPU 类后端（Kaggle/魔搭/Colab）
与登录态平台（豆包/即梦）为第二阶段：画布发任务后诚实排队，由 Muse 驱动。

由视频工作台与生图工作台合并而成，同一套零依赖 Node.js 做法。

## 本地运行

```bash
cd creation-workbench
npm install   # 零依赖，这步很快
npm start     # 默认 http://0.0.0.0:3000
```

打开 http://localhost:3000 ，顶部有三个页签：视频、生图、画布。

健康检查：`curl http://localhost:3000/api/health` → `{"ok":true,...}`

测试：`npm test`（node:test，调度/脱敏/许愿大脑列表/聚合/id 权威等 35 例）。

## 数据

- 视频数据存在 `video.json`，生图数据存在 `image.json`；画布为多项目存储：
  `projects.json`（项目索引：名称/封面/成片进度）+ `canvases/<projectId>.json`
  （每项目一份画布：节点/连线/编组/视口）。旧单画布 `canvas.json` 首次启动自动迁移为
  第一个项目「未命名项目 1」（旧文件保留不删，可回滚）。另有 `accounts.json`
  （账号池+调度规则）、`models.json`（模型配置+代理设置）、`jobs.json`（生成任务+许愿记录）。
  合成成片/音频/上传素材/尾帧产物存在 `outputs/`（随机文件名，经 `/api/outputs/:file` 下载）。
  每次保存都是原子写（先写临时文件再改名）。
- 每个区右上角“导出备份”可下载该区 JSON；“导入”可恢复该区。建议每周各导一份备份。
- 环境变量：`PORT`（默认 3000，Uppcoder 会自己给），
  `VIDEO_DATA_FILE` / `IMAGE_DATA_FILE` / `CANVAS_DATA_FILE` / `ACCOUNTS_DATA_FILE` /
  `MODELS_DATA_FILE` / `JOBS_DATA_FILE` / `PROJECTS_DATA_FILE`（默认同目录同名 JSON），
  或 `DATA_DIR` 统一指定目录（`canvases/`、`outputs/` 也在其下；可用 `CANVASES_DIR` /
  `OUTPUTS_DIR` 单独覆盖）。`FFMPEG_PATH` 可指定 ffmpeg 路径（默认系统 ffmpeg，
  缺失时用 npm 依赖 `ffmpeg-static` 自带二进制）。`PUBLIC_BASE_URL`（可选）：部署公网地址，
  视频续接抽尾帧时用作参考图 URL（不设则以 data URL 传给模型）。
- 画布生成密钥（在 Uppcoder 环境变量里设置，**不要写进代码或聊天**）：
  `DEEPSEEK_API_KEY`（DeepSeek 文本+许愿大脑）、`ZHIPU_API_KEY`（智谱生图兜底/看图 GLM-4V/语音 GLM-TTS）。
  账号/模型里的 `credentialRef` 存的就是环境变量名，可改成别的名字。
- 生成后端口径：**生图默认 Dola Seedream**（经 Dola 池网关，`DOLA_GATEWAY_URL`，默认 `http://127.0.0.1:18080`），
  Dola 不可用时降级智谱 CogView 免费生图并在节点上注明；**生视频只走 Dola Seedance，不降级智谱**，
  Dola 不可用时明确报错（额度用完/版权拦截/内容审核/网关未运行都会写清原因）。
  Dola 池是本机服务（浏览器登录态+隧道），Uppcoder 线上要能生成必须让 `DOLA_GATEWAY_URL` 指向可达的池网关；
  不可达时视频会按口径明确报错、图片降级智谱。Dola 免费账号有每日视频额度，超额后当日视频生成会报额度用完。
- 许愿大脑密钥（同样只放服务端环境变量）：大脑列表里每个 API 大脑的 `credentialRef`
  指向一个环境变量。预置：`MUSE_API_KEY`（Muse 账号 API，可选 `MUSE_API_BASE`/`MUSE_API_MODEL`
  覆盖其地址/模型，如 muse2api）、`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、
  `GEMINI_API_KEY`、`ZHIPU_API_KEY`（智谱 GLM 大脑）。自定义大脑可填任意环境变量名；
  变量没设的大脑许愿时自动跳过并在日志里注明。
- `ACCESS_TOKEN`（可选，强烈建议设置）：设置后所有写接口与生成/许愿接口要求请求头
  `x-access-token`；前端首次写入被拒时会弹窗让你输入令牌，只存在本机浏览器。
- 接口：`GET /api/health`、`GET/POST /api/video/state`、`GET/POST /api/image/state`、
  `GET/POST /api/projects`、`PUT/DELETE /api/projects/:id`（改名/删项目连带删画布，列表带成片进度与封面）、
  `GET/POST /api/canvas/state?projectId=`（无参数=第一个项目；保存回 `illegalEdges` 非法连线计数）、
  `POST /api/upload`（base64 上传素材落 outputs）、`GET /api/outputs/:file`（产物下载，支持 Range）、
  `GET/POST /api/accounts`、`PUT/DELETE /api/accounts/:id`、
  `GET/POST /api/models`、`PUT/DELETE /api/models/:id`、`GET/POST /api/scheduler/rules`、
  `POST /api/generate`、`GET /api/jobs`、`GET /api/jobs/:id`、
  `POST/GET /api/wish`（带 `plan` 字段为聊天直达）、`POST /api/wish/:id/confirm|undo|stop`、`GET/POST /api/agent/settings`（含可配置大脑列表 `planners`，只回 env 名+`hasCredential`）、`POST /api/agent/planners/:id/test`（大脑连通测试）、Muse 直连桥 `GET /api/agent/pending`、`POST /api/agent/wishes/:id/plan|fail`（全部走令牌门）。

## 画布区说明

- 节点：文本/图像/视频/模型/压缩/分镜/账号/音频/视频合成/上传素材。长按空白、右键或红色「＋」加节点；
  连线受上下游分支矩阵约束（视频续接/反推/合成、图片图生视频、合成只进不出等），非法连线保存时丢弃并计数、
  生成与许愿执行时明确报错。视频合成节点按 `segmentOrder` 用 ffmpeg 真拼接上游视频段（统一转码后 concat，
  上游音频作背景轨混入），成片落 `outputs/` 并回填总时长；音频节点走智谱 GLM-TTS（无密钥时 Edge TTS 兜底，
  非官方接口）；文本节点接图片上游时走 GLM-4V 看图；视频节点接上游视频时抽尾帧续接。
  从右侧圆点拖线到目标节点任意位置松手即可连线（端口命中区 28px），点圆点再点
  目标节点也能连；点连线可改道/删除；双指捏合缩放；抓手模式只看不改。
- 上游聚合：分镜贡献画面描述+台词，压缩贡献压缩后文本，文本/模型贡献结果或提示词；
  视频节点自动取上游图片作参考图、上游分镜时长作生成时长。
- 账号节点：把账号池账号放到画布上，连到生成节点即固定用该账号——账号缺失/停用/
  平台或地区不匹配/额度耗尽时任务直接失败并说明原因，绝不静默换号。
  未绑定时走调度器：地区匹配 + 额度>0 + 未冷却 + 已启用，最少使用优先
  （可改按池子顺序/轮询/首选账号）；额度错误冷却到重置时间、鉴权错误冷却 24 小时、
  临时错误短冷却，失败自动换下一个账号整任务重跑；视频主平台全灭时一次性降级智谱。
- 许愿：右侧抽屉（手机为底部抽屉）写一句话，大脑规划建节点/连线/排分镜/整理布局/删节点/触发生成；大脑只出规划，生成走账号池；
  先确认模式先出方案等你点确认，自动模式直接执行；生成按拓扑序逐个等完成；
  每次许愿留动作日志，执行前整图快照，「撤销本次」一键恢复。
- 许愿大脑可配置（设置面板「许愿大脑」区）：预置 Muse 直连 / Muse 账号 API / DeepSeek / OpenAI / Claude / Gemini / 智谱 GLM，
  也可添加任意 OpenAI 兼容 API；列表顺序即优先级，按顺序依次尝试——直连超时、API 未配密钥/HTTP 错误/解析失败都记日志并自动切下一个，
  全部失败许愿才标失败。每个大脑可启用/停用、上移/下移、编辑名称与接口、点「测试」验连通。`plannerUsed` 记录最终成功的大脑名。
  代理设置（大脑列表/直连超时/默认模式/默认分镜帧数/系统指令）全部真实接线。

## 部署到 Uppcoder Spark（免费档）

前提：Spark 已激活（€0/月、无到期日），含 1 个应用 + 1 个数据库。v1 不用数据库。
**这个合并版只占 1 个应用位**，正好是视频工作台和生图工作台原来要抢的那一个。

1. 把代码推到一个 GitHub 仓库（公开或私有均可），或用 Uppcoder 的上传功能直接传 `creation-workbench` 文件夹。
2. Uppcoder 面板 → 新建应用 → 选 Node.js → 接入上面那个仓库（或上传的代码）。
3. 启动命令：`npm start`（package.json 里已有）。
4. 端口：不用手动设，应用监听 `process.env.PORT`，Uppcoder 会注入；本机测试用 3000。
5. 数据库：v1 不选。以后数据量大了再启用免费 Postgres，把两个 `readState`/`writeState` 换成数据库读写；TigerData 试用（26 天）到期前须把数据迁到 Neon 免费版。
6. 在 Uppcoder 环境变量里设置 `DEEPSEEK_API_KEY`、`ZHIPU_API_KEY`、`ACCESS_TOKEN`（画布生成与写保护需要）。
   依赖含 `ffmpeg-static`（合成拼接用，安装时下载约 30MB 二进制）；若平台装不上，可装系统 ffmpeg 并设 `FFMPEG_PATH`。
   注意 `DATA_DIR` 持久化：`projects.json`/`canvases/`/`outputs/` 都在数据目录下，平台若重建容器需确认数据卷保留，否则项目与成片会丢。
7. 部署完检查：
   - 打开应用给的 HTTPS 地址，应看到顶部“视频 / 生图 / 画布”三个页签；视频区 4 个项目，生图区 4 个项目，画布区有示例流。
   - `https://<你的地址>/api/health` 返回 `{"ok":true}`。
   - 在手机上改一个任务状态，刷新页面，改动还在（说明写入磁盘成功）。
   - 画布区点文本节点「生成」，应秒出 DeepSeek 结果；图片/视频节点出智谱结果。

## Uppcoder Spark 限制对照

| 限制 | 影响 |
|---|---|
| 2GB 内存 | 本应用常驻约 50–100MB，够用。 |
| 2GB 磁盘 | 两个 JSON 只有几 KB，参考图与成图只存链接不存文件，够用。不要往容器里传图片/视频文件。 |
| 500 CPU 秒/天 | 纯 HTTP 读写，每次请求几毫秒；个人使用一天几百次操作也远不到上限。 |
| 无 GPU | 画布的秒出类生成走供应商 API（DeepSeek/智谱），不需要 GPU；GPU 类节点诚实排队，由 Muse 在 Kaggle/魔搭/Colab 上驱动（第二阶段）。 |
| 条款 7.1 禁隧道/代理/VPN | 本应用不含任何隧道、代理、VPN 代码；账号的地区出口由 Muse 侧隧道体系提供，工作台只记录地区字段做调度筛选。 |
| 容器重启 | 若 Uppcoder 重启容器且磁盘不持久，JSON 数据可能丢失——所以每周导出备份；长期方案是接免费 Postgres。 |
| 访问控制 | 设置 `ACCESS_TOKEN` 后写接口有令牌门；GET 接口仍开放（与旧行为一致），不要公开分享链接。 |

## 功能

- 视频区：项目列表（新建 / 改名 / 改状态 / 写备注铁律 / 删除）；每个项目：分镜（标题、状态、说明、视频提示词、参考图链接）、生成任务（模型、状态：待排队/生成中/已完成/失败、结果备注）、成片（文件/链接、验收：待验收/已通过/不通过）。
- 生图区：项目列表；每个项目：生图任务（模型默认 Qwen-Image-2.1（Colab）、提示词、参考图链接、成图链接、备注、交付：待发/已发给用户）；画廊集中展示已完成且有成图链接的任务。
- 切换页签不丢位置：回到视频区还是原来打开的项目，生图区还是原来的列表/详情/画廊。
- 修改后自动保存（防抖 600ms），右上角显示保存状态；导出/导入按区独立，互不覆盖。
