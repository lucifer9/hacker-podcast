# Agili 的 Hacker Podcast

一个基于 AI 的 Hacker News 中文播客项目，每天自动抓取 Hacker News 热门文章，通过 AI 生成中文总结并转换为播客内容。

[<img src="https://devin.ai/assets/deepwiki-badge.png" alt="DeepWiki" height="20"/>](https://deepwiki.com/miantiao-me/hacker-podcast)

预览地址: <https://hacker-podcast.agi.li>

订阅地址: [RSS](https://hacker-podcast.agi.li/rss.xml) | [Apple Podcasts](https://podcasts.apple.com/us/podcast/Hacker-Podcast/id1809638204) | [YouTube](https://www.youtube.com/@hacker-podcast-daily) | [小宇宙](https://www.xiaoyuzhoufm.com/podcast/67b06023606e5c59409cd9ba) | [Spotify](https://open.spotify.com/show/63cre75hc25H7McAY5bzyo)

![hacker-podcast](https://socialify.git.ci/miantiao-me/hacker-podcast/image?description=1&forks=1&name=1&owner=1&pattern=Circuit+Board&stargazers=1&theme=Auto)

---

## 主要特性

- 🤖 自动抓取 Hacker News 每日热门文章
- 🎯 使用 AI 智能总结文章内容和评论
- 🎙️ 通过 TTS 生成中文播报
- 📱 支持网页和播客 App 收听
- 🔄 每日自动更新
- 📝 提供文章摘要和完整播报文本

## 技术栈

- [vinext](https://github.com/cloudflare/vinext) (Vite + React Server Components) 应用框架，以 Node.js 服务器运行
- 本机 Node.js + ffmpeg，systemd 定时任务，nginx 反向代理
- TTS 语音合成（默认 Edge TTS）
- OpenAI API 内容生成
- Tailwind CSS 样式处理
- shadcn-ui 组件库

## 工作流程

1. 定时抓取 Hacker News 热门文章
2. 使用 AI 生成中文摘要和播报文稿
3. 通过 TTS 转换为分段音频，再用本机 ffmpeg 合并
4. 存储到本地 `data/` 目录
5. 通过 RSS feed 和网页提供访问

## 数据目录

默认为项目下的 `data/`，可用 `DATA_DIR` 修改：

- `articles/{env}/{date}.json`：节目内容
- `audio/{yyyy}/{mm}/{dd}/{env}/hacker-podcast-{date}.mp3`：节目音频，生产环境由 nginx 以 `/hn-daily/static/` 直接提供
- 只保留最新 30 期（`config.ts` 的 `keepEpisodes`），每次生成成功后删除更早的节目与音频
- `runs/{env}/{date}/`：workflow 每一步的 checkpoint 与分段音频，失败重跑时复用；成功后 production 移到 `run-archives/{env}/{date}/` 供排查，dev 直接删除
- production 的 `runs/` 与 `run-archives/` 只保留最近 7 天（`config.ts` 的 `keepRunDays`），每次生成成功后删除更早的目录

## 本地开发

1. 安装依赖：

```bash
pnpm install
```

2. 配置环境变量：复制 `.env.example` 为 `.env` 并填写。本地开发时把 `NEXT_PUBLIC_BASE_URL`、`NEXT_STATIC_HOST` 改为 `http://localhost:3000/hn-daily`、`http://localhost:3000/hn-daily/static`。

3. 运行：

```bash
# 生成一期节目；NODE_ENV=development 时只处理 1 篇文章，数据写入 development 环境
NODE_ENV=development pnpm workflow --date today
# 可选参数：--date today|yesterday|YYYY-MM-DD，--if-missing（已存在则跳过）

# 开发 Web 页面（读取 development 环境的数据）
pnpm dev
```

## 部署（本机）

0. 安装抓取兜底工具 [Scrapling](https://github.com/D4Vinci/Scrapling)：

```bash
uv tool install 'scrapling[fetchers,rag]'
scrapling install
# 若 scrapling extract fetch 报 Executable doesn't exist，补装 patchright 对应版本的浏览器
~/.local/share/uv/tools/scrapling/bin/patchright install chromium
```

1. 构建：`pnpm build`（`NEXT_PUBLIC_*` 在构建时内联，修改后需重新构建）
2. 安装 systemd user unit（需要开启 linger：`loginctl enable-linger`）：

```bash
for u in deploy/systemd/*; do systemctl --user link "$PWD/$u"; done
systemctl --user daemon-reload
systemctl --user enable --now hn-daily-web.service hn-daily-generate.timer hn-daily-recover.timer
```

- `hn-daily-web.service`：`vinext start`，监听 `127.0.0.1:3100`
- `hn-daily-generate.timer`：每天 06:00 CST（22:00 UTC）生成当天（UTC）的节目，赶在 08:00 CST 前被播客客户端抓取，代价是错过当天最后两小时的排名变化
- `hn-daily-recover.timer`：每天 16:00 CST 检查前一天（UTC）的节目，缺失则补跑，赶在 18:00 CST 前发布
- 两个定时任务通过 `flock` 互斥，同一时间只运行一个 workflow

3. nginx：将 `/hn-daily/static/` 指向 `data/audio/`，其余 `/hn-daily` 请求反代到 `127.0.0.1:3100`。

## 致谢

特别感谢以下开源项目：

- **[Podify](https://github.com/sun0225SUN/podify)** - 一个优雅的播客主题，为本项目提供了设计灵感和参考

## 贡献

欢迎提交 Issue 和 Pull Request!

## 赞助

> [!TIP]
> ![MiniMax](https://static.miantiao.me/share/2026/eFwhMy/7360.png)
> MiniMax-M2.1 是开源的业界顶尖编程模型，在多语言代码编写、界面设计理解与美学表达、长文本处理及多步骤复杂开发任务上表现卓越。让我们向通用生产力的长期愿景迈出了坚实一步，让人人都能轻松用上前沿的 AI 能力。[**点击领取 MiniMax CodingPlan 专属 88 折优惠**](http://404.li/mm)。

1. [在 Telegram 关注我](https://t.me/miantiao_me)
2. [在 𝕏 上关注我](https://404.li/x)
3. [在 GitHub 赞助我](https://github.com/sponsors/miantiao-me)

## 免责声明

本项目与 Hacker News 和 Y Combinator 没有任何关联。"Hacker News" 是 Y Combinator 的注册商标。
