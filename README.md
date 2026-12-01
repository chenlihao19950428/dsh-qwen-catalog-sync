# dsh-qwen-catalog-sync

让 **上游新模型自己出现在 DSH 的模型选择器里** —— 不用再手工往 `cordis.patch.yml` 里抄一条。

DSH 的模型选择器对「pi-ai 内置目录能描述的 provider」直接读本地目录、**不发网络请求**
（`@deepseek-ai/dsh-llm-pi-ai` 的 `discoverModels`），所以供应商那边上了新模型，这边永远不会自己出现。
这个插件补上了这一环：拉 provider 的 `/models`，跟本地配置逐条比对，对没见过的 id 先探活，
再走 `ctx.settings.mutate()` 写回 profile 配置 —— 和设置页写配置是同一条路径，**改完即热生效，不用重启**。

## 功能

- 🔍 **检查是否有新模型**：dry run，只报告会新增什么，不写配置
- ➕ **刷新模型目录**：写入并热生效；新模型先发一次 `max_tokens=1` 的最小请求探活
  - 探活同时判断：chat 可用 / 是否认 `developer` 角色 / 是否支持 `reasoning_effort` / 是否吃图片输入
  - 图片 / 视频 / 音频 / 路由类模型按 id 正则自动跳过，不混进文本选择器
  - 目录里已有的 id 只登记 `{ id }`（其余字段继承目录），目录没有的才写全字段
- 🖥 **Web 面板**：DSH Web 左栏「维护」→ 模型目录卡 + 宿主重启卡，点一下就行
- 🔁 **宿主重启**：面板里可直接排程重启（等同 `self_restart`），两段确认 + 可撤销
- 🤖 **Agent 工具**：`sync_model_catalog`（`apply: true` 才写），默认 dry run

![panel](docs/screenshot.png)

## 适用范围（重要）

这个插件解决的是**一类特定病因**，不是「任意厂商的模型发现」：

1. provider 挂在 `llm-pi-ai` 下、且能被 pi-ai 内置目录描述 —— 这正是「上游上新了这边永远不出现」的来源；
2. 该 provider 的 `/models` 是 OpenAI 兼容形状 `{"data":[{"id":"…"}]}`（已实测：Qwen Token Plan、DeepSeek 官方 `api.deepseek.com`）；
3. profile 里能解析到凭据（`apiKeyEnv` → `ctx.credentials.resolve`）；
4. 新 id 至少能用 `chat/completions` + `max_tokens=1` 打通（探不通的会进 `skipped`，不会被静默写入）。

**不适用**：Gemini 风格 `{"models":[{"name":"models/…"}]}`、OAuth 等非 `apiKeyEnv` 凭据、
只有非 chat 接口的厂商、以及挂在其它适配器上的 provider（例如 `llm-deepseek-api-key`
自己在启动时联网发现，不需要本插件）。要覆盖这些需要扩展 `modelListPath` / 探活方式。

## 安装

Web 界面：**Plugins → Add plugin**，填 `dsh-qwen-catalog-sync`（npm 发布后）或 `github:<user>/<repo>`。

命令行：

```sh
dsh plugin --profile web add dsh-qwen-catalog-sync
```

装完重启一次 DSH（插件宿主侧代码要重新加载；面板是客户端热插的，之后改 UI 不用重启）。

## 配置

默认**自动发现**：profile 里凡是「配了 `apiKeyEnv` 且已有 `models` 列表」的 provider 都会同步。
想只同步某一个，或给目录里没有的新模型兜底容量：

```yaml
- insert:
    - id: qwen-catalog-sync
      name: 'dsh-qwen-catalog-sync'
      config:
        targets:
          - settingsNs: llm-pi-ai
            provider: qwen-token-plan-cn
            apiKeyEnv: QWEN_TOKEN_PLAN_CN_API_KEY
            modelDefaults:        # 目录不认识的模型没有容量信息
              contextWindow: 1000000
              maxTokens: 131072
        autoSyncMinutes: 0        # 0 = 只手动；给分钟数 = 定时自动登记
```

字段一览：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `targets` | `[]` | 同步目标；空 = 自动发现 |
| `settingsNs` | `llm-pi-ai` | provider 所在配置命名空间 |
| `apiKeyEnv` | 取 provider 配置 | 凭据引用名，经 `ctx.credentials.resolve()` 解析 |
| `modelDefaults` | `{}` | 新模型兜底 `contextWindow` / `maxTokens` |
| `ignoreIds` | `auto`, `decision-model-preview` | 不登记的路由类 id |
| `mediaIdPatterns` | 媒体正则 | 命中的 id 按媒体模型跳过 |
| `autoSyncMinutes` | `0` | 定时自动同步间隔 |

## Web 面板

宿主侧 5 条路由，全部过宿主自己的 `connection.requestRejection` 准入闸（与 `/api` 同一道门）：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/dsh-qwen-catalog/status` | 宿主 pid/运行时长 + 每个 target 已登记的模型 id |
| POST | `/dsh-qwen-catalog/sync` | `{apply, prune, provider}` 执行同步 |
| GET | `/dsh-qwen-catalog/restart` | 重启计划与上次结果 |
| POST | `/dsh-qwen-catalog/restart/schedule` | 排程重启（`{delaySeconds, reason, dryRun}`） |
| POST | `/dsh-qwen-catalog/restart/cancel` | 撤销未执行的排程 |

## 要求

- DSH `0.2.2-rc.5` 及以上（0.2.1 没有 `dsh.client` 契约与 `ctx.settings.mutate` 的 volatile 热写）
- Node `>= 22`

## License

MIT