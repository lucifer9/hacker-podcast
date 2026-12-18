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
pnpm workflow --date today  # 运行 workflow（tsx，读取 .env）；--date today|yesterday|YYYY-MM-DD，--if-missing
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

- **触发**: systemd timer，`hn-daily-generate.timer` 每天 06:00 CST（22:00 UTC）以 `--date today` 生成当天（UTC），赶在 08:00 CST 前被播客客户端抓取；`hn-daily-recover.timer` 每天 16:00 CST 以 `--date yesterday` 补跑缺失的同一期；两者都带 `--if-missing`，`flock` 保证同时只运行一个。生成定时器不设 `Persistent`，避免错过后在下一个 UTC 日补跑成错误日期。RSS 路由为 `force-dynamic`，每次请求现读，节目生成后下一次抓取即可拿到
- **Checkpoint**: 每步结果存于 `data/runs/{env}/{date}/steps/`，失败重跑时复用。成功后 production 把整个目录移到 `data/run-archives/{env}/{date}/`（含分段音频，供排查内容；移走后再跑同一天会全部重新生成），dev 直接删除；production 的 `runs/` 与 `run-archives/` 只保留最近 `keepRunDays`（7）天
- **截断检查**: 所有 `generateText` 步骤 `finishReason` 不是 `stop` 就抛错重试（思考模型推理会占掉 `OPENAI_MAX_TOKENS` 的大半，台本曾被截在半句）
- **开发模式**: `NODE_ENV != production` 时只处理 1 篇文章（生产 10 篇）
- **播报格式**: 单人男声播报（主播阿迪）。台本每个非空行是一段，workflow 逐段用男声（`MAN_VOICE_ID`）合成；行首出现 `男:`、`女:` 等说话人标记视为格式错误，在生成步骤重试。旧节目的双人台本仍按原样展示
- **合成前改写（`workflow/tts/spoken.ts`）**: 送 TTS 的文本与网站台本分开。多音字（voxcpm2 关闭，其余提供商开启）按 `tts/pronunciation.ts` 的词表换成读音唯一的同音字（规则取自 @aiti-ai/tts-polyphone 并筛选），只在 `Intl.Segmenter` 分词边界上匹配，避免“很多行为”这类跨词误改；“一行”只在全集出现“僧一行/一行禅师/张遂”等上下文时读 xíng。4 个字母以上、能拼读的全大写英文词改成首字母大写（`NVIDIA`→`Nvidia`），其余缩写保持逐字母念；去掉书名号。替换前后字数相同，实际改写会打到日志 `spoken rewrites`
- **TTS 提供商**: 默认 Edge TTS，支持 `ark`、`mimo`、`minimax`、`murf`、`qwen`、`voxcpm2`、`volcengine` 等
- **voxcpm2（Colab GPU 上的 VoxCPM2，生产使用）**: 整期批量合成，不逐段调用。`workflow/tts/voxcpm2/index.ts` 每次尝试用本机 Colab CLI（`colab --auth=adc`，依赖 `~/.config/gcloud/application_default_credentials.json`；封装在 `workflow/colab.ts`）新开会话，上传 `setup.sh`（uv 建 Python 3.12 venv，固定 torch 2.8.0 cu128、flash-attn 2.8.3 预编译 wheel 并校验 sha256、nano-vllm-voxcpm 2.0.5，再下载 openbmb/VoxCPM2 BF16 权重）和 `job.py`（并发合成，最多 16 段同时 decode，否则 L4 显存溢出；按每字 0.12s 检查截断并换种子重试），取回 48kHz FLAC 分段后释放会话，L4 上一期约 4～5 分钟。克隆参考音为 `deploy/voxcpm2/host-ref.wav`（Edge Yunyang，文本在同名 `.txt`，`VOXCPM2_REF_AUDIO` 换参考音时也要配同名 `.txt`）；参考音同时作音色参考和带文本的续写前缀，扩散步数 `inference_timesteps=25`（默认 10 时有轻微抖动；对比试听里这组最好，也只有它把“老子”按人名读对）。同音字替换对 VoxCPM2 关闭（原文能读对，换字反而读错），也不做 wetext 数字归一化（会把 `C-22` 读成“C负二十二”）。`colab new` 失败一律退出码 1，按输出分类（`classifyNewSessionFailure`）：没有空闲 GPU 时按 `COLAB_GPUS` 顺序试、每 10 分钟一轮；账号无权限的型号跳过；鉴权失效、参数错误或所有型号都无权限时不再重试，直接用兜底；与 `TTS_FALLBACK_PROVIDER` 的竞速规则在 `workflow/race.ts`：Colab 连续 3 轮失败后兜底同时开跑，Colab 先完成就取消兜底；兜底先完成时 Colab 若已在合成最多再等 20 分钟，否则用兜底。一期只用一个引擎的分段，选用结果存为一个 checkpoint（`synthesize audio segments voxcpm2`）。进程收到 SIGTERM/SIGINT 时会释放会话；若日志出现“释放会话失败”，手动 `colab --auth=adc stop -s hn-production-<date>`
- **qwen（本机 Qwen3-TTS）**: 引擎在 `~/qwen3-tts`（`make blas` 编译，1.7B CustomVoice + `--int8`）；男女声为 Edge Yunyang/Xiaoxiao 的 x-vector 克隆（`voices/*.bin`）。一个 `--serve` 进程只能加载一种克隆声音，所以男女各一个 systemd 服务（`hn-daily-tts-man` 端口 18090、`hn-daily-tts-woman` 端口 18091）；改为单人播报后 workflow 单元只 `Wants=` 拉起男声服务，女声服务保留但不再启动，男声服务、结束后 `StopWhenUnneeded` 停止；`MAN_VOICE_ID`/`WOMAN_VOICE_ID` 填服务地址（默认即上述端口）。单元启用 `QWEN_SD_INT8=1`（Neoverse-N1 实测 RTF 2.0 → 1.86），一期约 28～32 分钟。女声服务另加 `--emo-ref voices/xiaoxiao_ref.wav`（Edge Xiaoxiao 原声，文本在同名 `.txt`，须与单元里的 `--emo-ref-text` 一致）作 ICL 前缀，稳住短句的音高与语速，并设 `QWEN_BLAS_OWN=0`（服务默认把 OpenBLAS 限为 1 线程，ICL 前缀的 talker prefill 会卡在单核）。`~/qwen3-tts` 有三处本地补丁，存于 `deploy/qwen3-tts/local.patch`（基于上游 `ef339be`），更新上游后用 `git apply` 重新打补丁并 `make blas`：`qwen_tts_server.c` 监听地址改为 `127.0.0.1`（上游固定 `0.0.0.0`）；`qwen_tts.c`/`qwen_tts.h` 把 `--emo-ref` 的参考音频编码缓存到 ctx 的 `emo_ref_codes`（上游每个请求都在单核上重新编码，一句约 90s）；`qwen_tts.c` 在 ICL 模式下先用参考音频末尾 72 帧预热流式 decoder 并丢弃输出（上游 Python 同样把 ref 与生成的 codes 一起解码），否则首字只有几帧底噪作上下文，句首第一个字偶尔失真，`QWEN_ICL_PRIME_FRAMES=0` 可恢复原行为；预热后首个生成帧开头仍残留约 40ms 参考音频尾部的能量（女声句首爆音），故再裁掉 1 帧（80ms），`QWEN_ICL_TRIM_FRAMES` 可覆盖。talker 偶尔在句中句号处提前采样到 EOS、只念出前半句，`workflow/tts/qwen.ts` 按每字至少 0.12s 检查时长，过短就抛错，由分段步骤换种子重试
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
| `TTS_FALLBACK_PROVIDER`                      | voxcpm2 的兜底提供商，如 `qwen`                              | -    |
| `COLAB_GPUS` / `VOXCPM2_REF_AUDIO`           | voxcpm2 申请的 GPU（默认 `L4,A100`）与参考音路径             | -    |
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
