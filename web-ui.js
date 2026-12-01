/**
 * dsh-qwen-catalog-sync — Web 面板的宿主半身
 *
 * 浏览器里那块面板只有一件事要做：把「刷新模型目录」和「重启宿主」变成按钮。
 * 按钮背后是这里的四条路由 —— 它们跟工具走同一套实现（syncTarget / restart-planner
 * 的 core.js），所以面板、工具、CLI 三条路的语义一致，不会各写一份。
 *
 * 为什么自己注册 HTTP 路由而不是用 ctx.remote：remote 只暴露核心服务的方法，
 * 插件的自定义能力没有 RPC 出口；webServer.register 是宿主公开的扩展点。
 *
 * @module dsh-qwen-catalog-sync/web-ui
 */

import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 面板调用的接口前缀。 */
const PREFIX = '/dsh-qwen-catalog';

/** 请求体上限：四个字段的小 JSON，64KB 足够，也挡住误发的大包。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 一次 UI 触发的重启最多等多久让端口回来（helper 自己还有 healthSeconds）。 */
const UI_RESTART = { delaySeconds: 3, quietSeconds: 1, maxWaitSeconds: 30 };

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  const value = JSON.parse(text);
  return value !== null && typeof value === 'object' ? value : {};
}

/**
 * 跑一遍宿主的请求准入。
 *
 * dsh web 的 `connection` 服务带 `requestRejection`：它就是宿主自己 API 用的那道
 * 门（token / cookie / Origin / Host）。拿不到这个服务时（老宿主）退回只认
 * loopback + 同源，绝不放行一个来源不明的 POST —— 这些路由能重启进程。
 */
function rejectionOf(ctx, request) {
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined;
  const gate = connection?.requestRejection;
  if (typeof gate === 'function') {
    try {
      const status = gate.call(connection, request);
      if (status !== undefined) return status;
      return undefined;
    } catch {
      return 403;
    }
  }
  const host = String(request.headers.host ?? '');
  const authority = host.replace(/:\d+$/, '').toLowerCase();
  const loopback = authority === '127.0.0.1' || authority === 'localhost' || authority === '[::1]' || authority === '::1';
  if (!loopback) return 403;
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== 'null') {
    try {
      if (new URL(origin).host !== host) return 403;
    } catch {
      return 403;
    }
  }
  return undefined;
}

/** profile 目录：patch 文件所在目录（settings 的 documentPath）。 */
function profileDirOf(ctx) {
  const documentPath = ctx?.settings?.documentPath;
  if (typeof documentPath === 'string' && documentPath !== '') return dirname(documentPath);
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  return join(home, 'profiles', 'web');
}

/** 懒加载 dsh-restart-planner 的宿主实现（它装在 profile 的 node_modules 里）。 */
let plannerCache;
async function restartPlanner(ctx) {
  if (plannerCache !== undefined) return plannerCache;
  const dir = profileDirOf(ctx);
  const require = createRequire(join(dir, 'package.json'));
  const corePath = require.resolve('dsh-restart-planner/core');
  const planPath = require.resolve('dsh-restart-planner/plan');
  const [core, plan] = await Promise.all([
    import(pathToFileURL(corePath).href),
    import(pathToFileURL(planPath).href),
  ]);
  plannerCache = { core, plan };
  return plannerCache;
}

/** restart-planner 的公共选项：状态目录、会话根、体检地址、调用方 pid。 */
function plannerOptions(ctx, plan, port) {
  return {
    stateDir: plan.resolveStateDir(process.env, homedir()),
    sessionRoot: plan.resolveSessionRoot(process.env, homedir()),
    healthUrl: `http://127.0.0.1:${port}/`,
    callerPid: process.pid,
    config: { ...plan.DEFAULTS },
  };
}

/** 本地已登记的模型 id（只读，给面板显示"本地 N 个"）。 */
function localModels(ctx, settingsNs, provider) {
  try {
    const descriptor = ctx.settings.describe().find((row) => row.ns === settingsNs);
    const list = descriptor?.value?.providers?.[provider]?.models;
    if (!Array.isArray(list)) return [];
    return list.map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter((id) => typeof id === 'string');
  } catch {
    return [];
  }
}

/**
 * 在 Web 宿主上挂载面板路由。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文
 * @param {(options: {apply?: boolean, prune?: boolean, provider?: string}) => Promise<object>} runSync
 * @param {object[]|(() => object[])} targets 已配置的同步目标（数组或取数组的函数）
 */
export function mountWebUi(ctx, runSync, targets) {
  const targetsNow = () => (typeof targets === 'function' ? targets() : targets);
  if (typeof ctx.inject !== 'function') return;
  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer;
    if (server === undefined || typeof server.register !== 'function') return;
    const port = () => server.port ?? Number(process.env.PORT ?? 0);

    /** 每条路由都先过准入，再看方法。 */
    const wrap = (method, handler) => async (request, response) => {
      const rejected = rejectionOf(ctx, request);
      if (rejected !== undefined) {
        sendJson(response, rejected, { ok: false, error: '需要先登录 DSH / not admitted' });
        return;
      }
      if (request.method !== method) {
        response.writeHead(405, { allow: method });
        response.end();
        return;
      }
      try {
        const value = await handler(request, response);
        if (value !== undefined && !response.writableEnded) sendJson(response, 200, value);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!response.writableEnded) sendJson(response, 500, { ok: false, error: message });
      }
    };

    const routes = [
      {
        kind: 'exact',
        path: `${PREFIX}/status`,
        handler: wrap('GET', async () => ({
          ok: true,
          pid: process.pid,
          uptimeSeconds: Math.round(process.uptime()),
          targets: targetsNow().map((target) => ({
            provider: target.provider,
            settingsNs: target.settingsNs ?? 'llm-pi-ai',
            local: localModels(ctx, target.settingsNs ?? 'llm-pi-ai', target.provider),
          })),
        })),
      },
      {
        kind: 'exact',
        path: `${PREFIX}/sync`,
        handler: wrap('POST', async (request) => {
          const body = await readJsonBody(request);
          return runSync({
            apply: body.apply === true,
            prune: body.prune === true,
            provider: typeof body.provider === 'string' && body.provider.trim() !== '' ? body.provider.trim() : undefined,
          });
        }),
      },
      {
        kind: 'exact',
        path: `${PREFIX}/restart`,
        handler: wrap('GET', async () => {
          const { core, plan } = await restartPlanner(ctx);
          const status = await core.collectStatus(plannerOptions(ctx, plan, port()));
          return {
            ok: true,
            self: status.self,
            plan: status.plan ?? null,
            planError: status.planError ?? null,
            pending: status.pending ?? null,
            last: status.last ?? null,
            stateDir: status.stateDir,
          };
        }),
      },
      {
        kind: 'exact',
        path: `${PREFIX}/restart/schedule`,
        handler: wrap('POST', async (request) => {
          const body = await readJsonBody(request);
          const delay = Number.isFinite(Number(body.delaySeconds)) ? Math.max(0, Math.round(Number(body.delaySeconds))) : UI_RESTART.delaySeconds;
          const { core, plan } = await restartPlanner(ctx);
          const result = await core.scheduleRestart({
            ...plannerOptions(ctx, plan, port()),
            schedule: {
              delaySeconds: delay,
              quietSeconds: UI_RESTART.quietSeconds,
              maxWaitSeconds: UI_RESTART.maxWaitSeconds,
              reason: typeof body.reason === 'string' ? body.reason : 'Web 面板手动重启',
            },
            dryRun: body.dryRun === true,
          });
          return {
            ok: true,
            id: result.id,
            helperPid: result.helperPid ?? null,
            schedule: result.schedule ?? null,
            plan: result.plan ?? null,
          };
        }),
      },
      {
        kind: 'exact',
        path: `${PREFIX}/restart/cancel`,
        handler: wrap('POST', async () => {
          const { core, plan } = await restartPlanner(ctx);
          const result = await core.cancelPending(plannerOptions(ctx, plan, port()));
          return { ok: result.ok === true, ...result };
        }),
      },
    ];

    for (const route of routes) {
      if (typeof scope.effect === 'function') scope.effect(() => server.register(route));
      else server.register(route);
    }
  });
}