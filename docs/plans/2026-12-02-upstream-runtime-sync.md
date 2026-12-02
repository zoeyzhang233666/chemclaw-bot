# ChemClaw 上游同步与验收

2026-12-02。开发基线为 ChemClaw `dc91bec6`。主要参照 DS-Bot 稳定版 `eafb1caa`（v0.4.5），同时核对 `dev` 的 `6d4a5ccc`。两条上游分支均使用 DSH `0.2.2-rc.5`。开发从 ChemClaw 主线分出，延续现有 Compose、插件入口、Electron Web 前端与个人数据目录。 [ChemClaw 基线](https://github.com/zoeyzhang233666/chemclaw-bot/commit/dc91bec6eb632d40a75621b8091ccde434292ec7) · [DS-Bot 稳定版](https://github.com/Fei-Craft/DS-Bot/commit/eafb1caa20a3861c831c54733ba784d9d2138def) · [DS-Bot dev](https://github.com/Fei-Craft/DS-Bot/commit/6d4a5ccc41faa5afcfeeed6769897ff0499acdb8)

## 已落地的边界

- `app/package.json`、桌面旧引擎的声明、测试 Harness 与 Docker 默认版本统一到 rc.5。现行桌面入口是 `app/src/profile.mjs` 的 DSH Web 模式，旧 `app/engine` 在退休 bundle 清单中。桌面端直接声明 `dsh-error`，使当前 `legacy-peer-deps` 安装和打包依赖图包含它。CI 对比应用与 Harness 的版本后，使用测试 Harness 的锁文件安装。
- `src/host/models.js` 成为上下文压力检查和管家共享的模型元数据边界。借鉴上游的统一模型窗口查询边界，只在同一路由的查询仍活跃时复用。路由配置变化复用原有目录失效钩子，已完成及失败的查询都可重新读取。`parts.js` 继续决定压缩阈值、检查点与原会话归档。 [上游窗口解析](https://github.com/Fei-Craft/DS-Bot/blob/eafb1caa20a3861c831c54733ba784d9d2138def/ds-bot/src/host/context-runtime.js)
- `src/host/skill-routing.js` 在遍历角色能力前判定自动匹配是否适用，并以一次遍历选出原有规则的最佳 Skill。角色目录、显式 `/skill`、群聊转交和 DSH 原生 Skill 入口保留。普通问候只跳过 ChemClaw 的匹配工作，模型输入目录仍由 DSH 管理。

## 后续阶段与验收

1. **上下文、缓存与历史。** 现有 `parts.js`、`steward.js`、`chat-index.js` 已支持分段、压缩和可回查历史。按现有私聊、群聊、旧段及附件归属，单独验证上游 `context-pack.js` 的组包和 `cache-key.js` 的稳定标识。在旧版合成 Session 上比较原话、工具结果、附件引用和历史锚点的回查结果。缓存实验需测供应商返回的实际输入及命中 Token、首段文本耗时和模型请求次数。 [上游上下文组包](https://github.com/Fei-Craft/DS-Bot/blob/eafb1caa20a3861c831c54733ba784d9d2138def/ds-bot/src/host/context-pack.js) · [上游缓存标识](https://github.com/Fei-Craft/DS-Bot/blob/eafb1caa20a3861c831c54733ba784d9d2138def/ds-bot/src/host/cache-key.js)
2. **Skill 与 MCP 按需发现。** 当前 Skill 正文按需读取，角色摘要仍在上下文中。MCP 则会在 Agent 准备阶段完成工具发现；公司共享连接走 `company-connectors.js`，自定义连接由 `capabilities.js` 按 Agent 管理。优先在自定义 MCP 中试验短目录、显式发现及首次启用，验证关闭、超时、凭据轮换、并发首次发现和权限申请，并保留原有直接调用兼容入口。上游 MCP 对外接入 API 与 ChemClaw 的出站数据源分属两条路径。Code Mode 的 hybrid 本身同时保留普通工具 schema 和代码工具，先用固定工具链实测，再决定是否引入。 [上游连接器](https://github.com/Fei-Craft/DS-Bot/tree/eafb1caa20a3861c831c54733ba784d9d2138def/ds-bot/src/host/connectors) · [上游 Code Mode](https://github.com/Fei-Craft/DS-Bot/blob/eafb1caa20a3861c831c54733ba784d9d2138def/docs/plans/2026-11-18-code-mode.md)
3. **网页抓取。** ChemClaw 默认使用免费搜索和 `fs-quality-fetch`，后者已有独立的 HTTP 和本机浏览器兜底，其临时浏览器配置目录与进程沙箱是两项独立的控制，现有抓取依赖会使用 `--no-sandbox`。上游 `web-fetch.js` 增加了网络限制、预算和浏览器进程隔离。通过 DSH 的 provider 接口分别测试重定向、私网、取消、浏览器资源释放和公开网页结果质量，在可选配置验证之后再评估默认值。 [上游抓取实现](https://github.com/Fei-Craft/DS-Bot/blob/eafb1caa20a3861c831c54733ba784d9d2138def/ds-bot/web-fetch.js)
4. **稳定性与调度。** 先引入只读的 Session 损坏诊断，对合成故障记录生成可核验诊断和副本。当前 `context-recovery.js` 处理上下文反复溢出，`requests.js` 和已合并 #171 保护已有投递语义。后续逐项验收 DSH 回执、任务逻辑地址、停止和去重，再评估上游 SQLite 协调层。恢复测试至少包含写入后崩溃、重启中的重复入站、审批未结、迟到结果与旧 IM 路由。 [上游会话诊断](https://github.com/Fei-Craft/DS-Bot/blob/eafb1caa20a3861c831c54733ba784d9d2138def/ds-bot/src/host/session-recovery.js) · [上游消息协调](https://github.com/Fei-Craft/DS-Bot/blob/eafb1caa20a3861c831c54733ba784d9d2138def/docs/plans/2026-11-25-message-coordination.md)

通用模块接管模型、会话、投递及能力挂载。化工种子、研究与行情、公司接入、APIHub 和文件交付通过现有能力、模型及展示接口接入。账号及商业化沿公司侧既有入口演进。先用模块之间现有接口约束依赖，再按需要拆文件。账本或任务结构变更须在写入前通过旧资料预检、崩溃测试及回滚演练，保持原始数据可读。

## 草稿 PR

- **#154** 建议结束这个整体迁移 PR，保留原分支和提交作为参考。最新 HEAD `cedd0a74` 有 68 个提交，涉及群聊、Bot 私信、记忆、前端和实验性恢复。其 CI 已通过，默认迁移与真实重启尚未验收。优先复用其中的失败注入用例和旧记录兼容策略。 [PR #154](https://github.com/zoeyzhang233666/chemclaw-bot/pull/154) · [CI](https://github.com/zoeyzhang233666/chemclaw-bot/actions/runs/44255284630)
- **#168** 建议保留为单独草稿。最新 HEAD `d90b41bb` 的两个文件都围绕微信排队回复。CI 已通过，仍需确认实机重启及 `consumedOn` 在进程突然退出时的持久化窗口。 [PR #168](https://github.com/zoeyzhang233666/chemclaw-bot/pull/168) · [CI](https://github.com/zoeyzhang233666/chemclaw-bot/actions/runs/45368769391)

## 复测方法

使用相同 Node、操作系统、Mock 模型和用例，在基线和候选各自的工作树安装锁文件。以下命令都从仓库根目录运行，命名区分两份隔离数据。

```sh
npm ci --prefix chemclaw-bot
npm run --prefix chemclaw-bot harness
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefix app
npm test --prefix chemclaw-bot
npm run --prefix chemclaw-bot lint
npm test --prefix app
node --expose-internals app/scripts/check-chemclaw-hmr.mjs
node --expose-internals chemclaw-bot/dev/bench-windows.mjs smoke-baseline > before.log 2>&1
```

候选工作树采用 `smoke-candidate` 和 `after.log`。使用候选分支的 `chemclaw-bot/dev/compare-smoke.mjs`，依次传入基线 stdout、基线 `.dsh-test-smoke-baseline/mock.jsonl`、候选 stdout 和候选 `.dsh-test-smoke-candidate/mock.jsonl`。比较报告仅输出聚合值。冒烟计时包含固定静默等待，Mock 根据输入大小估算 Token，正式评估仍需固定模型和任务样本，采集真实模型计费及首段文本耗时。上线前还需核对 Windows/macOS 安装包、Docker、公司连接、APIHub、市场数据和 IM 实机路径。

本地 macOS arm64 / Node 24.22.3 实测，两组均通过 51 项冒烟场景，中位耗时均为 5.3 秒。模型请求从 155 到 157 次，模拟输入估计从 4,009,115 到 4,151,558。候选多了一次管家判断和一次压缩或交接辅助请求，下一轮应固定后台任务顺序，分别核对这两类调用和前台提示词大小。本次数据支持功能回归判断，真实模型首段文本耗时及费用仍待测量。
