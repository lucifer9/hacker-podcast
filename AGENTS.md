# AGENTS.md

**请始终使用简体中文和用户对话**

## 项目概述

Hacker Podcast — 基于 AI 的中文播客生成器，自动抓取 Hacker News 每日热门文章，生成中文摘要并转换为音频播客。运行于本机 Node.js（systemd + nginx），访问地址 `https://podcasts.koredump.org/hn-daily`。

## 技术栈

- **框架**: vinext (Vite-based Next.js) + React 19，`vinext start` 以 Node 服务器运行
- **语言**: TypeScript 严格模式 + Zod 运行时验证
- **样式**: Tailwind CSS 4 + shadcn/ui
- **状态管理**: `@tanstack/react-store`（stores/ 目录）
- **基础设施**: 本机 Node.js + ffmpeg + Scrapling CLI（`~/.local/bin/scrapling`），本地文件存储（`data/`），systemd user timer，nginx
- **包管理**: pnpm 11.6.0

## 开发命令

```bash
pnpm dev                    # vinext 开发服务器 (端口 3000)
pnpm build                  # 构建应用
pnpm start                  # 生产服务器 (vinext start)
pnpm typecheck              # tsc --noEmit 类型检查
pnpm lint:fix               # 自动修复 ESLint 问题 (优先使用)
pnpm workflow --date today  # 运行 workflow（tsx，读取 .env）；--date today|yesterday|YYYY-MM-DD，--if-missing，--today-after-utc-hour N
```

**验证变更顺序**: `pnpm lint:fix` → `pnpm typecheck` → `pnpm build`

### Lint 单个文件

```bash
npx eslint path/to/file.ts --fix
```

### 测试说明

- 没有引入测试框架，验证代码变更使用 `pnpm lint` / `pnpm typecheck` / `pnpm build`
- 少量纯函数单测用 Node 自带的 `node:test`（`pnpm test`，经 tsx 运行 `workflow/**/*.test.ts`）；`lint:fix` 会把 `node:test` 改成 `vitest`，测试文件里需保留 `test/no-import-node-test` 的 disable 注释
- workflow 端到端验证：`NODE_ENV=development pnpm workflow --date today`（只处理 1 篇文章，写入 development 环境数据）

## 项目结构

```
app/                    # App Router 页面 (页面组件默认导出)
├── page.tsx            # 首页
├── episode/[date]/     # 单集页面
├── rss.xml/            # RSS 订阅
├── sitemap.ts          # 站点地图
├── robots.ts           # robots.txt
└── layout.tsx          # 根布局
workflow/               # 工作流引擎 (抓取、AI 摘要、TTS、ffmpeg 合并)
├── cli.ts              # 命令行入口 (pnpm workflow)
├── index.ts            # runHackerNewsWorkflow
├── runner.ts           # 步骤执行器：重试、超时、checkpoint
├── prompt.ts           # AI 提示词
├── tts/                # TTS 多提供商适配（含 edge/ark/mimo/minimax/murf 等）
└── utils.ts            # 抓取与 ffmpeg 合并
deploy/systemd/         # systemd user unit（web 服务与定时任务）
components/
├── ui/                 # shadcn/ui (ESLint 忽略，勿手动修改)
└── podcast/            # 播客业务组件
stores/                 # TanStack Store 状态管理
hooks/                  # React 自定义 Hook
types/                  # TypeScript 类型定义
├── *.d.ts              # 全局声明 (无需 import/export)
└── *.ts                # 显式导出的类型
lib/                    # 工具函数（storage.ts 为本地文件存储，env.ts 读取环境变量）
config.ts               # 应用配置 (播客信息、站点设置)
vite.config.ts          # Vite + vinext 配置
next.config.mjs         # basePath (/hn-daily) 与重写规则 (/blog.xml → /rss.xml)
.env.example            # 环境变量模板（.env 不入库）
```

## vinext 关键差异 (非标准 Next.js)

vinext 在 Vite 上重新实现 Next.js API (~94% 覆盖率)，编码时需注意：

1. 构建使用 Vite，配置在 `vite.config.ts` 中，**不支持 webpack/Turbopack**
2. 服务端环境变量通过 `process.env` 读取（`import process from 'node:process'`），必填项用 `lib/env.ts` 的 `requireEnv`；`vinext start/dev` 会自动加载 `.env`
3. `next/image` 无构建时优化，远程图片推荐 `@unpic/react`（若需要）
4. `runtime` 和 `preferredRegion` 路由段配置被忽略
5. CLI 命令: `vinext dev` / `vinext build` / `vinext start`
6. `basePath` 为 `/hn-daily`：`next/link`、`redirect()` 会自动加前缀；metadata、`<Image>` 等需要绝对地址时用 `lib/seo.ts` 的 `getAbsoluteUrl`
7. `tsconfig.json` 中 `next/*` 路径别名映射到 vinext 的 shim 实现

## Workflow 架构要点

- **触发**: systemd timer，`hn-daily-generate.timer` 每天 06:00 CST（22:00 UTC）以 `--date today` 生成当天（UTC），赶在 08:00 CST 前被播客客户端抓取；`hn-daily-recover.timer` 每天 16:00 CST 以 `--date yesterday` 补跑缺失的同一期；两者都带 `--if-missing`，`flock` 保证同时只运行一个。生成定时器不设 `Persistent`，避免重启机器后在下一个 UTC 日补跑成错误日期；但 systemd 按上次触发时间排下一次（与 `Persistent` 无关），定时器停掉再启动（`disable`/`enable`、`stop`/`start`）会立刻补跑错过的那次，所以 workflow 单元带 `--today-after-utc-hour 20`：`--date today` 在 20:00 UTC 之前启动就跳过，交给 recover 补；暂停定时器后要在 08:00 CST（00:00 UTC）前恢复才会补出当天节目，否则等 16:00 CST 的 recover。RSS 路由为 `force-dynamic`，每次请求现读，节目生成后下一次抓取即可拿到
- **Checkpoint**: 每步结果存于 `data/runs/{env}/{date}/steps/`，失败重跑时复用。成功后 production 把整个目录移到 `data/run-archives/{env}/{date}/`（含分段音频，供排查内容；移走后再跑同一天会全部重新生成），dev 直接删除；production 的 `runs/` 与 `run-archives/` 只保留最近 `keepRunDays`（7）天
- **截断检查**: 所有 `generateText` 步骤 `finishReason` 不是 `stop` 就抛错重试（思考模型推理会占掉 `OPENAI_MAX_TOKENS` 的大半，台本曾被截在半句）
- **开发模式**: `NODE_ENV != production` 时只处理 1 篇文章（生产 10 篇）
- **播报格式**: 单人女声播报（主播冰冰，资深记者，自我认知是“科技、商业和文化交汇点的观察者”；2026-12-20 之前是男主播阿迪）。台本每个非空行是一段，workflow 逐段用女声（`WOMAN_VOICE_ID`）合成；行首出现 `男:`、`女:` 等说话人标记视为格式错误，在生成步骤重试。旧节目的双人台本仍按原样展示
- **合成前改写（`workflow/tts/spoken.ts`）**: 送 TTS 的文本与网站台本分开。多音字按 `tts/pronunciation.ts` 的词表换成读音唯一的同音字（规则取自 @aiti-ai/tts-polyphone 并筛选；voxcpm2 关闭；qwen/qwen-colab 换字后把整个原词包上中文引号，如“音乐”→`“音越”`，否则 Qwen3-TTS 常把换过字的词断错，ASCII 引号效果略差；qwen/qwen-colab 另给会被拆开念的词（`quotedTerms`，如“大语言模型”曾被念成“大 / 语言模型”）加引号、不换字；其余提供商只换字），只在 `Intl.Segmenter` 分词边界上匹配，避免“很多行为”这类跨词误改；“一行”只在全集出现“僧一行/一行禅师/张遂”等上下文时读 xíng。4 个字母以上、能拼读的全大写英文词改成首字母大写（`NVIDIA`→`Nvidia`），其余缩写保持逐字母念；“〇”写成“零”（所有提供商；Qwen3-TTS 常读错“〇”，2026-12-23 一期的“二〇〇〇年九月”转写成“二郎郎连九月”，三句各合成 8 次的对比里“〇”有 11 条转写异常、“零”没有；也不要改成“2000 年”，会念成“两千年”）；去掉书名号。替换字与原字等长，在原文分词结果上定位（引号在拼接时加），实际改写会打到日志 `spoken rewrites`
- **多音字标注（`workflow/annotate.ts`、`tts/annotations.ts`）**: 规则表只看词面，“看着陆地”写风景读 zhe、讲飞行读 zhuó 这类要看上下文的读音交给 LLM。合成前单独调用一次（步骤 `annotate pronunciation`，前两次用 `OPENAI_THINKING_MODEL`，之后用主模型，提示词 `pronunciationPrompt`），把带段号的台本交给模型，返回 `{paragraph, context, word, reading, spoken}` 的 JSON 数组；`context` 是段内只出现一次的原文片段，用来定位同一写法的某一处。代码用 `pinyin-pro` 逐字校验：标注读音须是原字的读音之一，替换字须是 GB2312 一级常用字且只有这一个读音（同音同调），不合规的丢掉并打 warn（`pronunciation note dropped`）。采用的标注不受分词边界限制，与规则表重叠时规则表优先，不加引号（标注多是“那行”这类非词片段，试听里“那航”加引号后三次有两次把重音放在“航”上，不加引号好一些）；Colab 与兜底引擎共用同一份标注，主提供商不换字（voxcpm2）时不调用。checkpoint 存原始标注，校验每次重算；三次都失败就只用规则表继续合成。提示词要求只标读音靠上下文决定的地方：首版让模型标所有“非常见读音”，一期标了约 30 处（“要求”“处理”“参与”等合成模型本来就读得对，还挑了“鄝”“毪”这类生僻字），收紧后 2026-12-17～20 四期共 3 处：“老子”“那行（háng）提示”“失速跟着陆”，三处原文试听都读错了；“权重”“长得很像”“几千行”合成模型本来就读对，已作为反例写进提示词；耗时约 30～60s
- **TTS 提供商**: 默认 Edge TTS，支持 `ark`、`mimo`、`minimax`、`murf`、`qwen`、`qwen-colab`、`voxcpm2`、`volcengine` 等
- **Colab 整期合成（`qwen-colab`、`voxcpm2`）**: 不逐段调用，整期批量合成。`workflow/tts/colab-episode.ts` 每次尝试用本机 Colab CLI（`colab --auth=adc`，依赖 `~/.config/gcloud/application_default_credentials.json`；封装在 `workflow/colab.ts`）新开会话，上传引擎目录里的 `setup.sh`、`job.py` 和 `jobs.json`、参考音，远端装环境并合成，把分段与 `manifest.json` 打包取回后释放会话；`job.py` 按每字 0.12s 检查截断并换种子重试，仍过短就整次失败（qwen-colab 另有转写检查，见下条）。参考音的文本放在同名 `.txt`，换参考音时也要配上。`colab new` 失败一律退出码 1，按输出分类（`classifyNewSessionFailure`）：`COLAB_GPUS` 里的型号用各自的会话名 `hn-<env>-<date>-<gpu>`（如 `hn-production-2026-12-20-l4`）同时申请，用最先拿到的，其余请求取消、已拿到的释放；colab CLI 在服务端分配完成后才在本机记下会话名，被取消或超时的申请可能在服务端留下无名分配（`colab sessions` 里显示为 `[?]`），申请后和释放会话时都会停掉本进程开始后出现的、型号在 `COLAB_GPUS` 里的无名分配（进程开始前就有的不动）；都没有空闲时每 10 分钟一轮；账号无权限的型号跳过；鉴权失效、参数错误或所有型号都无权限时不再重试，直接用兜底；与 `TTS_FALLBACK_PROVIDER` 的竞速规则在 `workflow/race.ts`：Colab 连续 3 轮失败后兜底同时开跑，Colab 先完成就取消兜底；兜底先完成时 Colab 若已在合成最多再等 20 分钟，否则用兜底。一期只用一个引擎的分段，选用结果存为一个 checkpoint（`synthesize audio segments <provider>`）。进程收到 SIGTERM/SIGINT 时会释放会话；若日志出现“释放会话失败”，先 `colab --auth=adc sessions` 查看，再 `colab --auth=adc stop -s <会话名或 endpoint>`
- **qwen-colab（Colab GPU 上的 Qwen3-TTS 原版，生产使用）**: `workflow/tts/qwen-colab/`：`setup.sh` 用 uv 建 Python 3.12 venv，固定 `qwen-tts==0.1.1`（自带 transformers 4.57.3）与 torch 2.16.0，另装 `openai-whisper==20250625`、`pypinyin`、`soxr` 作转写检查；`job.py` 加载 `Qwen/Qwen3-TTS-12Hz-1.7B-Base`（bf16、sdpa），参考音连同文本作 ICL 前缀克隆，`language='Chinese'`，8 段一批合成，输出 24kHz WAV；整段合成时常把句号连着念过去（2026-12-19 一期段内标点 296 处只停了 146 处，Fish S3 Pro 停了 302 处），所以 `audio.ts` 按句末标点把每段拆成句子送去合成（`tts/sentences.ts`），取回后每句裁掉首尾静音、按 0.4s 间隔拼回段落（对照试听比较过 0.3s/0.4s），转写检查也就落在每句的首尾；L4 上合成约为实时的两倍速。每段合成后用 Whisper large-v3 转写，比对首尾各 2 个汉字的模糊拼音（无调、不分前后鼻音与平翘舌，英文、数字和儿化的“儿”不参与；中文数字和“百分之”也算数字，因为 Whisper 多写成“9月”“65%”，念对了反而会被判不符，代价是首尾的数字被吞掉时查不出来），对不上就与过短的段一起换种子重试；一直对不上不算失败，保留首尾对上最多的一次，记入 `manifest.json` 的 `asr_mismatch` 并打 warn 日志（Whisper 会漏转“嗯”这类语气词，可能误报）。模型偶尔在句末一个字刚出声时就收尾（2026-12-22 一期“拿眼睛看”的“看”只有 0.06s），Whisper 仍会照常写出这个字，所以另用 torchaudio 的 MMS_FA 对每句最后 2 秒做强制对齐，末字短于 0.11s（中位数约 0.18s）也换种子重试；“了、的、儿”等句末多读轻声的字和英文、数字结尾不查；一直过短不算失败，保留末字最长的一次，记入 `short_final` 并打 warn。参考音为 `deploy/qwen-colab/host-ref.wav`（用户提供的女声新闻朗读片段，27.9s，`QWEN_COLAB_REF_AUDIO` 可换）；**参考音必须以完整句子结尾**：原片段停在半句“以爱情为”时，ICL 续写会吞掉句首的“好，”“嗯，”（36 条里 6～7 条，还出现过把“为”带进句首），裁到“身心尚未成熟。”后降到 1 条。2026-12 对比试听：女声稳定（本机 C 版 qwen 的女声曾不稳定）；Fish S3 Pro 效果最好，但要走付费 API；IndexTTS-2.5、MOSS-TTS 与 VoxCPM2 相当且慢；词表之外的多音字（“头发长了”“老子”“每一行文字”）仍可能读错
- **Colab 转写工具（`pnpm colab-asr manifest.json`）**: 排查 TTS 时手动用。`manifest.json` 为 `[{"audio": "a.wav", "text": "期望文本，可省略"}]`（路径相对 manifest），在 Colab 上用 openai-whisper large-v3 转写，报告写到 `<名字>.asr.json`，带 `headOk`/`tailOk`/`cer`；L4 上 72 条短句约 3 分钟（含装环境、加载模型）。代码在 `workflow/tools/colab-asr/`。不用 faster-whisper（CTranslate2 wheel 需要的 CUDA 比 Colab 驱动新）和 transformers 4.57.3 的 Whisper（cross-attention 缓存每步拼接，L4 上 OOM）
- **voxcpm2（Colab GPU 上的 VoxCPM2）**: `workflow/tts/voxcpm2/`：`setup.sh` 用 uv 建 Python 3.12 venv，固定 torch 2.8.0 cu128、flash-attn 2.8.3 预编译 wheel 并校验 sha256、nano-vllm-voxcpm 2.0.5，再下载 openbmb/VoxCPM2 BF16 权重；`job.py` 并发合成，最多 16 段同时 decode，否则 L4 显存溢出，输出 48kHz FLAC，L4 上一期约 4～5 分钟。克隆参考音为 `deploy/voxcpm2/host-ref.wav`（Edge Yunyang，阿迪的男声，与冰冰的人设不符；改回 voxcpm2 时用 `VOXCPM2_REF_AUDIO` 指向女声参考音）；参考音同时作音色参考和带文本的续写前缀，扩散步数 `inference_timesteps=25`（默认 10 时有轻微抖动；对比试听里这组最好，也只有它把“老子”按人名读对）。同音字替换对 VoxCPM2 关闭（原文能读对，换字反而读错），也不做 wetext 数字归一化（会把 `C-22` 读成“C负二十二”）。与 Qwen3-TTS 比，句间停顿偏少、句内偏急
- **qwen（本机 Qwen3-TTS）**: 引擎在 `~/qwen3-tts`（`make blas` 编译，1.7B CustomVoice + `--int8`）；男声为 Edge Yunyang 的 x-vector 克隆（`voices/yunyang.bin`），女声与 qwen-colab 同为冰冰（`voices/bingbing.bin`，用 `qwen3-tts-1.7b-base` 从参考音提取：`./qwen_tts -d qwen3-tts-1.7b-base --ref-audio voices/bingbing_ref.wav --save-voice voices/bingbing.bin`）。一个 `--serve` 进程只能加载一种克隆声音，所以男女各一个 systemd 服务（`hn-daily-tts-man` 端口 18090、`hn-daily-tts-woman` 端口 18091）；单人播报只用女声，workflow 单元只 `Wants=` 拉起女声服务（作 Colab 提供商的兜底），男声服务保留但不再启动；服务在 workflow 结束后 `StopWhenUnneeded` 停止；`MAN_VOICE_ID`/`WOMAN_VOICE_ID` 填服务地址（默认即上述端口）。单元启用 `QWEN_SD_INT8=1`（Neoverse-N1 实测 RTF 2.0 → 1.86），一期约 28～32 分钟。女声服务另加 `--emo-ref voices/bingbing_ref.wav`（即 `deploy/qwen-colab/host-ref.wav`，文本在同名 `.txt`，须与单元里的 `--emo-ref-text` 一致）作 ICL 前缀（参考音比旧的 xiaoxiao 长近一倍，每句多花几秒），稳住短句的音高与语速，并设 `QWEN_BLAS_OWN=0`（服务默认把 OpenBLAS 限为 1 线程，ICL 前缀的 talker prefill 会卡在单核）。`~/qwen3-tts` 是 fork `lucifer9/qwen3-tts`（remote `origin`，原仓库 `gabriele-mastrapasqua/qwen3-tts` 为 `upstream`）的 `local/hacker-podcast` 分支，在上游 `ef339be` 之上有三个本地提交；跟进上游时 `git fetch upstream && git rebase upstream/main`，再 `make blas` 并 `git push --force-with-lease`：`qwen_tts_server.c` 监听地址改为 `127.0.0.1`（上游固定 `0.0.0.0`）；`qwen_tts.c`/`qwen_tts.h` 把 `--emo-ref` 的参考音频编码缓存到 ctx 的 `emo_ref_codes`（上游每个请求都在单核上重新编码，一句约 90s）；`qwen_tts.c` 在 ICL 模式下先用参考音频末尾 72 帧预热流式 decoder 并丢弃输出（上游 Python 同样把 ref 与生成的 codes 一起解码），否则首字只有几帧底噪作上下文，句首第一个字偶尔失真，`QWEN_ICL_PRIME_FRAMES=0` 可恢复原行为；预热后首个生成帧开头仍残留约 40ms 参考音频尾部的能量（女声句首爆音），故再裁掉 1 帧（80ms），`QWEN_ICL_TRIM_FRAMES` 可覆盖。本机引擎句间停顿随种子波动很大（同一段一个种子有 6 处 1.0～1.7s 停顿），`qwen.ts` 收到音频后用 ffmpeg `silenceremove` 把超过 0.4s 的停顿压到约 0.4s（ffmpeg 8 保留的最长静音约为 `stop_duration + stop_silence`）；talker 偶尔在句中句号处提前采样到 EOS、只念出前半句，`workflow/tts/qwen.ts` 按每字至少 0.12s 检查时长，过短就抛错，由分段步骤换种子重试
- **文章抓取**: 按 Firecrawl（有 key 时）→ Jina → Scrapling `get` → Scrapling `fetch`（隐身浏览器）依次兜底；正文与评论任一成功即可，均失败则跳过该文章（至少保留 1 篇）。正文取 markdown，截断到 20 万字符；评论页取原始 HTML，用 cheerio 解析出层级、作者和正文，渲染成缩进的嵌套列表（markdown 转换会丢掉 HN 的回复层级，链接还让字符数翻倍），超过 80 万字符时按层级取舍：先保留全部顶层评论，再按排名逐层加入回复
- **重试**: 4xx（除 408/429）与 AI SDK `isRetryable: false` 的错误直接失败，不重试
- **音频合并**: 本机 `ffmpeg` concat，统一重新编码为 `libmp3lame -q:a 5`
- **保留策略**: 列表/sitemap 展示最新 `keepEpisodes`（30）期、RSS 展示 `rssEpisodeCount`（10）期，均按已有节目计；workflow 成功后删除更早节目的内容与音频
- **内容路径**: `data/articles/{env}/{date}.json`
- **音频路径**: `data/audio/{yyyy}/{mm}/{dd}/{env}/hacker-podcast-{date}.mp3`，生产由 nginx 以 `/hn-daily/static/` 直接提供

### Workflow 所需环境变量

| 变量                                         | 说明                                                         | 必须 |
| -------------------------------------------- | ------------------------------------------------------------ | ---- |
| `OPENAI_BASE_URL`                            | LLM API 基础 URL                                             | ✓    |
| `OPENAI_API_KEY`                             | LLM API Key                                                  | ✓    |
| `OPENAI_MODEL`                               | 主模型                                                       | ✓    |
| `OPENAI_HEADERS`                             | 额外请求头，JSON 对象，如 `{"x-opencode-session":"..."}`     | -    |
| `OPENAI_THINKING_MODEL`                      | 思考模型（可选，用于播客/博客内容）                          | -    |
| `OPENAI_THINKING_REASONING_EFFORT`           | 思考模型的 `reasoning_effort`，如 `medium`；不填由服务端决定 | -    |
| `OPENAI_MAX_TOKENS`                          | 台本与博客生成的输出上限（含推理 token），默认 4096          | -    |
| `JINA_KEY`                                   | Jina API Key（文章抓取备用）                                 | -    |
| `TTS_PROVIDER`                               | TTS 提供商，如 `ark`（默认 edge）                            | -    |
| `TTS_FALLBACK_PROVIDER`                      | Colab 提供商（qwen-colab、voxcpm2）的兜底提供商，如 `qwen`   | -    |
| `COLAB_GPUS`                                 | Colab 提供商申请的 GPU，默认 `L4,A100`                       | -    |
| `QWEN_COLAB_REF_AUDIO` / `VOXCPM2_REF_AUDIO` | qwen-colab / voxcpm2 的参考音路径                            | -    |
| `TTS_API_KEY` / `TTS_API_URL` / `TTS_API_ID` | TTS 凭证和接口配置                                           | -    |
| `TTS_MODEL`                                  | TTS 模型；ark 默认 `seed-tts-2.0`，mimo 默认 `mimo-v2.5-tts` | -    |
| `MAN_VOICE_ID` / `WOMAN_VOICE_ID`            | 声音 ID；qwen 为对应服务地址，如 `http://127.0.0.1:18090`    | -    |
| `AUDIO_SPEED`                                | 语速；edge 为 SSML 相对值如 `+10%`，ark/qwen 使用倍率        | -    |

站点变量：`NEXT_PUBLIC_BASE_URL`（构建时内联）、`NEXT_STATIC_HOST`（必填）、`NEXT_TRACKING_IMAGE`（可选）、`DATA_DIR`（默认 `./data`）。完整模板见 `.env.example`。

## 代码风格规范

### 格式化

- 2 空格缩进，LF 换行，UTF-8 编码
- ESLint 使用 `@antfu/eslint-config` (含 formatters + react + better-tailwindcss)
- ESLint 忽略: `components/ui/**/*`、`.codex/**/*`
- 预提交钩子: simple-git-hooks → lint-staged → `eslint --fix`

### 导入规范

```typescript
// 类型导入始终使用 import type
import type { Episode, PodcastInfo } from '@/types/podcast'
// 顺序: 类型导入 → 外部依赖 → 内部模块 (ESLint 自动排序)
import { generateText } from 'ai'
import { cn } from '@/lib/utils'
// 路径别名: @/ 映射到项目根目录
```

### TypeScript 规范

- **严格模式**，禁止 `any` / `as any` / `@ts-ignore`
- 接口 (`interface`) 优先于 `type alias`
- 导出命名函数，非箭头函数赋值
- 全局类型放 `types/` 目录 (`.d.ts` 全局声明，`.ts` 显式导出)

### React 组件

- 客户端组件必须标记 `'use client'`
- 业务组件使用**命名导出**
- 页面组件使用**默认导出** (App Router 约定)
- 样式用 `cn()` 合并 Tailwind 类名

### Console 规范

```typescript
// 禁止 console.log，允许 console.info / console.warn / console.error
console.info('allowed') // ✓
```

### 错误处理

```typescript
// try-catch + console.error，workflow 步骤配合重试
try {
  const result = await someAsyncOperation()
}
catch (error) {
  console.error('操作失败', error)
  throw error
}
```

### 存储与环境变量

```typescript
import { requireEnv } from '@/lib/env'
import { articlePath, readJsonFile } from '@/lib/storage'

const staticHost = requireEnv('NEXT_STATIC_HOST')
// ISR 重验证（Node 服务器使用内存缓存）
export const revalidate = 600
```

## 重要注意事项

1. **这不是标准 Next.js** — 使用 vinext，命令为 `vinext dev/build/start`
2. **部署** — `pnpm build` 后 `systemctl --user restart hn-daily-web`；nginx 配置在 `~/work/nginx_stream.conf`（SNI 分流）与 `~/work/nginx_http.conf`
3. **构建容错** — TypeScript 错误不会阻断构建，但 `pnpm typecheck` 会报错
4. **勿修改 `components/ui/`** — 由 shadcn/ui 生成，ESLint 已忽略
5. **`next.config.mjs` 仍有效** — vinext 读取此文件中的 `basePath` 与 `rewrites` 配置
