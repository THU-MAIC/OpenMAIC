<!-- <p align="center">
  <img src="assets/logo-horizontal.png" alt="OpenMAIC" width="420"/>
</p> -->

<p align="center">
  <a href="https://open.maic.chat/tagi?ref=github"><img src="assets/tagi-season-banner-zh.png" alt="TAGI 学习季：迈向通用的人工智能，清华大学刘知远教授公开课，12 月 1–31 日" width="680"/></a>
</p>

<p align="center">
  基于主题或学习资料，构建并运行多智能体互动课堂。
</p>

<p align="center">
  <a href="https://open.maic.chat/tagi?ref=github"><img src="https://img.shields.io/badge/%F0%9F%8E%93%20TAGI%20%E5%AD%A6%E4%B9%A0%E5%AD%A3-12%20%E6%9C%88%201%E2%80%9331%20%E6%97%A5-1a4ce0?style=for-the-badge&labelColor=0b1a4a" alt="TAGI 学习季"/></a>
  <br/>
  <sub>清华大学刘知远教授《迈向通用的人工智能》12 节免费公开课，在 OpenMAIC 互动课堂学习。<a href="https://open.maic.chat/tagi?ref=github">进入课程 →</a></sub>
</p>

<p align="center">
  <a href="https://my.feishu.cn/wiki/UIfKw9Knti0LcKkTxDNcqlUrnzh"><img src="https://img.shields.io/badge/%F0%9F%93%99%20%E4%BD%93%E9%AA%8C%E6%8C%87%E5%8D%97-v1.0.0%20%C2%B7%20%E4%B8%AD%E6%96%87-FF6B35?style=for-the-badge" alt="v1.0.0 体验指南（中文）"/></a>
  &nbsp;&nbsp;
  <a href="https://lcn6dqn3m0yr.feishu.cn/wiki/CkQSwHFdzibQFvkGzwPcmUOfnXg"><img src="https://img.shields.io/badge/%F0%9F%93%98%20User%20Guide-v1.0.0%20%C2%B7%20English-4F8EF7?style=for-the-badge" alt="v1.0.0 User Guide (English)"/></a>
</p>

<p align="center">
  <a href="https://jcst.ict.ac.cn/en/article/doi/10.1007/s11390-025-6000-0"><img src="https://img.shields.io/badge/Paper-JCST'26-blue?style=flat-square" alt="Paper"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg?style=flat-square" alt="License: MIT"/></a>
  <a href="https://open.maic.chat/"><img src="https://img.shields.io/badge/Demo-Live-brightgreen?style=flat-square" alt="Live Demo"/></a>
  <a href="#-agent-工作台集成"><img src="https://img.shields.io/badge/OpenClaw-集成-F4511E?style=flat-square" alt="OpenClaw 集成"/></a>
  <a href="#lemonade-local-ai"><img src="https://img.shields.io/badge/Lemonade-Local_AI-FFD43B?style=flat-square" alt="Lemonade Local AI"/></a>
  <a href="https://github.com/THU-MAIC/OpenMAIC/stargazers"><img src="https://img.shields.io/github/stars/THU-MAIC/OpenMAIC?style=flat-square" alt="Stars"/></a>
  <br/>
  <a href="https://discord.gg/p8Pf2r3SaG"><img src="https://img.shields.io/badge/Discord-Join_Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord"/></a>
  &nbsp;
  <a href="community/feishu.md"><img src="https://img.shields.io/badge/Feishu-飞书交流群-00D6B9?style=for-the-badge&logo=bytedance&logoColor=white" alt="飞书群"/></a>
  <br/>
  <img src="https://img.shields.io/badge/Next.js-16-black?style=flat-square&logo=next.js" alt="Next.js"/>
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=white" alt="React"/>
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"/>
  <img src="https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white" alt="Tailwind CSS"/>
</p>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README-zh.md">简体中文</a>
  <br/>
  <a href="https://open.maic.chat/">在线体验</a> · <a href="#-快速开始">快速开始</a> · <a href="#lemonade-local-ai">Lemonade</a> · <a href="#funasr-local-asr">FunASR</a> · <a href="#-功能特性">功能特性</a> · <a href="#-使用场景">使用场景</a> · <a href="#-agent-工作台集成">OpenClaw</a>
</p>


## 🗞️ 动态

- **2027-01-01** — [v1.8.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.8.1)：**默认直出页面创作、精简三栏设置与课堂/导出体验升级**。工作台 Agent 现默认启用直出页面创作（可通过 `OPENMAIC_AGENT_DIRECT_PAGE_AUTHORING=false` 关闭），配合交互页 JS 语法预检与自定义/别名模型输出上限解析；设置页重构为「模型与服务」「通用」「技能」三栏，提供面向多能力服务商与 Token Plan（火山引擎方舟、MiniMax、Kimi、DeepSeek、Olive 等）的快捷接入区、2×3 分项配置（统一内联 `服务商 → 模型 → 思考` 选择器）、多模型池与参数浮层、全新用量仪表盘、更新的内置模型列表，支持在 `openmaic.yml` 中通过 `allowAccountPlans` 关闭账号类套餐，并在非回环明文 HTTP 场景提供 `409 COOKIES_NOT_KEPT` 诊断提示。同时带来统一课堂顶部工具栏与「更多（⋯）」菜单、按音频进度同步的分段字幕、ECMA-376 形状、原生视频时间线、可编辑 OMML 公式导出、1 GiB 视频导出上限对齐、`render-service` 有界 FIFO 预览排队，以及只读浏览、旧版浏览器兼容、TTS 重试、PBL 与文档解析等稳定性修复。
- **2026-12-30** — [v1.8.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.8.0)：**独立 Runtime、`openmaic` 命令行与免装数据库开箱即用**。课程生成、工作台对话、课程增量保存、测验、跨设备学习进度、项目制学习（编程、引导式项目与角色扮演）、课堂对话、资料库及服务端导入导出统一迁入独立 Runtime 进程，对外提供 OpenAPI 与 TypeScript SDK；新增 `openmaic` CLI，源码部署在 macOS、Linux（glibc）和原生 Windows（x64）上安装依赖即可自动带起本地 PostgreSQL 16。同时新增 Olive Token Plan 账号登录与页内扫码购买、PPT 导入为可编辑课程、编辑器课程问题列表与「用 AI 修复」、统一本地化错误提示、`host/` 私有部署扩展目录，以及基于 Node.js 24 的 Debian slim Docker 镜像（升级前请阅读 **Breaking Changes** 与 **Behavior Changes**）。
- **2026-12-22** — [v1.7.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.7.1)：**服务商传输层安全修复**。共享服务商传输层新增解压后响应体大小限制，基于 1.7.0 的补丁版本，无配置、数据库或 API 变动，建议所有部署升级。
- **2026-12-18** — [v1.7.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.7.0)：**全新四环节 PBL 课堂，自己生成可运行的编程项目**——每个项目里程碑从七步改为四个环节（讨论与决策、审阅计划、编写并测试代码、复盘与测验），学生准备好就往下走；导师、规划师、程序员三位 AI 伙伴分工陪学，支持白板讲解与代码高亮、助手缩成头像、讲解可暂停续听或随时插话；工作台里 agent 可以生成可运行的编程项目，在离线沙箱中验证通过后才发布。另新增 PPTX 本地抽取、ElevenLabs 音色克隆、MiniMax-M4 与小米 MiMo Token Plan 预设，图片和视频参数按模型校验（升级前请阅读 **Breaking Changes**）。
- **2026-12-04** — [v1.6.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.6.1)：**工作台附件区、上下文上限恢复、视频参数按模型校验与稳定性修复**——新增工作台缩略图附件区与任意文件粘贴拖拽、对话触及上下文上限后的「新对话」恢复入口，以及 GLM-5.4 / MiniMax Flash 推理强度控制；移除已下线图片模型并为 Seedance 和 Kling 增加按模型视频参数校验（升级前请阅读 **Behavior Changes**），同时修复收起 Chat 时的失败提示、Pi Director 重复拒绝循环、agent-runtime 优雅停机、PBL 多副本沙箱维护与畸形表格渲染崩溃。
- **2026-12-02** — [v1.6.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.6.0)：**PBL 导师讲解板、持久化视频导出队列与纯组件化幻灯片渲染**——新增 PBL 导师陪伴与项目讲解白板、可选的 PostgreSQL 视频导出持久队列（`RENDER_DURABLE_QUEUE`）、Token Plan 额度展示、工作台语音听写与 MiniMax 音色管理；移除旧版内置幻灯片渲染器，并退役旧版 provider 环境变量与请求头（升级前请阅读 **Breaking Changes**）。
- **2026-11-24** — [v1.5.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.5.0)：**全新首页，体验全面升级**——首页就是工作台：课程在对话旁边长出来，一个全屏课堂里既能学也能改，手机上也能用。默认不开启（`NEXT_PUBLIC_WORKBENCH_ENABLED`）；启用 agent runtime 的部署升级不可回退。

<details>
<summary>更早版本</summary>

- **2026-11-09** — [v1.4.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.2)：**课程级撤销**，覆盖手动编辑和 agent 修改；沙箱对所有准入用户开放。
- **2026-11-05** — [v1.4.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.1)：后台同步不再丢失编辑和学习进度；慢速网络下课程打开更快。
- **2026-11-04** — [v1.4.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.0)：**PBL v3**——在 AI 导师带领下按里程碑做出一个能跑的项目。升级不可回退。
- **2026-11-02** — [v1.3.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.3.1)：DeepSeek Token Plan（一个 key 开通对话、联网搜索和网页抓取）与稳定性修复。
- **2026-10-29** — [v1.3.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.3.0)：**知识库**——上传的资料长期保存、可建文件夹、可用 `@` 引用；升级不可回退。
- **2026-10-18** — [v1.2.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.2.1)：联网调研——Kimi、DeepSeek、Firecrawl 搜索，以及托管的 `webFetch` 网页读取。
- **2026-10-16** — [v1.2.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.2.0)：**服务端优先正式发布**——关页面不中断生成，模型统一在 `openmaic.yml` 配置，课堂可导出为 PPTX 和 HTML。
- **2026-10-05** — [v1.1.3](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.3)：安全更新——`/api/persistence` 返回的课程文档只保留净化后的幻灯片 HTML（[GHSA-6c52-8h4v-5xvg](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-6c52-8h4v-5xvg)）。
- **2026-09-28** — [v1.1.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.2)：安全更新——provider 请求只连接已校验地址并拒绝重定向（[GHSA-g87c-cm4q-cw5x](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-g87c-cm4q-cw5x)）。
- **2026-09-27** — [v1.1.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.1)：安全更新——加固 MinerU Cloud 文档解析（[GHSA-cpjc-vgjh-c5jp](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-cpjc-vgjh-c5jp)）。
- **2026-09-24** — [v1.1.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.0)：课堂对话改为 Agent 循环（可针对幻灯片元素、交互组件、白板内容提问）；设置按课程流程重构；Token Plan 一键接入。
- **2026-09-15** — [v1.0.3](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.3)：安全更新——访问码令牌过期、渲染服务网络策略、音频连接固定、修复 Next.js RCE。
- **2026-09-14** — [v1.0.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.2)：安全更新——修复 SSRF、DNS 重绑定与课堂覆盖问题。
- **2026-09-06** — [v1.0.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.1)：安全与稳定性更新，收紧两项默认配置。
- **2026-08-27** — [v1.0.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.0)：Agent 工作台、持久会话、可复用技能、会话资料、厂商中立的服务端能力。
- **2026-08-14** — [v0.3.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.2)：视频导出加固、服务端持久化与资产注册中心、`@openmaic/generation`、四种新语言、FunASR。
- **2026-07-21** — [v0.3.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.1)：一键导出 MP4、直接编辑幻灯片元素、“Edit with AI”升级、文档解析扩展。
- **2026-06-28** — [v0.3.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.0)：PBL v2、“Edit with AI”编辑智能体、`@openmaic/*` SDK 发布到 npm、协议改为 MIT。
- **2026-06-02** — [v0.2.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.2)：MAIC Editor 专业模式、可编辑大纲、课堂离线导出。
- **2026-04-26** — [v0.2.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.1)：VoxCPM2 TTS 与音色克隆、按模型思考配置、课程完成页。
- **2026-04-20** — [v0.2.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.0)：深度交互模式——3D、模拟实验、游戏、思维导图、在线编程。
- **2026-04-14** — [v0.1.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.1.1)：自动语言推断、ACCESS_CODE、课堂 ZIP 导入导出、Ollama。
- **2026-03-26** — [v0.1.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.1.0)：讨论语音、沉浸模式、键盘快捷键。

</details>

完整历史见[更新日志](CHANGELOG.md)。

## 📖 项目简介

**OpenMAIC**（Open Multi-Agent Interactive Classroom）是一个开源的多智能体互动课堂平台，可将任意主题或上传资料转化为可授课、可交互、可编辑的完整课程。平台基于独立 Runtime、对话式 Agent 工作台与可扩展的多智能体课堂引擎构建，支持生成带旁白的幻灯片、即时判分测验、交互式 HTML 模拟实验以及四环节项目制学习（PBL）工作空间——由 AI 老师和 AI 同学通过语音讲解、共享白板推演和实时问答陪你完成学习。配合内置的 `openmaic` 命令行工具与标准 OpenMAIC Skill（`skills/openmaic/`），你也可以在终端、IDE（如 Codex、DeepSeek、WorkBuddy）或 [OpenClaw](https://github.com/openclaw/openclaw) 接入的聊天应用中直接生成和管理课堂。

https://github.com/user-attachments/assets/f4a2f1be-6615-4330-aea1-b86ccf42045e

### 核心亮点

- **独立 Runtime 与免装数据库启动** — 独立 Runtime 进程统一承载 `/api/v1`、OpenAPI / TypeScript SDK 与 `openmaic` CLI，macOS、Linux（glibc）和 Windows（x64）安装依赖后即可自动启用内置 PostgreSQL 16
- **对话式 Agent 工作台** — 规划系列课程、增量编辑与检查课程问题（支持一键 **用 AI 修复**）、保留版式导入 `.pptx`，并在离线沙箱中验证可运行的编程项目
- **多智能体互动课堂** — AI 教师与同学配合语音合成、聚光灯/激光笔、共享白板实时绘图和自由讨论开展授课
- **四类核心教学场景** — 旁白幻灯片、AI 判分测验、响应式 HTML 交互实验以及四环节 PBL 项目制学习（编程、引导式项目与角色扮演）
- **[多格式导出](packages/docs/content/docs/getting-started.zh-cn.mdx#导出课堂)** — 导出可编辑 `.pptx`、单文件离线 `.html` 播放器、讲稿与字幕、服务端 MP4 视频或跨部署可迁移的 `.maic.zip` 课程包
- **[Agent 工作台集成](#-agent-工作台集成)** — 在 OpenClaw、Codex、DeepSeek、WorkBuddy 等工作台中加载 `skills/openmaic/`，直接通过聊天工具或 IDE 触发建课

## 🚀 快速开始

### 环境要求

- **Node.js** >= 24
- **pnpm** >= 10

在 macOS、Linux（glibc）和 Windows（x64）上无需提前安装数据库：`pnpm install` 会自动准备内置 PostgreSQL 16。Alpine Linux 与 Windows on ARM 环境请连接[自己的 PostgreSQL 16 数据库](#你的数据)或使用 [Docker 部署](#docker-部署)。

### 1. 克隆 & 安装

```bash
git clone https://github.com/THU-MAIC/OpenMAIC.git
cd OpenMAIC
pnpm install
```

### 2. 配置

```bash
cp .env.example .env.local            # API Key、密钥与运行时环境变量
cp openmaic.example.yml openmaic.yml  # 服务端模型服务商与能力槽位配置
```

复制出的示例只需要在 `.env.local` 中设置 `OPENAI_API_KEY`（也可以把其中的服务商换成你有 key 的那家）；其余内容都已注释，需要时再打开。`openmaic.yml` 声明服务端可以调用的**服务商**（账号），并为每个**槽位**（一处用到 AI 的地方：大纲、幻灯片内容、语音合成、联网搜索……）指定模型。Key 留在 `.env.local` 里，通过 `${VAR}` 引用：

```yaml
providers:
  openai:
    preset: openai
    apiKey: ${OPENAI_API_KEY}      # 在 .env.local 里写 OPENAI_API_KEY=sk-...
  anthropic:
    preset: anthropic
    apiKey: ${ANTHROPIC_API_KEY}

slots:
  llm: openai:gpt-5.5              # 默认对话模型
  course.outline: anthropic:claude-sonnet-4-6
  video: null                      # 关闭某项能力
```

写进文件的槽位是服务端默认值；除非用 `lock` 锁定或设置 `allowUserKeys: false`，用户可以在 Web 端的模型设置里修改它们，或接入自己的服务。服务启动时会校验该文件，出错时会指出出错的字段（YAML 语法错误则指出行号）。

| 想了解 | 阅读 |
| --- | --- |
| 槽位、预设、回退模型、`lock`、`allowUserKeys`、`OPENMAIC_SECRET_KEY` | [配置说明](packages/docs/content/docs/configuration.zh-cn.mdx) |
| 所有服务商预设与模型 ID | [支持的模型](packages/docs/content/docs/supported-models.zh-cn.mdx) |
| 升级：将旧服务商配置和模型路由迁移到 `openmaic.yml` 或模型设置 | [从旧配置迁移](packages/docs/content/docs/configuration.zh-cn.mdx#从旧配置迁移) |
| 用户可选哪些模型：由服务端持有 key、并选择上游模型的服务商只提供其 `models` 列表中的模型，以及槽位、默认和回退模型 | [模型授权](packages/docs/content/docs/configuration.zh-cn.mdx#服务端托管服务商的模型授权) |

**支持的服务商与 Token Plan：** OpenAI、Azure OpenAI、Anthropic、Amazon Bedrock、Google Gemini、DeepSeek、通义千问 Qwen、Kimi、MiniMax、Grok (xAI)、OpenRouter、TokenDance、豆包 / 火山方舟、腾讯混元 / TokenHub、小米 MiMo、智谱 GLM、Jina AI（联网搜索与网页抓取）、Ollama、[Lemonade](#lemonade-local-ai) 与 [FunASR](#funasr-local-asr)（本地），以及任何兼容 OpenAI API 的对话或生图服务。在 **设置 → 模型与服务** 中，既可以填写自己的 API Key（BYOK）或接入单 Key 的 Token Plan（TokenDance、MiniMax、火山方舟 Agent Plan、小米 MiMo、Kimi、DeepSeek），也可以通过账号登录连接 **Olive**（可选的外部托管服务，独立于 THU-MAIC，无需 API Key，按订阅额度统一覆盖六项能力）；自托管部署可在 `openmaic.yml` 中设置 `allowAccountPlans: false` 隐藏内置账号登录型套餐。

> [!TIP]
> **推荐配置：** 打开全部模态时 OpenMAIC 效果最好，配图、语音讲解、视频片段、联网检索与网页抓取都会参与生成。可以在 **设置 → 模型与服务** 中登录 **Olive**（可选的外部托管服务，独立于 THU-MAIC），或用单个 Key 配置支持的 Token Plan（见下方示例），默认模型选 `deepseek-v4.1-flash` 这类速度快、长上下文的模型即可。

<details>
<summary><b>更多示例</b>：Token Plan、小米 MiMo 与智谱 GLM、Amazon Bedrock</summary>

MiniMax Token Plan 快速示例（一个 Key 同时覆盖对话、图像、视频、TTS 与联网搜索；`tokendance` 用法相同）：

```yaml
providers:
  minimax:
    preset: minimax
    apiKey: ${MINIMAX_API_KEY}

slots:
  llm: minimax:MiniMax-M3
  image: minimax                   # 只写服务商 ID：使用该套餐的默认模型
  video: minimax
  tts: minimax
  webSearch: minimax
```

TokenDance 快速示例（默认模型选速度快、长上下文的模型）：

```yaml
providers:
  tokendance:
    preset: tokendance
    apiKey: ${TOKENDANCE_API_KEY}

slots:
  llm: tokendance:deepseek-v4.1-flash
  image: tokendance
  video: tokendance
  tts: tokendance
  webSearch: tokendance
```

小米 MiMo Token Plan 与智谱 GLM 快速示例：

```yaml
providers:
  mimo:
    preset: xiaomi
    apiKey: ${MIMO_API_KEY}
    baseUrl: https://token-plan-cn.xiaomimimo.com/v1
  glm:
    preset: glm
    apiKey: ${GLM_API_KEY}
    baseUrl: https://open.bigmodel.cn/api/paas/v4   # 国际站用 https://api.z.ai/api/paas/v4

slots:
  llm: mimo:mimo-v2.5-pro
  course.content: glm:glm-5.1
```

新加坡或欧洲 Token Plan 集群可分别使用 `https://token-plan-sgp.xiaomimimo.com/v1`、`https://token-plan-ams.xiaomimimo.com/v1`。

Amazon Bedrock 快速示例：

```yaml
providers:
  bedrock:
    preset: bedrock
    models: [us.anthropic.claude-sonnet-5, us.anthropic.claude-opus-4-8]

slots:
  llm: bedrock:us.anthropic.claude-sonnet-5
```

Bedrock 使用 AWS 环境凭证或 AWS SDK 凭证链，区域取自 `BEDROCK_REGION`（例如在 `.env.local` 中设置 `BEDROCK_REGION=us-east-1`）。临时凭证可设置 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY` 和 `AWS_SESSION_TOKEN`，也可以使用运行环境可用的 AWS profile / role。

</details>

### 3. 启动

```bash
pnpm dev
```

打开终端打印的地址 **http://127.0.0.1:3000** 即可进入 OpenMAIC。启动器会同时拉起 Next.js Web 服务与独立 Runtime 进程，并在未设置 `DATABASE_URL` 时自动为当前检出初始化内置 PostgreSQL 数据库。

#### 你的数据

每次启动都会显示数据库的位置，例如 `~/.openmaic/local/<id>/instance`。它和这份检出绑定，请不要移动检出目录。

- **备份。** 用 Ctrl-C 停止 OpenMAIC，然后复制数据库和检出目录下的 `data`：

  ```bash
  mkdir ~/openmaic-backup
  cp -Rp ~/.openmaic/local/<id> data ~/openmaic-backup/
  ```

- **恢复。** 停止 OpenMAIC，在同一台电脑上把这两个目录放回原处。
- **换成自己的数据库。** 在 `.env.local` 中把 `DATABASE_URL` 设为一个 PostgreSQL 16 数据库。之后 OpenMAIC 不会再碰自带的数据库；删掉这一行就会换回来。课程不会自动搬过去：请先把每门课导出为课堂 ZIP，换好后再导入。

  ```env
  DATABASE_URL=postgres://user:password@127.0.0.1:5432/openmaic
  ```

`pnpm db:up` 会用 Docker 启动一个这样的开发数据库，地址是 `127.0.0.1:5432`（可用 `OPENMAIC_DB_PORT` 换端口）。取消 `.env.local` 中本地 `DATABASE_URL` 这一行的注释即可使用。它是单独的 Compose 项目 `openmaic-dev-db`（本机所有检出共用），有自己的容器和数据卷，不会影响 `docker compose up` 栈的数据库。`pnpm db:down` 停止它并保留数据。

### 4. 生产环境构建

```bash
pnpm build && pnpm start
```

没有设置 `DATABASE_URL` 时，它和 `pnpm dev` 使用同一个本地数据库，只供你在这台电脑上使用。面向他人提供服务时请配置 `DATABASE_URL`。

`pnpm dev` 和 `pnpm start` 会同时拉起两个进程：Web 服务，以及负责后台任务并提供统一 HTTP API 的独立 Runtime（详见 [`runtime/README.md`](runtime/README.md)）。两个进程联动启停，任意一个异常退出时另一个也会停止。Runtime 默认监听 `127.0.0.1`，并把连接地址和本地令牌写入 `data/runtime/connection.json`（或本地数据库目录旁），仅当前用户可读。

如果需要分别启动和重启两个进程，请先配置 `DATABASE_URL`，在 `.env.local` 中加入以下三项，并在同一目录的第二个终端运行 `pnpm runtime`：

```bash
OPENMAIC_RUNTIME_PORT=4000
OPENMAIC_RUNTIME_URL=http://127.0.0.1:4000
OPENMAIC_RUNTIME_SERVICE_KEY=   # 用 openssl rand -base64 48 生成
```

两个进程需共享同一个数据库、持久化的 `data/` 目录、实例密钥、模型配置、存储设置和功能开关。Runtime 不可用时，创建和跟踪课程会返回 `503`，恢复后即可继续。删掉 `OPENMAIC_RUNTIME_URL` 即可回到单命令同时启动。详见[部署指南](packages/docs/content/docs/deployment.mdx#the-runtime)（英文）。

`openmaic` 命令行工具通过同一套 Runtime API 运行，无需打开网页即可使用：

```bash
pnpm openmaic serve                                     # 若尚未运行，则启动 Runtime
pnpm openmaic generate "Teach photosynthesis" --follow  # 在另一个终端生成课程
pnpm openmaic runs confirm <id>                         # 确认大纲
```

关闭终端不会中断正在进行的生成任务，`pnpm openmaic runs follow <id>` 可重新接入查看。命令行还支持课程、文件夹、资料、工作台对话、项目制学习、导出、模型配置、技能和学习者资料管理，详见 [`cli/README.md`](cli/README.md)。

请让服务作为常驻进程运行（进程管理器或容器）：课程生成在其中进行，浏览器离开页面后仍会继续。必需配置和从 1.1.x 升级的步骤见[部署指南](packages/docs/content/docs/deployment.zh-cn.mdx)。

### Windows

以上步骤在 Windows 上同样适用（在 Windows 11 x64 上测试过），只有下面几处不同。命令按 PowerShell 写，系统自带的 Windows PowerShell 5.1 也能用。

- **复制示例文件**：PowerShell 里可以直接用 `cp`，命令提示符（cmd）里请用 `copy`。
- **数据库**：首次启动时会创建，可能需要一两分钟。数据库程序没有签名，如果被 Windows 拦截，请使用[自己的数据库](#你的数据)。
- **备份**：停止 OpenMAIC，然后复制同样的两个目录：

  ```powershell
  mkdir ~\openmaic-backup
  cp -Recurse ~\.openmaic\local\<id>, data ~\openmaic-backup
  ```

  请把备份放在自己的用户文件夹里。如果恢复后 OpenMAIC 提示其他账户有访问权限，无法启动，请运行提示中的两条 `icacls` 命令。

- **生产环境构建**：依次执行这两条命令：

  ```powershell
  pnpm build
  pnpm start
  ```

- **生成随机密钥**：文档中写着 `openssl rand -base64 48` 的地方，改用：

  ```powershell
  node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
  ```

- **提示“无法加载文件 pnpm.ps1，因为在此系统上禁止运行脚本”**：把 `pnpm` 换成 `pnpm.cmd`。
- **保存命令输出或用管道传给别的命令时中文乱码**：先在该窗口执行 `[Console]::OutputEncoding = [Text.Encoding]::UTF8`。

### Docker 部署

```bash
cp .env.example .env.local
# 在 .env.local 中填入 API Key 或 Olive / Token Plan 配置，然后启动：
docker compose up --build
```

打开 **http://localhost:3000**。Compose 栈包含两个容器：OpenMAIC 应用（基于 Node.js 24 的 Debian slim 镜像，联动管理 Web 与 Runtime）以及 PostgreSQL 16。课程数据、媒体资产和运行时会话保存在命名卷 `openmaic-postgres` 与 `openmaic-data` 中，重启和重建不会丢失（执行 `docker compose down -v` 会清空）。如需通过 `openmaic.yml` 声明服务端模型配置，请从 `openmaic.example.yml` 复制一份并取消 `docker-compose.yml` 中对应挂载行注释；也可在启动后直接进入 **设置 → 模型服务** 配置。

Compose 文件默认是**个人安装**：以[单用户模式](#服务端持久化postgresql)运行（所有浏览器看到同一个课程库），且只监听 `127.0.0.1:3000`。要让其他机器访问，请先加上保护：

1. 在 `.env.local` 中设置足够长的随机 `ACCESS_CODE`（[详情](#可选access_code共享部署)）。没有它时，任何能访问该端口的人都拥有整个课程库，可以编辑甚至删除。
2. 首次启动前，把 `PERSISTENCE_POSTGRES_PASSWORD` 设为只含字母和数字的随机值。
3. 发布到网络地址：

   ```bash
   OPENMAIC_PUBLISH_ADDRESS=0.0.0.0 docker compose up -d --build
   ```

`OPENMAIC_PUBLISH_ADDRESS`、`OPENMAIC_PORT` 和 `PERSISTENCE_POSTGRES_PASSWORD` 来自 shell 或 `docker-compose.yml` 旁边的 `.env` 文件，而不是 `.env.local`。如果未设置 `ACCESS_CODE` 的单用户部署通过自定义域名访问（非 `localhost`、IP 地址或 `.local`、`.localhost`、`.internal`、`.lan`、`.home.arpa` 等局域网域名），请在 `.env.local` 中设置 `OPENMAIC_APP_ORIGIN` 为你的站点地址。覆盖 Compose 默认值、轮换数据库密码以及完整的升级说明见 [Hosting and identity](packages/docs/content/docs/hosting.mdx#docker-compose-as-a-personal-installation)（英文）。

> [!IMPORTANT]
> **升级已有的 Compose 部署？** 现在总会启动 PostgreSQL，应用只发布在 `127.0.0.1` 上，所有访客都是同一个所有者。如果 `.env.local` 设置了 `PERSISTENCE_SHARED_OWNER_ID`，请同时设置 `OWNER_SINGLE_USER=false`，否则应用拒绝启动。升级前请先阅读 [Upgrading a Compose deployment](packages/docs/content/docs/hosting.mdx#upgrading-a-compose-deployment)（英文）。

<details>
<summary><b>慢速网络 / 中国大陆构建加速</b></summary>

Docker 构建支持两个可选参数。两者默认均为空，因此上面的标准命令仍会使用
Debian 和 npm 的上游软件源。

- `DEBIAN_MIRROR` 接收不带 `http://` 的 Debian 镜像站主机名。
- `NPM_REGISTRY` 接收完整的 npm registry URL。

这些构建参数仅用于公共镜像地址。请勿在其中嵌入用户名、密码或访问令牌，因为
Docker 可能把构建参数记录到镜像元数据或构建证明中。

使用 Docker Compose：

```bash
DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn \
NPM_REGISTRY=https://registry.npmmirror.com \
docker compose up --build
```

直接构建镜像：

```bash
docker build \
  --build-arg DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  -t openmaic:local .
```

这些参数不会加速 Docker Hub 拉取，包括 Dockerfile frontend 和
`node:24-trixie-slim` 基础镜像。若这些步骤较慢，需要单独配置 Docker daemon 的
registry mirror。同一个 BuildKit builder 会在常规缓存清理前跨构建复用 pnpm
store；缓存只用于提升性能，不是正确完成构建的必要条件。

</details>

### Vercel 部署（1.1.x 及以前）

Serverless 部署支持到 OpenMAIC 1.1.x。从 1.2.0 起，课程生成在服务端一个比请求存活更久的进程中运行，因此 OpenMAIC 需要常驻的 Node.js 进程和 PostgreSQL（[Docker 部署](#docker-部署)或 `pnpm start`）；不再支持 Vercel 等 Serverless 平台，仓库中也不再提供 `vercel.json`。在 Vercel 上部署 1.1.x：

1. 在 GitHub 上 fork 本仓库，取消勾选 **Copy the `main` branch only**。
2. 在 fork 中把默认分支设为 `release/1.1.x`（**Settings → General → Default branch**）。
3. 在 Vercel 中 **Add New → Project** 导入这个 fork。Vercel 构建它的默认分支；按该分支的 [`.env.example`](https://github.com/THU-MAIC/OpenMAIC/blob/release/1.1.x/.env.example) 至少配置一个 LLM 服务的 key。

这样的部署之后可以迁移到常驻主机而不丢失数据：把新主机的 `DATABASE_URL` 指向原来使用的数据库（如果用过），并沿用同一个访问地址（浏览器按站点保存数据）；访客浏览器中的课程会在每个浏览器首次打开升级后的应用时导入。各类部署的升级步骤见[从 1.1.x 升级](packages/docs/content/docs/deployment.zh-cn.mdx)。

### 服务端持久化（PostgreSQL）

OpenMAIC 把课程保存在服务端。课程文档、文件夹、对话历史、学习进度、测验结果、学习者资料、运行时会话、知识库资料和生成的媒体都保存在 PostgreSQL 中（媒体也可放在 S3），通过 Runtime（`/api/v1`）与持久化接口提供服务。浏览器只保留属于当前设备的数据，如音量、界面布局和本地缓存；**设置 → 清除本地缓存**不会动服务端的任何数据。

- **`DATABASE_URL`** 指定使用哪个数据库。Compose 会自动设置。没有设置时，`pnpm dev`、`pnpm start` 和 `openmaic serve` 使用[自带的数据库](#你的数据)；部署（例如 Docker 镜像，或设置了 `ACCESS_CODE` 的服务器）会输出修复方法并以退出码 `1` 退出。
- **旧版本保存在浏览器中的课程**会在每个浏览器首次打开升级后的应用时自动导入一次，浏览器中的原始数据保持不变。
- **配置无效时服务不会启动**，会输出一行 `[boot]` 原因，而不是留下一个对每个请求都返回 `500` 的进程。

**课程归谁所有。** 每个请求都会解析为一个所有者，每个所有者有自己的课程库。请选择一种身份模式：

| 模式 | 设置 | 课程库 |
| --- | --- | --- |
| 单用户（Compose 和自带数据库的默认） | `OWNER_SINGLE_USER=true` | 所有能访问服务的人共用一个；请用 `ACCESS_CODE` 或回环地址保护 |
| 共享团队 | `PERSISTENCE_SHARED_OWNER_ID=<id>`，并同时设置 `ACCESS_CODE` | 访问码背后的团队共用一个 |
| 匿名（使用自己的 `DATABASE_URL` 时的默认） | 无 | 每个浏览器 cookie 一个；换一个浏览器看到的是空课程库 |
| 自有账号 | 在 `host/server.ts`（`registerHost`）中注册所有者认证方法 | 每个登录账号一个 |

请在首次启动 1.2.0 之前设置好身份模式：1.1.x 以文件形式保存的课堂会导入给届时配置的所有者。各类部署的升级步骤见[从 1.1.x 升级](packages/docs/content/docs/deployment.zh-cn.mdx)。

为他人运行 OpenMAIC，或把它嵌入自己的产品？[Hosting and identity](packages/docs/content/docs/hosting.mdx)（英文）介绍了：

- [`host/` 私有部署目录](packages/docs/content/docs/hosting.mdx#the-host-directory)：无需修改核心文件即可注册认证、钩子、UI 扩展、代理规则与 Next.js 配置；
- [谁能读写存储的数据](packages/docs/content/docs/hosting.mdx#who-can-read-and-write-stored-data)；
- [资产回收、配额与 S3 出站](packages/docs/content/docs/hosting.mdx#asset-storage)（`ASSET_*`）；
- [全部启动检查](packages/docs/content/docs/hosting.mdx#startup-checks)；
- [所有者身份](packages/docs/content/docs/hosting.mdx#owner-identity)：[单用户模式](packages/docs/content/docs/hosting.mdx#single-user-mode)、[注册认证方法](packages/docs/content/docs/hosting.mdx#registering-owner-auth-methods)、[签名 JWT 网关示例](packages/docs/content/docs/hosting.mdx#recipe-accounts-through-an-identity-gateway-signed-jwt)和[认领匿名工作](packages/docs/content/docs/hosting.mdx#claiming-anonymous-work)；
- [宿主扩展钩子](packages/docs/content/docs/hosting.mdx#host-extension-hooks)：课程访问控制、服务调用拦截、上传审核、自定义错误文案与资产字节存储。

### 可选：ACCESS_CODE（共享部署）

为部署添加站点级密码保护，在 `.env.local` 中设置：

```env
ACCESS_CODE=your-secret-code
```

请使用足够长的随机值（至少 16 个字符）：它是保护部署的唯一密钥。设置后，访客需要输入密码才能使用，所有 API 路由也会受到保护。未设置时（`.env.example` 的默认），`proxy.ts` 不校验任何凭证，所有路由（包括 API）均可访问：未配置的部署没有门禁，也没有第二道校验。验证结果以签名令牌保存在 HTTP-only cookie 中，有效期 7 天；只有在可信反向代理之后并设置 `TRUST_PROXY_HEADERS=true` 时才会限流。详见[配置说明 → ACCESS_CODE](packages/docs/content/docs/configuration.zh-cn.mdx#access_code--站点级访问密码)。

### 可选：Agent 工作台与运行时

工作台（从首页直接进入的对话式建课界面）默认关闭。同时打开前端构建开关和服务端 Agent 运行时即可启用，复用同一套 PostgreSQL：

```env
NEXT_PUBLIC_WORKBENCH_ENABLED=true
OPENMAIC_AGENT_RUNTIME_ENABLED=true
```

Agent 使用 `agent` 槽位（未单独配置时跟随默认对话模型），需要支持工具调用的模型：

```yaml
slots:
  llm: openai:gpt-5.5
  agent:
    model: openai:gpt-5.5
    api: openai-completions        # 或 openai-responses
```

`agent` 槽位不可配置 `thinking.effort`。路由与运行参数见 [Hosting and identity](packages/docs/content/docs/hosting.mdx#agent-workbench-and-runtime)（英文）。

<a id="lemonade-local-ai"></a>

### 可选：Lemonade（本地 AI 服务商）

OpenMAIC 支持将 Lemonade 作为本地 OpenAI 兼容服务商使用，可用于 LLM、图像生成、TTS 和 ASR，不需要 API Key。

本地启动 Lemonade 后，在 OpenMAIC 中配置：

```yaml
providers:
  lemonade:
    preset: lemonade
    baseUrl: http://localhost:13305/v1
  lemonade-tts:
    preset: lemonade-tts
    baseUrl: http://localhost:13305/v1
  lemonade-asr:
    preset: lemonade-asr
    baseUrl: http://localhost:13305/v1
  lemonade-image:
    preset: lemonade-image
    baseUrl: http://localhost:13305/v1

slots:
  llm: lemonade:Gemma-4-26B-A4B-it-GGUF
  tts: lemonade-tts
  asr: lemonade-asr
  image: lemonade-image
```

<a id="funasr-local-asr"></a>

### 可选：FunASR（本地语音识别）

OpenMAIC 可以通过 FunASR 的 OpenAI 兼容服务完成本地转写。内置 provider 支持 SenseVoiceSmall、Paraformer 和 Fun-ASR-Nano，无需 API Key。

```bash
python -m pip install torch torchaudio
python -m pip install "funasr==1.4.0" fastapi uvicorn python-multipart
# NVIDIA GPU 上运行 Fun-ASR-Nano 时再安装 vLLM
python -m pip install vllm
funasr-server --device cuda --model fun-asr-nano
```

将 OpenMAIC 指向该服务：

```yaml
providers:
  funasr:
    preset: funasr-asr
    baseUrl: http://localhost:8000/v1

slots:
  asr: funasr
```

纯 CPU 环境可运行 `funasr-server --device cpu --model sensevoice`。生产部署方式参见 [FunASR 部署指南](https://github.com/modelscope/FunASR#deploy)。

### 可选：本地音视频抽取

OpenMAIC 支持在本地抽取带时间戳的音视频转写文本与视频关键帧。安装系统 `ffmpeg`（确保 `ffmpeg` 和 `ffprobe` 在 `PATH` 中可执行）并配置 `asr` 槽位（例如 FunASR、Lemonade 或 OpenAI）即可使用；`ffmpeg` 不是 npm 依赖，不安装也不影响启动和正常使用 OpenMAIC。

未安装 `ffmpeg` 时会自动跳过本地抽取；若配置了 AliDocMind，仍可走云端抽取路径。两者均未配置时，音视频资料会给出明确的配置指引，不会卡死或静默产出空文本。

### 可选：MP4 视频导出（渲染服务）

把课堂导出为 MP4，或导出为可自行渲染的 [Hyperframes](https://www.npmjs.com/package/@hyperframes/producer) 项目，需要 Chromium + FFmpeg（Node 24），因此运行在独立的 `render-service` 容器中，而不在应用内。没有该服务时，导出菜单只提供字幕。

它是可选的，通过 `video-export` compose profile 启动：

```bash
docker compose --profile video-export up --build
```

应用通过 `RENDER_SERVICE_URL`（已在 `docker-compose.yml` 中预设）自动检测渲染服务并开放 MP4 与 Hyperframes 导出；独立部署与并发调优见 [`render-service/README.md`](render-service/README.md)。升级时，请在升级应用的同时或之前升级渲染服务：渲染服务比应用旧时，菜单不提供视频导出。

### 可选：MinerU（增强文档解析）

[MinerU](https://github.com/opendatalab/MinerU) 提供更强的表格、公式和 OCR 解析能力。你可以使用 [MinerU 官方 API](https://mineru.net/) 或[自行部署](https://opendatalab.github.io/MinerU/quick_start/docker_deployment/)。

在 `openmaic.yml` 中声明它并分配给 `document` 槽位：官方 API 使用 `mineru-cloud`，自行部署的实例使用 `mineru` 并填写其 `baseUrl`。

```yaml
providers:
  mineru:
    preset: mineru-cloud
    apiKey: ${PDF_MINERU_CLOUD_API_KEY}

slots:
  document: mineru
```

### 可选：MiniCPM-OCR（文档解析）

[MiniCPM-OCR](https://github.com/OpenBMB/MiniCPM-OCR) 是 OpenBMB 推出的轻量开源 OCR 模型，支持文字、表格、公式和版面解析。可以使用托管 API（需要 API Key），也可以把 `baseUrl` 指向官方 SDK 提供的 MiniCPM-OCR Web Demo（路由位于 `/api` 下）。

```yaml
providers:
  minicpm-ocr:
    preset: minicpm-ocr
    apiKey: ${PDF_MINICPM_OCR_API_KEY}

slots:
  document: minicpm-ocr
```

### 可选：VoxCPM2（自托管 TTS，支持音色克隆）

[VoxCPM2](https://github.com/OpenBMB/VoxCPM) 是 OpenBMB 开源的 TTS 模型，支持声音克隆。OpenMAIC 自带适配器，把 VoxCPM 跑在自己机器上即可对接。

**1. 部署 VoxCPM 后端。** 三种部署形态，背后是同一套 OpenMAIC 适配器，在 `openmaic.yml` 中用 `options.backend` 选择（见第 2 步）。

| 后端 | 接口 | 适用场景 |
| --- | --- | --- |
| **vLLM-Omni** | `/v1/audio/speech` | OpenAI 兼容的语音接口，适合 GPU 服务器 |
| **Python API** | `/tts/upload` | 官方 VoxCPM Python 运行时（FastAPI） |
| **Nano-vLLM** | `/generate` | 轻量级 Nano-vLLM FastAPI 部署 |

每种后端的具体启动步骤见 [VoxCPM 仓库](https://github.com/OpenBMB/VoxCPM)。

**2. 在 OpenMAIC 中配置。** VoxCPM2 运行在你自己的网络中，因此由部署在 `openmaic.yml` 中配置（不需要 API Key）；工作区不能在 **设置 → 模型服务** 中添加它：

```yaml
providers:
  voxcpm:
    preset: voxcpm-tts
    baseUrl: http://localhost:8000/v1
    options:
      backend: vllm-omni          # vllm-omni（默认）| python-api | nano-vllm

slots:
  tts: voxcpm
```

音色注册只在 `vllm-omni` 后端可用；`python-api` 和 `nano-vllm` 会随每次请求发送音色提示。

**3. 管理音色。** 把 VoxCPM2 分配给 `tts` 槽位后，打开 **设置 → 模型服务 → 语音合成 → VoxCPM2**（只有 `tts` 解析到 `voxcpm-tts` 服务商时才会出现音色管理）。三种音色模式：

<img src="assets/voxcpm/voxcpm-voice-manager.png" width="85%" alt="VoxCPM2 音色管理：Auto / Prompt / Clone 三种模式" />

- **Auto Voice**（默认）：合成时根据每个智能体的人设动态生成 voice prompt，零配置。
- **Prompt 音色**：用自然语言描述音色，例如 *"温暖的女性教师嗓音，平静而鼓励，中等音调"*。
- **Clone 音色**：上传一段参考音频或在浏览器里录一段。音频保存在当前浏览器（IndexedDB）中，每次合成时发给后端。

---

## ✨ 功能特性

### Agent 工作台

工作台为 OpenMAIC 提供对话式建课智能体。会话持久化在 Runtime 中，服务重启后可继续恢复，运行中支持随时插话纠偏，并向界面推送可回放的事件流。

开启后，工作台即为首页（`/`，也可通过 `/workspace` 访问）。侧栏聚合搜索、我的课程、知识库、会话与课程列表以及账户设置；主区左侧对话、右侧课堂多标签页并排展示（手机端提供底部 **首页** 与 **我的** 导航）。课堂支持全屏切换学习与编辑，编辑器顶部汇总课程问题列表并提供一键 **用 AI 修复**，课程改动按增量保存，不覆盖其他标签页或智能体的并发修改。未开启时仍保留经典首页。

| 能力领域 | 支持的操作 |
| --- | --- |
| **规划与整理** | 规划系列课程大纲；创建课程与文件夹；重命名与移动课程 |
| **构建与编辑** | 读取和检索课程 DSL；原子化修改单页；生成、复制、插入、删除与重排页面；编辑旁白；检查并修复课程问题 |
| **构建编程项目** | 编写可运行的 Python / Java 编程项目，在离线沙箱验证通过后发布到四环节 PBL 课堂 |
| **利用学习资料** | 上传并抽取文档、音频和视频；检索抽取文本；视觉模型按资产 ID 查阅图片；抓取网页；复用资料素材 |
| **生成多媒体** | 通过已配置的服务端能力生成配图、视频与旁白语音 |
| **导入与检查** | 保留版式导入 `.pptx` 为可编辑课程；按需渲染页面预览做视觉检查 |
| **课堂配置** | 查看可用音色、调整智能体角色名单，并在语音服务支持时克隆或注册音色 |

内置技能（见 [skills/README.md](skills/README.md)）覆盖课程规划、深度调研、交互实验、讲授、工作坊、手账风（Journal Style）、立体书（Papercraft GenUI）、PPT 导入与编辑等，同时也支持按用户持久化保存自定义技能。

### 可插拔存储

OpenMAIC 将课程文档、学习进度、测验、知识库资料、用户技能、会话与资产统一保存在服务端 PostgreSQL 中。`@openmaic/storage` 抽象了这些存储接口（提供 PostgreSQL 实现及面向嵌入场景的浏览器实现），资产二进制可存在 PostgreSQL 或 S3 中；浏览器仅保留音量、布局和本地缓存等设备级状态。

### 深度交互模式

**标准模式**适合快速生成结构化幻灯片讲授内容，而**深度交互模式**会生成沙箱化的交互式 HTML 学习模块，让学习者在课堂内直接调节参数、验证假设并观察即时反馈。

#### 五类交互形态

<table>
<tr>
<td width="50%" valign="top">

**🌐 3D 可视化**

可旋转缩放的三维模型与空间视图，帮助直观理解复杂几何与物理结构。

<img src="assets/interactive_mode/3D_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**⚙️ 模拟实验**

可调参数的仿真环境与过程模型，实时观察变量变化带来的结果演进。

<img src="assets/interactive_mode/simulation_interactive.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**🎮 游戏**

围绕核心知识点设计的闯关与交互小游戏，通过动手练习巩固理解。

<img src="assets/interactive_mode/game_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🧭 思维导图**

可展开浏览的知识图谱，帮助梳理概念层级与前置关联。

<img src="assets/interactive_mode/mindmap_interactive.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**💻 在线编程**

浏览器内直接编写、运行与迭代代码，面向算法与程序设计课程的动手实践。

<img src="assets/interactive_mode/code_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

</td>
</tr>
</table>

#### AI 教师联动引导

授课过程中，AI 教师可以直接操作交互组件——高亮关键控件、切换实验条件，并将画面变化与语音讲解同步呈现。

<img src="assets/interactive_mode/teacher_action_interative.gif" width="100%"/>

#### 跨设备响应式体验

生成的交互模块自动适配桌面浏览器、平板与手机屏幕。

<table>
<tr>
<td width="50%" align="center">

**桌面**

<img src="assets/interactive_mode/desktop_interactive.png" width="90%"/>

</td>
<td width="50%" align="center" rowspan="2">

**手机**

<img src="assets/interactive_mode/phone_interactive.png" width="45%"/>

</td>
</tr>
<tr>
<td width="50%" align="center">

**iPad**

<img src="assets/interactive_mode/ipad_interactive.png" width="90%"/>

</td>
</tr>
</table>

#### 寻找面向教育界面生产的专用版本？
如果需要更丰富的交互模板和面向高质量教育 UI 生成的深度优化版本，欢迎了解 [MAIC-UI](https://github.com/THU-MAIC/MAIC-UI)。

### 课堂生成

输入学习主题或上传参考资料——PDF、Word、PowerPoint、电子表格、纯文本、图片、音频和视频均可进入统一资料抽取管线。独立 Runtime 在后台执行两阶段生成流程，关闭浏览器标签页后任务仍会继续推进：

| 阶段 | 说明 |
|------|------|
| **大纲生成** | 解析你的主题与抽取资料，生成可编辑的结构化课程大纲 |
| **场景生成** | 按大纲逐项编译幻灯片、测验、交互模拟或 PBL 里程碑，并配齐媒体与旁白 |

### 课堂组件

<table>
<tr>
<td width="50%" valign="top">

**🎓 幻灯片（Slides）**

支持同步 TTS 语音讲解、聚光灯、激光笔动画、内嵌视频与直接画布编辑。

<img src="assets/slides.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🧪 测验（Quiz）**

由 Runtime 支撑的单选、多选与简答题测验，提供 AI 即时判分与跨设备进度记录。

<img src="assets/quiz.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**🔬 交互式模拟（Interactive）**

沙箱化 HTML 实验组件（物理仿真、流程图等），支持课上实时探索与离线导出。

<img src="assets/interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🏗️ 项目制学习（PBL）**

四环节学习者自主推进的项目工作空间（编程、引导式项目与角色扮演），配备导师、规划师与程序员 AI 伙伴。

<img src="assets/pbl.gif" width="100%"/>

</td>
</tr>
</table>

### 多智能体互动

<table>
<tr>
<td valign="top">

- **课堂讨论** — 由服务端导演循环驱动的多智能体对话，支持随时暂停、续播或插话参与
- **圆桌辩论** — 多位不同人设的智能体从不同视角剖析议题，并配合白板演示重点
- **元素级问答** — 可直接引用任意幻灯片元素、交互组件或白板内容发起针对性提问
- **共享白板** — 智能体在可平移缩放的白板上绘制图表、推导 LaTeX 公式、展示代码，并自动记录可恢复的历史快照

</td>
<td width="360" valign="top">

<img src="assets/discussion.gif" width="340"/>

</td>
</tr>
</table>

### <img src="https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/openclaw.png" height="22" align="top"/> Agent 工作台集成

<table>
<tr>
<td valign="top">

OpenMAIC 内置遵循 `SKILL.md` 标准的可移植技能包（`skills/openmaic/`），可接入 [OpenClaw](https://github.com/openclaw/openclaw)、**Codex**、**DeepSeek**、**WorkBuddy** 等 Agent 工作台，分步骤引导完成在线体验、本地部署、异步建课以及基于 `@openmaic/*` SDK 的二次开发。

通过 [OpenClaw](https://github.com/openclaw/openclaw) 接入后，你可以**直接在飞书、Slack、Discord、Telegram、WhatsApp 等聊天应用中发起建课并获取课堂链接**，无需手动操作终端。

</td>
<td width="360" valign="top">

<img src="assets/openclaw-feishu-demo.gif" width="340"/>

</td>
</tr>
</table>

只需描述你想学或想讲的内容，技能包会在每个关键步骤征得确认后推进：

- **托管模式** — 使用 [open.maic.chat](https://open.maic.chat/) 的访问码直接调用云端生成，无需本地环境
- **自托管模式** — 引导完成拉取仓库、安装依赖、配置模型与启动服务
- **异步进度追踪** — 向 Runtime API 提交生成任务，轮询进度并在完成后推送课程链接
- **SDK 二开指引** — 提供基于 `@openmaic/dsl`、`@openmaic/renderer`、`@openmaic/editor`、`@openmaic/exporter` 与 `@openmaic/storage` 的扩展文档

<table><tr><td>

**通过 ClawHub 一行安装：**

```bash
clawhub install openmaic
```

或在 Codex、DeepSeek、WorkBuddy 等支持 `SKILL.md` 的工作台中，直接导入仓库内的 `skills/openmaic/` 目录（或其压缩包）：

</td></tr></table>

<details>
<summary>配置与详情</summary>

| 阶段 | 技能包负责内容 |
|------|------|
| **检出与安装** | 检测本地已有仓库，或在执行 clone 与安装依赖前征求确认 |
| **服务启动** | 根据场景选择 `pnpm dev`、`pnpm build && pnpm start` 或 Docker Compose |
| **模型配置** | 提供配置建议，由你亲自编辑 `.env.local` 与 `openmaic.yml` |
| **课程生成** | 提交异步生成任务并持续轮询直至产出结果 |

OpenClaw 可选配置（`~/.openclaw/openclaw.json`）：

```jsonc
{
  "skills": {
    "entries": {
      "openmaic": {
        "config": {
          // 托管模式：填写从 open.maic.chat 获取的访问码
          "accessCode": "sk-xxx",
          // 本地部署模式：本地仓库目录与访问地址
          "repoDir": "/path/to/OpenMAIC",
          "url": "http://localhost:3000"
        }
      }
    }
  }
}
```

</details>

### 导出

| 格式 | 说明 |
|------|------|
| **PowerPoint (.pptx)** | 可编辑幻灯片，保留图片、图表与 Office Math 公式；测验、交互与 PBL 场景可选保留为带**在线打开**链接与二维码的占位页 |
| **教学资源包** | 包含上述 `.pptx` 以及每个交互场景的独立可运行网页 |
| **离线 HTML** | 单个无需联网即可完整播放课堂的 HTML 文件：含旁白与字幕、聚光灯/激光笔、幻灯片视频、测验与交互场景（可选是否包含音频） |
| **讲稿与字幕** | 导出 Markdown / Word（`.docx`）讲稿，或单独导出 `.srt` / `.vtt` 字幕文件 |
| **MP4 视频 / Hyperframes** | 服务端持久化渲染 MP4 视频或 Hyperframes 工程包（需启用可选的 `render-service`） |
| **课堂 ZIP** | 包含课程结构与全部媒体资产的可迁移压缩包，适用于备份、分享与跨部署迁移 |

各导出选项差异、超过 400 MB 课程自动打包为 ZIP 的规则以及移动端打开方式，见[导出课堂](packages/docs/content/docs/getting-started.zh-cn.mdx#导出课堂)。

课堂 ZIP 的导出与导入均由 Runtime 在后台异步执行（上传完成后可关闭页面），单包上限 1 GB，单个媒体文件上限 200 MB。也可通过命令行 `openmaic export <课程 id>`（搭配 `--format`）直接导出各类格式。

**离线 / 内网课堂：** 导出课堂（`.maic.zip`）或教学资源包时，OpenMAIC 会将交互场景引用的外部依赖（KaTeX、Three.js 含 `three/addons`、Tailwind CDN、Google Fonts 与图片）以 `data:` URI 内联进导出 HTML，导入离线或内网实例后播放无需访问公网 CDN。导出时受 CORS 等限制无法拉取的资源会被记录并保留原链接；在该能力上线前导出的旧包需重新导出以获得离线播放能力。

### 更多功能

- **语音合成与音色克隆** — 支持多家服务端 TTS 服务商、按智能体定制音色及可选音色克隆
- **语音识别** — 课堂讨论与工作台输入支持麦克风实时语音转写
- **联网搜索与网页读取** — 智能体可在建课与课堂问答期间实时检索资料并读取网页
- **显式服务商治理** — 服务端能力探测、槽位解析、强制关闭开关与启动期强校验，确保部署行为透明可控
- **课程实时同步** — 按页修订号、SSE 变更通知与增量保存保证多标签页及工作台视图实时一致
- **国际化（i18n）** — 界面覆盖 11 种语言、12 个区域设置：简体中文、繁体中文、英文、日文、韩文、俄文、阿拉伯文、葡萄牙文（巴西）、西班牙文（墨西哥）、法文、越南文与德文
- **浅色 / 暗色主题** — 自适应明暗界面主题，兼顾日常与夜间学习场景

---

## 💡 使用场景

<table>
<tr>
<td width="50%" valign="top">

> *"零基础文科生，30 分钟学会 Python"*

<img src="assets/python.gif" width="100%"/>

</td>
<td width="50%" valign="top">

> *"如何上手阿瓦隆桌游"*

<img src="assets/avalon.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

> *"分析一下智谱和 MiniMax 的股价"*

<img src="assets/zhipu-minimax.gif" width="100%"/>

</td>
<td width="50%" valign="top">

> *"DeepSeek 最新论文解析"*

<img src="assets/deepseek.gif" width="100%"/>

</td>
</tr>
</table>

---

## 🤝 参与贡献

欢迎来自社区的各类贡献，无论是提交 Bug 报告、完善文档，还是新增服务商适配与功能 PR。本地开发与校验规范请参考 [CONTRIBUTING.md](CONTRIBUTING.md)。

### 项目结构

```
OpenMAIC/
├── runtime/                    # 独立 Runtime 内核与公开 /api/v1 契约
│   ├── contract/               #   TypeBox Schema 与自动生成的 OpenAPI / TypeScript SDK
│   ├── handlers/               #   生成、课程、文件夹、会话、资料、项目制学习、导出、设置、套餐等
│   └── server/                 #   HTTP/SSE 传输、本地令牌与服务密钥鉴权
│
├── cli/                        # `openmaic` 命令行工具（Runtime SDK 客户端）
├── launcher/                   # dev/start 进程守护与内置 PostgreSQL 16 管理
├── host/                       # 私有部署扩展目录（server、web、proxy、next）
│
├── app/                        # Next.js App Router
│   ├── api/                    #   Web 侧 API 路由
│   │   ├── v1/                 #     鉴权并转发至独立 Runtime
│   │   ├── generate-classroom/ #     异步课堂生成提交与轮询
│   │   ├── chat/               #     多智能体课堂讨论（SSE 流式传输）
│   │   ├── pbl/                #     项目制学习端点
│   │   ├── stages/[id]/        #     课程复制、问题检查、发布/取消发布与角色名单
│   │   ├── persistence/        #     内嵌持久化服务（Runtime/Document Store HTTP 契约）
│   │   └── ...                 #     access-code、identity、stage-meta、proxy-media、sandbox、parse-pdf 等
│   ├── classroom/[id]/         #   课堂回放与编辑页面
│   ├── workspace/              #   Agent 工作台页面
│   └── page.tsx                #   首页（工作台或经典生成入口）
│
├── lib/                        # 核心业务逻辑
│   ├── generation/             #   两阶段课堂生成流水线
│   ├── orchestration/          #   智能体注册表、共享摘要器与类型
│   ├── playback/               #   回放状态机（idle → playing → live）
│   ├── action/                 #   动作执行引擎（语音、白板、特效）
│   ├── ai/                     #   LLM 服务商抽象层
│   ├── api/                    #   Stage API 门面（幻灯片/画布/场景操作）
│   ├── store/                  #   Zustand 状态管理
│   ├── types/                  #   集中式 TypeScript 类型定义
│   ├── audio/                  #   TTS & ASR 服务商
│   ├── media/                  #   图片 & 视频生成服务商
│   ├── persistence/            #   浏览器/服务端持久化接入与 PostgreSQL 适配
│   ├── server/agent-runtime/   #   持久化 Agent 运行器、技能、资料与建课工具
│   ├── export/                 #   PPTX、HTML、讲稿与视频导出协调
│   ├── hooks/                  #   React 自定义 Hooks
│   ├── i18n/                   #   国际化（zh-CN, zh-TW, en-US, ja-JP, ko-KR, ru-RU, ar-SA, pt-BR, es-MX, fr-FR, vi-VN, de-DE）
│   └── ...                     #   prosemirror, storage, pdf, web-search, utils
│
├── components/                 # React UI 组件
│   ├── slide-renderer/         #   基于 Canvas 的幻灯片编辑器和渲染器
│   │   ├── Editor/Canvas/      #     交互式编辑画布
│   │   └── components/element/ #     元素渲染器（文本、图片、形状、表格、图表…）
│   ├── scene-renderers/        #   测验、交互、PBL 场景渲染器
│   ├── generation/             #   课堂生成工具栏和进度
│   ├── workbench/              #   工作台对话与课程引用界面
│   ├── chat/                   #   聊天区域和会话管理
│   ├── settings/               #   设置面板（服务商、Token Plan、TTS、ASR、媒体…）
│   ├── whiteboard/             #   基于 SVG 的白板绘图
│   ├── agent/                  #   智能体头像、配置、信息栏
│   ├── ui/                     #   基础 UI 组件（shadcn/ui + Radix）
│   └── ...                     #   audio, roundtable, stage, ai-elements
│
├── packages/                   # 工作区子包
│   ├── @openmaic/              #   OpenMAIC SDK 系列（已发布至 npm）
│   │   ├── dsl/                #     版本化课程/幻灯片 DSL 契约与校验
│   │   ├── geometry/           #     共享幻灯片布局与几何基础库
│   │   ├── generation/         #     两阶段课堂生成流水线与提示词资产
│   │   ├── renderer/           #     课程渲染器
│   │   ├── editor/             #     幻灯片编辑核心与 React 组件
│   │   ├── importer/           #     PPTX → OpenMAIC 幻灯片导入
│   │   ├── exporter/           #     OpenMAIC 课堂 → PPTX、HTML、讲稿与 ZIP 导出
│   │   └── storage/            #     Runtime/Document/资产存储层（Postgres、S3 等）
│   └── pptxgenjs/              #   定制化 PowerPoint 生成
│
├── render-service/             # MP4 视频导出渲染服务（Chromium + FFmpeg，独立容器）
│
├── skills/                     # 内置运行时技能与外部 Agent 集成技能（详见 skills/README.md）
│   ├── agent-runtime/          #   Agent 工作台内置技能（课程规划、教学风格、编辑、DSL 等）
│   ├── classroom/              #   课堂即时问答讲解技能
│   ├── pbl/                    #   PBL v3 教学流程步骤技能
│   └── openmaic/               #   外部 OpenClaw / ClawHub / IDE 引导式 SOP skill
│       ├── SKILL.md            #     轻量路由层 + 确认规则
│       └── references/         #     按需加载的 SOP 分段（生成、部署、二开等）
│
├── configs/                    # 共享常量（形状、字体、快捷键、主题…）
└── public/                     # 静态资源（logo、头像）
```

### 核心架构

- **独立 Runtime 与公开契约** (`runtime/`, `cli/`) — 独立 Node 进程提供 `/api/v1/*` 接口及自动生成的 OpenAPI 与 TypeScript SDK，由 Web 应用和 `openmaic` 命令行共用
- **启动器与内置 PostgreSQL** (`launcher/`) — 联动守护 Web 服务与 Runtime，未配置 `DATABASE_URL` 时自动管理本地 PostgreSQL 16 实例
- **生成流水线** (`@openmaic/generation`) — 两阶段：大纲生成 → 场景内容生成
- **Agent 运行时** (`lib/server/agent-runtime/`) — 基于 PostgreSQL 的持久会话，支持租约调度、断点恢复、运行中纠偏、技能、资料与建课工具
- **多智能体编排** (`lib/chat/pi/`) — 服务端 Pi 导演循环，通过 `call_agent` 把每轮课堂对话交给各智能体
- **回放与动作引擎** (`lib/playback/`, `lib/action/`) — 回放状态机与动作执行器（语音、白板绘图/文字/形状/图表、聚光灯、激光笔…）
- **存储层** (`@openmaic/storage`) — 可插拔的课程文档、学习进度、资产、Agent 会话、资料与用户技能存储层（PostgreSQL 及可选 S3）
- **宿主扩展层** (`host/`) — 集中承接私有部署的认证、钩子、UI 扩展、代理规则和 Next.js 配置，无需修改核心代码

### 贡献流程

1. Fork 本仓库并克隆到本地
2. 从 `main` 切出功能分支（例如 `git checkout -b feat/your-feature`）
3. 在本地运行格式化、静态检查、类型校验与相关测试（`pnpm format`、`pnpm lint`、`npx tsc --noEmit`）
4. 按 Conventional Commits 规范提交更改并推送至你的 Fork
5. 向 `main` 发起 Pull Request

---

## 💼 商业合作

OpenMAIC 基于 MIT 协议开源，允许免费用于商业场景。机构合作或技术共建请联系：**thu_maic@mail.tsinghua.edu.cn**。

---

## 📝 引用

如果 OpenMAIC 对你的研究或教学工作有所帮助，欢迎引用：

```bibtex
@Article{JCST-2509-16000,
  title = {From MOOC to MAIC: Reimagine Online Teaching and Learning through LLM-driven Agents},
  journal = {Journal of Computer Science and Technology},
  volume = {},
  number = {},
  pages = {},
  year = {2026},
  issn = {1000-9000(Print) /1860-4749(Online)},
  doi = {10.1007/s11390-025-6000-0},
  url = {https://jcst.ict.ac.cn/en/article/doi/10.1007/s11390-025-6000-0},
  author = {Ji-Fan Yu and Daniel Zhang-Li and Zhe-Yuan Zhang and Yu-Cheng Wang and Hao-Xuan Li and Joy Jia Yin Lim and Zhan-Xin Hao and Shang-Qing Tu and Lu Zhang and Xu-Sheng Dai and Jian-Xiao Jiang and Shen Yang and Fei Qin and Ze-Kun Li and Xin Cong and Bin Xu and Lei Hou and Man-Li Li and Juan-Zi Li and Hui-Qin Liu and Yu Zhang and Zhi-Yuan Liu and Mao-Song Sun}
}
```

---

## ⭐ Star History

[![Star History Chart](https://api.star-history.com/svg?repos=THU-MAIC/OpenMAIC&type=Date)](https://star-history.com/#THU-MAIC/OpenMAIC&Date)

---

## 📄 许可证

OpenMAIC 遵循 [MIT License](LICENSE) 开源发布。

### 第三方组件

仓库中内置的以下工作区子包保持其各自原有许可证，不适用根目录的 MIT 协议：

- `packages/pptxgenjs` —— [MIT](packages/pptxgenjs/package.json)（第三方）

整体分发本仓库时，上述子包内的文件须遵循其各自协议条款。
