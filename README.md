# SimReview

投稿前的 AI 模拟审稿。上传正文、附录和补充材料，大模型会按 OpenReview 的格式写出多份 Official Review、Meta Review 和 Decision，并发布在本地的模拟投稿页上。

- **没有后端存储**：论文、审稿和 API Key 只保存在你的浏览器里。
- **没有构建步骤，没有 npm 依赖**：原生 JavaScript 加一个无状态转发函数。
- **接口通用**：任何 OpenAI 兼容的 `/v1` 接口都可以用，包括本地的 Ollama 和 vLLM。

> 审稿由 AI 生成，只用于自查，不代表任何会议的意见。请不要用它代写你受邀评审的稿件，多数会议禁止把他人的投稿交给大模型。本项目与 OpenReview 无关联。

## 安装

### 一键安装（macOS / Linux / WSL，需要 Node.js 20+ 和 git）

```bash
curl -fsSL https://raw.githubusercontent.com/johnfan12/Simreview/main/install.sh | bash
```

菜单中可选本地运行、部署到 Cloudflare 或部署到 Vercel。跳过菜单：`... | bash -s -- local`（或 `cloudflare`、`vercel`）。

### Windows，或已经下载了代码

```bash
npm start          # 本地运行，打开 http://localhost:5178
npm run setup      # 打开同样的菜单
```

### 网页一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/johnfan12/Simreview)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/johnfan12/Simreview)

| | 本地 | Cloudflare Workers | Vercel |
|---|---|---|---|
| 适合 | 最高隐私、本地模型、内网接口 | 随处访问（推荐的云端方式） | 随处访问 |
| 单次请求时长 | 不限 | 连接保持期间不限 | 最长 300 秒（免费版） |
| 请求体上限 | 25 MB | 25 MB | 默认 4.5 MB |

## 使用

1. 在 **设置** 中填写 Base URL（如 `https://api.example.com/v1`）、API Key 和模型，点 **测试连接**，然后保存。
2. 在 **投稿** 中上传文件，核对自动识别的标题和摘要，然后提交。
3. 审稿逐份出现在论坛页，期间保持标签页打开。失败或中断的审稿可以单独续跑，已完成的不会丢失。

评分采用通用的机器学习会议标准：Soundness、Presentation、Contribution 为 1–4 分，Rating 为 1 / 3 / 5 / 6 / 8 / 10，Confidence 为 1–5 分。会议名称、审稿人数（1–6）、审稿语言和额外要求都可以在设置中修改。

**审稿人设定**默认随机：每位审稿人不重复地抽取一个审稿重点（方法与理论、实验、新颖性、质疑结论、清晰度与实用性、全面权衡）和一种风格（严格挑剔、温和建设性、简短直接、逐条细抠、非本领域、中立克制），并标在审稿上。3 人及以上时，一定有人看方法、有人看实验。风格只影响语气、详略和两可时的打分。想对比论文修改前后的效果时，可以在设置中改成固定。要增改设定，编辑 `public/js/prompts.js` 中的 `PERSONAS` 和 `STYLES`。

**联网 Agent**（可选，在“审稿方式”中切换）：每位审稿人是一个独立的 Agent，Area Chair 也是。它们各自通过 OpenAI Responses API 的 `web_search` 工具查证新颖性、缺失的基线等，再各自输出一份带来源链接的意见。

- 每个 Agent 最多 5 次联网调用，搜索和打开网页都计数。上限由 `max_tool_calls` 控制；接口不支持该参数时，程序会在第 6 次调用时中断搜索。
- 接口和模型都要支持 `/v1/responses` 与 `web_search`，可以用“测试连接”检查。
- 请求固定带 `store: false`，要求服务商不保存这次响应。
- **搜索词由模型根据论文拟定，会到达搜索引擎。** 提示词禁止写入标题、作者、方法名、原句和具体数值，但无法完全保证。每份意见下会列出实际的搜索词和来源。高度保密的稿件请用标准方式。
- Agent 耗时较长，Vercel 单次请求最长 300 秒，建议直连、用 Cloudflare 或本地运行。

**思考强度**可以在设置中选择（关闭、低、中、高、最高）。各家开启思考的参数不同，程序会按 API 域名自动选择格式，并显示实际发送的参数。使用第三方中转站时，可以在“高级”中手动指定格式，或用 JSON 添加任意请求参数。

**token 预估**：上传后会显示正文、附录和补充材料各自的预估 token 数，以及是否超出设置中的上限。估算在本地完成，论文正文的误差约 6%，代码会偏高；不同模型的分词方式不同，请留一些余量。审稿完成后会显示 API 返回的实际用量。

默认只发送文本，模型看不到图。使用视觉模型时，可以在设置中开启页面图像。

## 论文会经过哪里

| 数据 | 位置 |
|---|---|
| PDF、ZIP、审稿 | 浏览器 IndexedDB |
| API Key、设置 | 浏览器 localStorage（明文） |
| 提取出的论文文本（和可选的页面图像） | **发送给你配置的模型 API**，这是审稿的必要步骤 |
| 联网 Agent 的搜索词（默认关闭） | 经模型服务商发送给搜索引擎 |

- 模型服务商会看到论文内容，是否留存取决于它的条款。完全不出本机的做法是本地运行，并使用 Ollama 等本地模型。
- 如果 API 允许浏览器跨域访问，请求会直接发给它。不允许时，请求经过你自己部署的 `/api/proxy`。转发代码不保存也不记录内容，但数据会在内存中经过 Cloudflare 或 Vercel。在设置中选择“仅直连”可以禁用转发。
- 页面不加载任何第三方资源，PDF 和 ZIP 都在浏览器内解析。
- 清除浏览器数据会删除所有投稿，重要的审稿请导出 Markdown。数据按网址隔离，更换域名或端口后看不到旧数据。

## 保护公开部署（可选）

部署后的网址任何人都能打开。他们看不到你的数据和 Key，但可以借用你的转发。可以设置以下环境变量：

| 变量 | 作用 |
|---|---|
| `ACCESS_CODE` | 使用转发时必须提供的访问码，在页面设置中填写 |
| `ALLOWED_HOSTS` | 允许转发的 API 域名，用逗号分隔，如 `api.openai.com,api.deepseek.com` |

```bash
npx wrangler@4 secret put ACCESS_CODE                  # Cloudflare
npx vercel env add ACCESS_CODE production && npm run deploy:vercel   # Vercel
```

转发只接受 `/chat/completions`、`/responses` 和 `/models`。云端版本还会拒绝非 HTTPS、IP 和内网地址，本地版本允许这些地址，以便使用本地模型。

## Fork 之后

把安装命令和部署按钮指向你自己的仓库（需要是公开仓库）：

```bash
node scripts/setup.mjs set-repo <用户名>/<仓库名>
```

## 开发

```
public/          静态前端（js/prompts.js 是审稿表单和提示词）
lib/proxy.js     转发逻辑，三种部署方式共用
worker/ api/     Cloudflare 和 Vercel 的入口
scripts/         本地服务和安装菜单
```

运行测试：`npm test`。`public/vendor/` 中是 [pdf.js](https://github.com/mozilla/pdf.js) 6.5.438（Apache-2.0）、[fflate](https://github.com/101arrowz/fflate)（MIT）和 [KaTeX](https://github.com/KaTeX/KaTeX)（MIT）。

## English

SimReview is a local-first AI peer-review simulator with an OpenReview-style forum. Upload a paper, appendix and supplementary ZIP; any OpenAI-compatible `/v1` API writes the reviews, meta-review and decision. Papers, reviews and API keys stay in your browser; the extracted text goes only to the API you configure, directly or through your own stateless relay. Run `npm start` locally, or `npm run setup` to deploy to Cloudflare Workers or Vercel. The interface is available in English and Chinese.

MIT License
