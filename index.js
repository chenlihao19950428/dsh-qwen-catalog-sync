/**
 * dsh-qwen-catalog-sync — 刷新 provider 的模型目录
 *
 * 问题：pi-ai 的模型选择器对「内置目录能描述的 provider」直接回目录、**不发网络请求**
 * （见 @deepseek-ai/dsh-llm-pi-ai 的 discoverModels），所以 token plan 上游上了新模型，
 * 这边永远不会自己出现，只能手工往 cordis.patch.yml 里抄一条。
 *
 * 做法：拿 provider 的 /models 列表，跟当前配置的 models 逐条对比；对没见过的 id
 * 真发一次最小 chat 请求探活（顺便探 developer 角色 / 推理 / 图片输入），
 * 通过 ctx.settings.mutate 写回 profile patch —— 这是设置页同一条热生效路径，
 * 不用重启宿主。
 *
 * @module dsh-qwen-catalog-sync
 */

import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';

import { mountWebUi } from './web-ui.js';

export const name = 'dsh-qwen-catalog-sync';

/** 拿不到就退化，不报错。 */
export const inject = ['tools', 'settings', 'llm', 'credentials'];

/** 64x64 纯白 PNG，用来探模型是否吃图片输入（1x1 会被尺寸校验挡掉）。 */
const PROBE_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoPo33UrYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAMpT0sIcNbcEAAAAAElFTkSuQmCC';

const DEFAULTS = {
  settingsNs: 'llm-pi-ai',
  timeoutMs: 25000,
  autoSyncMinutes: 0,
  autoSyncDelaySeconds: 120,
  /** 这些是服务端路由/决策模型，不是给人选的对话模型，探活了也不写进选择器。 */
  ignoreIds: ['auto', 'decision-model-preview'],
  /** id 命中这些片段就按「媒体模型」跳过（图片/视频/音频），别混进文本选择器。 */
  mediaIdPatterns: ['(^|[-._])(image|video|audio|tts|asr|realtime|omni)([-._]|$)', '^wan\\d'],
  /** 目录里没有的新模型拿它兜底容量（不配就继承 profile 默认）。 */
  modelDefaults: {},
};

/** 工具定义；宿主里用真的 defineTool，单测/裸跑退化成恒等。 */
let defineTool = (def) => def;
try {
  const mod = await import('@deepseek-ai/dsh-tools');
  if (mod && typeof mod.defineTool === 'function') defineTool = mod.defineTool;
} catch {
  /* 没有 @deepseek-ai/dsh-tools 也能跑：register 只要求一个普通对象 */
}

const log = (ctx, level, ...args) => {
  try {
    ctx?.logger?.[level]?.(...args);
  } catch {
    /* 日志失败不许影响主流程 */
  }
};

/** 把 id 变成好看点的显示名：qwen4-max-preview → Qwen4 Max Preview。 */
function titleOf(id) {
  return String(id)
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ');
}

async function postJson(url, apiKey, body, timeoutMs) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { ok: response.ok, status: response.status, json, text };
}

function errorText(result) {
  const message =
    result?.json?.error?.message ??
    result?.json?.message ??
    String(result?.text ?? '').slice(0, 300);
  return String(message).replace(/\s+/g, ' ').trim().slice(0, 240);
}

/**
 * 探一个 id 到底是不是可用的对话模型，以及它认哪些能力。
 * 每次都只有 max_tokens=1，成本可以忽略。
 */
async function probeModel(baseURL, apiKey, id, timeoutMs) {
  const probe = { id, chat: false, developer: false, reasoning: false, image: false, note: '' };
  const chat = await postJson(
    `${baseURL}/chat/completions`,
    apiKey,
    { model: id, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false },
    timeoutMs,
  );
  if (!chat.ok) {
    probe.note = `chat ${chat.status}: ${errorText(chat)}`;
    return probe;
  }
  probe.chat = true;

  const developer = await postJson(
    `${baseURL}/chat/completions`,
    apiKey,
    {
      model: id,
      messages: [
        { role: 'developer', content: 'x' },
        { role: 'user', content: 'ping' },
      ],
      max_tokens: 1,
      stream: false,
    },
    timeoutMs,
  ).catch(() => ({ ok: false }));
  probe.developer = developer.ok === true;
  if (!probe.developer) probe.note = '端点不认 developer 角色';

  const reasoning = await postJson(
    `${baseURL}/chat/completions`,
    apiKey,
    {
      model: id,
      messages: [{ role: 'user', content: '1+1=?' }],
      max_tokens: 64,
      reasoning_effort: 'high',
      stream: false,
    },
    timeoutMs,
  ).catch(() => ({ ok: false, json: undefined }));
  const message = reasoning?.json?.choices?.[0]?.message;
  probe.reasoning = reasoning.ok === true && Boolean(message && (message.reasoning_content ?? message.reasoning));

  const image = await postJson(
    `${baseURL}/chat/completions`,
    apiKey,
    {
      model: id,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is in this image?' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${PROBE_PNG}` } },
          ],
        },
      ],
      max_tokens: 1,
      stream: false,
    },
    timeoutMs,
  ).catch(() => ({ ok: false }));
  probe.image = image.ok === true;

  return probe;
}

/**
 * 目录里没有的模型：字段必须自己写全，否则会退到 provider 默认值（还可能是错的）。
 * 只写探测得到的事实，探不到的就不写。
 */
function buildEntry(probe, defaults = {}) {
  const compat = {
    supportsStrictMode: true,
    supportsStore: false,
    supportsDeveloperRole: probe.developer === true,
  };
  const entry = {
    id: probe.id,
    name: titleOf(probe.id),
    input: probe.image ? ['text', 'image'] : ['text'],
    compat,
  };
  // 目录不认识的新模型没有容量信息，靠配置兜底（不配就不写，继承 profile 默认）
  if (typeof defaults.contextWindow === 'number') entry.contextWindow = defaults.contextWindow;
  if (typeof defaults.maxTokens === 'number') entry.maxTokens = defaults.maxTokens;
  if (probe.reasoning) {
    entry.reasoningEfforts = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' };
    compat.supportsReasoningEffort = true;
  }
  return entry;
}

/** id 是否命中媒体模型模式（字符串按正则编译，大小写不敏感）。 */
function isMediaId(id, patterns) {
  return patterns.some((pattern) => {
    try {
      return (pattern instanceof RegExp ? pattern : new RegExp(String(pattern), 'i')).test(id);
    } catch {
      return false;
    }
  });
}

function modelsOf(providerConfig) {
  const models = providerConfig?.models;
  return Array.isArray(models) ? models : [];
}

function idOf(entry) {
  return typeof entry === 'string' ? entry : entry?.id;
}

async function fetchRemoteIds(baseURL, apiKey, timeoutMs) {
  const response = await fetch(`${baseURL}/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GET /models 失败 ${response.status}：${text.slice(0, 200)}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('GET /models 返回的不是 JSON');
  }
  const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  return rows.map((row) => (typeof row === 'string' ? row : row?.id)).filter(Boolean);
}

/**
 * 解析 provider 的密钥。必须走 ctx.credentials：它按「管理凭据 → 进程环境 → .env」解析，
 * 管理凭据里的新 key 会盖掉 systemd 里那条旧环境变量（踩过：只读 process.env 会 401）。
 */
async function resolveApiKey(ctx, ref) {
  if (ref === void 0) return undefined;
  const name = String(ref);
  try {
    const resolved = await ctx?.credentials?.resolve?.(name);
    if (typeof resolved?.value === 'string' && resolved.value.length > 0) return resolved.value;
  } catch {
    /* 凭据服务不可用就退到环境变量 */
  }
  const fromEnv = process.env[name];
  return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
}

/** DSH 安装树候选根：从进程 argv 里 bin.js 的 node_modules 往上推，最后兜底 /opt/dsh。 */
function installRoots() {
  const roots = [];
  const hinted = process.env.DSH_INSTALL_ROOT ?? process.env.DSH_ROOT;
  if (hinted) roots.push(hinted);
  const argv1 = process.argv[1];
  if (argv1) {
    let dir = dirname(resolvePath(argv1));
    for (let i = 0; i < 8; i += 1) {
      if (basename(dir) === 'node_modules') {
        roots.push(dirname(dir));
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  roots.push('/opt/dsh');
  return [...new Set(roots)];
}

/**
 * provider 没在配置里写 baseURL 时，从 pi-ai 内置目录数据里取：
 * <root>/node_modules/@earendil-works/pi-ai/dist/providers/data/<provider>.json，
 * 结构 { <api>: { <modelId>: { baseUrl, ... } } }，取多数派 —— 升级 DSH 后自动跟着变。
 */
function catalogBaseURL(provider) {
  if (!provider) return undefined;
  const suffix = join('node_modules/@earendil-works/pi-ai/dist/providers/data', `${provider}.json`);
  for (const root of installRoots()) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(root, suffix), 'utf8'));
    } catch {
      continue;
    }
    const counts = new Map();
    for (const models of Object.values(parsed ?? {})) {
      if (!models || typeof models !== 'object') continue;
      for (const model of Object.values(models)) {
        const url = model?.baseUrl ?? model?.baseURL ?? model?.base_url;
        if (typeof url === 'string' && url.length > 0) {
          const trimmed = url.replace(/\/+$/, '');
          counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
        }
      }
    }
    if (counts.size === 0) continue;
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return undefined;
}

/**
 * 没配 targets 时，从 profile 配置里自动发现能查 /models 的 provider。
 * 只挑「配了 apiKeyEnv 且已有 models 列表」的 provider，避免把禁用/未启用的路由也探一遍。
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文
 * @returns {object[]} 自动发现的 target 列表
 */
function discoverTargets(ctx) {
  const out = [];
  let descriptors = [];
  try {
    descriptors = ctx.settings?.describe?.() ?? [];
  } catch {
    return out;
  }
  for (const row of descriptors) {
    const providers = row?.value?.providers;
    if (!providers || typeof providers !== 'object') continue;
    for (const [provider, providerConfig] of Object.entries(providers)) {
      if (!providerConfig || typeof providerConfig !== 'object') continue;
      if (typeof providerConfig.apiKeyEnv !== 'string' || providerConfig.apiKeyEnv === '') continue;
      if (!Array.isArray(providerConfig.models) || providerConfig.models.length === 0) continue;
      out.push({ settingsNs: row.ns, provider, apiKeyEnv: providerConfig.apiKeyEnv });
    }
  }
  return out;
}

/** 对一条 target 做一次同步。 */
async function syncTarget(ctx, target, options) {
  const cfg = { ...DEFAULTS, ...target };
  const ns = cfg.settingsNs;
  const result = { provider: cfg.provider, settingsNs: ns, added: [], skipped: [], pruned: [], total: 0, error: '' };

  const descriptors = ctx.settings.describe();
  const descriptor = descriptors.find((row) => row.ns === ns);
  if (descriptor === void 0) throw new Error(`没有找到配置命名空间 "${ns}"（当前 profile 没装 llm-pi-ai？）`);
  const providerConfig = descriptor.value?.providers?.[cfg.provider];
  if (providerConfig === void 0) throw new Error(`provider "${cfg.provider}" 不在 ${ns} 的配置里`);

  const apiKeyEnv = providerConfig.apiKeyEnv ?? cfg.apiKeyEnv;
  const apiKey = await resolveApiKey(ctx, apiKeyEnv);
  if (!apiKey) throw new Error(`凭据 ${String(apiKeyEnv ?? '(未配置 apiKeyEnv)')} 解析不到值，拿不到密钥`);

  const baseURL = String(providerConfig.baseURL ?? catalogBaseURL(cfg.provider) ?? cfg.baseURL ?? '').replace(/\/+$/, '');
  if (!baseURL) throw new Error(`provider "${cfg.provider}" 既没配 baseURL，pi-ai 目录里也没有，无法查询 /models`);

  const current = modelsOf(providerConfig);
  const currentIds = new Set(current.map(idOf).filter(Boolean));
  const remoteIds = await fetchRemoteIds(baseURL, apiKey, cfg.timeoutMs);
  result.total = remoteIds.length;

  const ignored = new Set(cfg.ignoreIds ?? []);
  const missing = remoteIds.filter(
    (id) => !currentIds.has(id) && !ignored.has(id) && !isMediaId(id, cfg.mediaIdPatterns ?? []),
  );
  for (const id of remoteIds) {
    if (currentIds.has(id) || ignored.has(id)) continue;
    if (isMediaId(id, cfg.mediaIdPatterns ?? [])) {
      result.skipped.push({ id, reason: '媒体模型（图片/视频/音频），不进文本选择器' });
    }
  }

  // 内置目录已经认识的 id 只写 id 就够（其余字段自动继承目录）。
  let catalogIds = new Set();
  try {
    const known = await ctx.llm.discoverModels(ns, { provider: cfg.provider });
    catalogIds = new Set(known.map((row) => row.id));
  } catch {
    /* 拿不到目录就当全都需要写全字段 */
  }

  const additions = [];
  for (const id of missing) {
    let probe;
    try {
      probe = await probeModel(baseURL, apiKey, id, cfg.timeoutMs);
    } catch (error) {
      result.skipped.push({ id, reason: `探活失败：${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (!probe.chat) {
      result.skipped.push({ id, reason: probe.note || '不是可用的对话模型' });
      continue;
    }
    const entry = catalogIds.has(id) ? { id } : buildEntry(probe, cfg.modelDefaults ?? {});
    additions.push({ entry, probe });
    result.added.push({
      id,
      fromCatalog: catalogIds.has(id),
      name: probe.developer === false ? (entry.name ?? id) : (entry.name ?? id),
      capabilities: {
        image: catalogIds.has(id) ? 'inherit' : probe.image,
        reasoning: catalogIds.has(id) ? 'inherit' : probe.reasoning,
        developerRole: catalogIds.has(id) ? 'inherit' : probe.developer,
      },
    });
  }

  let next = [...current];
  if (options.prune === true) {
    const remoteSet = new Set(remoteIds);
    next = next.filter((entry) => {
      const id = idOf(entry);
      if (id === undefined || remoteSet.has(id)) return true;
      result.pruned.push(id);
      return false;
    });
  }
  next = [...next, ...additions.map((row) => row.entry)];

  const changed = additions.length > 0 || result.pruned.length > 0;
  if (options.apply !== true || !changed) {
    result.applied = false;
    result.changed = changed;
    return result;
  }

  await ctx.settings.mutate(
    ns,
    [{ op: 'set', path: ['providers', cfg.provider, 'models'], value: next }],
    options.strictRevision === true ? descriptor.revision : undefined,
  );
  result.applied = true;
  result.changed = true;
  return result;
}

function renderReport(value) {
  if (value.ok !== true) return `模型目录刷新失败：${value.error ?? '未知错误'}`;
  const lines = [];
  for (const row of value.targets ?? []) {
    const head = `${row.provider}（${row.settingsNs}）：远端 ${row.total} 个模型`;
    if (row.error) {
      lines.push(`❌ ${head} —— ${row.error}`);
      continue;
    }
    if (!row.changed) {
      lines.push(`✅ ${head}，本地已是最新（无需变更）`);
      continue;
    }
    const verb = row.applied ? '已写入并热生效' : value.dryRun ? '预览（未写入）' : '未写入';
    lines.push(`${row.applied ? '➕' : '🔍'} ${head}，新增 ${row.added.length} 个 / 移除 ${row.pruned.length} 个 —— ${verb}`);
    for (const item of row.added) {
      const cap = item.capabilities;
      const tag = item.fromCatalog ? '目录已知，只登记 id' : `图片=${cap.image ? '是' : '否'} 推理=${cap.reasoning ? '是' : '否'} developer=${cap.developerRole ? '是' : '否'}`;
      lines.push(`   · ${item.id}（${tag}）`);
    }
    for (const item of row.pruned) lines.push(`   · 移除 ${item.id}`);
    for (const item of row.skipped) lines.push(`   · 跳过 ${item.id}：${item.reason}`);
  }
  if (value.dryRun) lines.push('（dry run：给 apply: true 才会写回配置）');
  return lines.join('\n');
}

/**
 * 挂载插件。
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文
 * @param {object} [config] 插件配置
 */
export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const explicitTargets = Array.isArray(cfg.targets) && cfg.targets.length > 0 ? cfg.targets : null;
  let detectedTargets = null;
  /** 显式配置优先；没配就从 profile 里自动发现（懒解析，等 settings 就绪）。 */
  const targetsOf = () => {
    if (explicitTargets !== null) return explicitTargets;
    if (detectedTargets === null) detectedTargets = discoverTargets(ctx);
    return detectedTargets;
  };

  /** 执行一次同步；provider 为空则跑全部 target。 */
  const runSync = async (options = {}) => {
    const only = options.provider;
    const all = targetsOf();
    const picked = only ? all.filter((row) => row.provider === only) : all;
    if (picked.length === 0) {
      return { ok: false, dryRun: options.apply !== true, targets: [], error: `没有匹配的 target：${only ?? '(全部)'}` };
    }
    const rows = [];
    for (const target of picked) {
      try {
        rows.push(await syncTarget(ctx, target, { apply: options.apply === true, prune: options.prune === true }));
      } catch (error) {
        rows.push({
          provider: target.provider,
          settingsNs: target.settingsNs ?? DEFAULTS.settingsNs,
          added: [],
          skipped: [],
          pruned: [],
          total: 0,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const failed = rows.filter((row) => row.error).length;
    return {
      ok: failed < rows.length,
      dryRun: options.apply !== true,
      targets: rows,
      ...(failed === rows.length ? { error: '全部 target 都失败了' } : {}),
    };
  };

  // Web 面板：把「刷新模型目录」「重启宿主」做成按钮（headless 宿主没有 webServer，自动跳过）。
  mountWebUi(ctx, runSync, targetsOf);

  const disposers = [];

  if (ctx.tools !== undefined && typeof ctx.tools.register === 'function') {
    disposers.push(
      ctx.tools.register(
        defineTool({
          name: 'sync_model_catalog',
          description: [
            '刷新 provider 的模型目录：把上游 /models 里有、本地配置里没有的模型登记进 profile 配置（设置页写配置的同一条路径，改完即热生效，不用重启宿主）。',
            '默认 dry run，只报告会新增什么；apply: true 才写。新增条目会先发一次 max_tokens=1 的探活请求，非对话模型（图片/视频生成）自动跳过。',
            '典型用法：用户说「qwen token plan 出了新模型，这边看不到」→ 直接 apply: true 跑一遍，回报告。',
          ].join('\n'),
          timeoutMs: 180000,
          parameters: {
            apply: {
              type: 'boolean',
              description: 'true = 真的写回配置并热生效；false/省略 = 只报告将要新增的模型。',
            },
            provider: {
              type: 'string',
              description: '只刷新某个 provider（例如 qwen-token-plan-cn）；省略 = 全部已配置的 target。',
            },
            prune: {
              type: 'boolean',
              description: 'true = 同时把上游已经下架、但本地还留着的模型删掉。默认 false，只增不减。',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean', required: true },
                dryRun: { type: 'boolean', required: true },
                targets: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
                error: { type: 'string' },
              },
            },
            render: (_args, value) => [{ type: 'text', text: renderReport(value) }],
          },
          async execute(args) {
            const value = await runSync({
              apply: args?.apply === true,
              prune: args?.prune === true,
              provider: typeof args?.provider === 'string' && args.provider.trim() ? args.provider.trim() : undefined,
            });
            return value;
          },
        }),
      ),
    );
  }

  // 自动同步：给分钟数才开，第一次延后 delaySeconds。
  const minutes = Number(cfg.autoSyncMinutes ?? 0);
  if (Number.isFinite(minutes) && minutes > 0) {
    const run = () =>
      runSync({ apply: true }).then(
        (value) => {
          const changed = (value.targets ?? []).filter((row) => row.changed === true);
          if (changed.length > 0) log(ctx, 'info', 'qwen-catalog-sync: 已自动登记新模型 %o', changed.map((row) => row.added.map((item) => item.id)));
        },
        (error) => log(ctx, 'warn', 'qwen-catalog-sync: 自动同步失败 %s', error instanceof Error ? error.message : String(error)),
      );
    const timer = setTimeout(() => {
      void run();
      const interval = setInterval(() => void run(), minutes * 60_000);
      if (typeof interval.unref === 'function') interval.unref();
      disposers.push(() => clearInterval(interval));
    }, Number(cfg.autoSyncDelaySeconds ?? DEFAULTS.autoSyncDelaySeconds) * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    disposers.push(() => clearTimeout(timer));
  }

  if (typeof ctx.effect === 'function' && disposers.length > 0) {
    ctx.effect(() => () => {
      for (const dispose of disposers.splice(0)) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          /* 卸载失败不阻断宿主退出 */
        }
      }
    }, 'dsh-qwen-catalog-sync: teardown');
  }
}
/** 内部函数导出，给独立冒烟脚本用（宿主不读这些）。 */
export const internals = { probeModel, buildEntry, fetchRemoteIds, syncTarget, titleOf, catalogBaseURL, installRoots, isMediaId };
