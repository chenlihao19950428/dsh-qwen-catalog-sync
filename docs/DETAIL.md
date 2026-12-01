# Model catalog refresh

让「上游上了新模型、这边选择器里没有」这件事自己解决。

## 为什么需要它

模型的选项来自 pi-ai 的内置目录：对一个内置目录已经描述的 provider，`discoverModels` **直接回目录、不发网络请求**。所以 token plan 那边新上的模型永远不会自动出现，只能手工往 `cordis.patch.yml` 里写一条。

## 它做什么

`sync_model_catalog` 工具：

1. 用 provider 配置里的 `apiKeyEnv` 读密钥，`GET {baseURL}/models` 拉上游清单；
2. 跟当前配置的 `models` 逐个 id 比对；
3. 对每个没见过的 id 发一次 `max_tokens=1` 的对话探活 —— 图片/视频生成模型直接跳过，不会混进选择器；顺带探测 developer 角色、推理、图片输入；
4. 内置目录认识的 id 只登记 `id`（其余字段继承目录）；目录不认识的写全字段（`name`、`input`、`compat`、`reasoningEfforts`）；
5. `apply: true` 时通过 `ctx.settings.mutate` 写回 profile 配置，和设置页写配置是同一条路径，**热生效，不用重启**。

默认是 dry run；`prune: true` 才会删掉上游已下架、本地还留着的模型。

## Web 面板

不用找 agent：DSH Web 左侧栏会多一个「维护」入口（`main` 面板 + `sidebar.panellist` 行），里面两张卡：

- **模型目录**：显示每个 target 本地已登记多少个模型（可展开看 id），「检查是否有新模型」（dry run）和「刷新模型目录」（写回配置，热生效）两个按钮，结果显示成几行可读的文本。
- **宿主重启**：显示当前 pid / 运行时长 / 可执行文件路径 / 上一次重启结果，「重启宿主」按钮走的是与 `self_restart` 相同的 `dsh-restart-planner` 路径（两段式确认，防误点），排程后页面每 2 秒探活，宿主回来时自动重连并刷新。

宿主侧路由（`web-ui.js`，仅本机回环可用，走宿主 `connection` 准入闸）：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/dsh-qwen-catalog/status` | 宿主 pid/uptime + 各 target 的本地模型 id |
| POST | `/dsh-qwen-catalog/sync` | `{apply, prune, provider}` → 跑一次同步，返回与工具相同的报告 |
| GET | `/dsh-qwen-catalog/restart` | `collectStatus()` 摘要（pid、计划、上次结果、待执行排程） |
| POST | `/dsh-qwen-catalog/restart/schedule` | 排程重启（面板用 3 秒延迟，不注入 resume） |
| POST | `/dsh-qwen-catalog/restart/cancel` | 撤销尚未执行的排程 |

面板用 `currentColor` + `color-mix()` 着色，自动跟随深浅色主题，没有额外主题变量依赖。

## 参数

- `apply`：true 才写配置。
- `provider`：只刷一个 provider，省略即全部 target。
- `prune`：true = 同步移除已下架的 id（默认只增不减）。

## 配置

```yaml
config:
  targets:
    - settingsNs: llm-pi-ai
      provider: qwen-token-plan-cn
      apiKeyEnv: QWEN_TOKEN_PLAN_CN_API_KEY
      baseURL: https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1   # 可省：省略时读 pi-ai 目录里的 baseUrl
      modelDefaults:        # 内置目录不认识的模型用这套容量（目录认识的不受影响）
        contextWindow: 1000000
        maxTokens: 131072
  autoSyncMinutes: 0        # >0 = 启动后延迟 autoSyncDelaySeconds 再每 N 分钟自动登记
  autoSyncDelaySeconds: 120
```

## 边界

- 只写「探测得到的字段」，探不到的留空走默认值，不猜容量；`contextWindow` / `maxTokens` 如需固定，请在写回后手工补。
- 密钥走 `ctx.credentials.resolve(apiKeyEnv)`（管理凭据 > 环境变量），不落盘、不打印；宿主进程环境里的旧 key 失效时也能用，因为凭据里的才是权威值。
- 端点全部 `max_tokens=1`，一次同步的成本约等于几十个 token。