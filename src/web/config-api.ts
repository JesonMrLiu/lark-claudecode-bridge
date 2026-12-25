// Web 配置页 API 纯函数层：secret 脱敏/回填、Host 校验、重启段落计算。
// 无 IO（读写盘在 server.ts），tests/web/config-api.test.ts 直接单测
import type { BridgeConfig, FeishuAppConfig } from '../types.js';
import { sameApps } from '../config.js';
import { DEFAULT_ALLOW_ALL_TOOLS, DEFAULT_ALLOW_TOOLS_LIST, DEFAULT_DANGEROUS_COMMAND_SOURCES } from '../executor/permission-gate.js';

/** secret 字段的脱敏回显形状（真实值永不离开本机进程） */
export interface SecretHint { secretSet: boolean; secretHint?: string }

export function maskSecret(value: string | undefined): SecretHint {
  if (!value) return { secretSet: false };
  return { secretSet: true, secretHint: `••••${value.slice(-4)}` };
}

/** 客户端提交的 secret 字段是否应视为「未修改」（空串/缺省/仍是脱敏对象都算） */
export function isUnchangedSecret(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === 'object') return true; // 仍是 GET 回显的 {secretSet...} 对象
  if (typeof v === 'string') return v.trim() === '';
  return true;
}

/**
 * secret 回填：客户端 doc 中的 secret 字段（apps[].app_secret、claude.auth_token/api_key）
 * 未修改时回填磁盘现值。非 secret 字段不动；其余 secret 位置（未来新增）按同模式扩展。
 */
export function applySecrets(newDoc: Record<string, unknown>, oldDoc: Record<string, unknown>): Record<string, unknown> {
  const doc: Record<string, unknown> = { ...newDoc };
  const newApps = Array.isArray(doc.apps) ? (doc.apps as Array<Record<string, unknown>>) : [];
  const oldApps = Array.isArray(oldDoc.apps) ? (oldDoc.apps as Array<Record<string, unknown>>) : [];
  // 按 app_id 对齐回填（而非索引）：页面可能增删/重排应用，索引对齐会把别的应用 secret 错配
  const oldSecretById = new Map(oldApps.map((a) => [String(a?.app_id ?? ''), a?.app_secret]));
  doc.apps = newApps.map((app) => (
    isUnchangedSecret(app?.app_secret)
      ? { ...app, app_secret: oldSecretById.get(String(app?.app_id ?? '')) } // 新应用查不到 → undefined，loadConfig 拦截
      : app
  ));
  if (doc.claude && typeof doc.claude === 'object' && !Array.isArray(doc.claude)) {
    const newClaude = { ...(doc.claude as Record<string, unknown>) };
    const oldClaude = oldDoc.claude && typeof oldDoc.claude === 'object' && !Array.isArray(oldDoc.claude)
      ? (oldDoc.claude as Record<string, unknown>)
      : {};
    for (const key of ['auth_token', 'api_key'] as const) {
      if (isUnchangedSecret(newClaude[key])) newClaude[key] = oldClaude[key];
    }
    // 多厂商档案（0.13）：按 name 对齐回填未修改的凭证（同 apps 按 app_id 对齐的考虑）
    if (Array.isArray(newClaude.profiles)) {
      const oldByName = new Map(
        (Array.isArray(oldClaude.profiles) ? oldClaude.profiles as Array<Record<string, unknown>> : [])
          .map((p) => [String(p?.name ?? ''), p]),
      );
      newClaude.profiles = (newClaude.profiles as Array<Record<string, unknown>>).map((p) => {
        const old = oldByName.get(String(p?.name ?? ''));
        if (!old) return p; // 新档案：提交值即最终值（无凭证无内容会被 normalizeClaude 剔除）
        const merged = { ...p };
        for (const key of ['auth_token', 'api_key'] as const) {
          if (isUnchangedSecret(merged[key])) merged[key] = old[key];
        }
        return merged;
      });
    }
    doc.claude = newClaude;
  }
  // memory 段（§6.8 记忆增强）：memory.api_key（root key）与 memory.model 的模型 Key
  // 未修改时回填磁盘现值——与 claude 段同款语义，页面「打开直接保存」不丢已配 Key。
  // P2 双端点拆分：主 Key（model.api_key / vlm 块）与向量 Key（model.embedding_api_key）
  // 按块独立回填——「只改主 Key、向量块留空保存」时向量 Key 保持原值，两块互不串扰
  if (doc.memory && typeof doc.memory === 'object' && !Array.isArray(doc.memory)) {
    const newMemory = { ...(doc.memory as Record<string, unknown>) };
    const oldMemory = oldDoc.memory && typeof oldDoc.memory === 'object' && !Array.isArray(oldDoc.memory)
      ? (oldDoc.memory as Record<string, unknown>)
      : {};
    if (isUnchangedSecret(newMemory.api_key)) newMemory.api_key = oldMemory.api_key;
    // 双侧段 Key 同款回填（v0.x 双侧并存）：remote.api_key（远程 key）与 embedded.api_key（本机
    // root key）按侧独立——「打开直接保存」不丢已配 Key，两侧凭证互不串扰
    if (newMemory.remote && typeof newMemory.remote === 'object' && !Array.isArray(newMemory.remote)) {
      const oldRemote = oldMemory.remote && typeof oldMemory.remote === 'object' && !Array.isArray(oldMemory.remote)
        ? (oldMemory.remote as Record<string, unknown>)
        : {};
      const newRemote = newMemory.remote as Record<string, unknown>;
      newMemory.remote = {
        ...newRemote,
        ...(isUnchangedSecret(newRemote.api_key) ? { api_key: oldRemote.api_key } : {}),
      };
    }
    if (newMemory.embedded && typeof newMemory.embedded === 'object' && !Array.isArray(newMemory.embedded)) {
      const oldEmbedded = oldMemory.embedded && typeof oldMemory.embedded === 'object' && !Array.isArray(oldMemory.embedded)
        ? (oldMemory.embedded as Record<string, unknown>)
        : {};
      const newEmbedded = newMemory.embedded as Record<string, unknown>;
      newMemory.embedded = {
        ...newEmbedded,
        ...(isUnchangedSecret(newEmbedded.api_key) ? { api_key: oldEmbedded.api_key } : {}),
      };
    }
    if (newMemory.model && typeof newMemory.model === 'object' && !Array.isArray(newMemory.model)) {
      const oldModel = oldMemory.model && typeof oldMemory.model === 'object' && !Array.isArray(oldMemory.model)
        ? (oldMemory.model as Record<string, unknown>)
        : {};
      const newModel = newMemory.model as Record<string, unknown>;
      newMemory.model = {
        ...newModel,
        ...(isUnchangedSecret(newModel.api_key) ? { api_key: oldModel.api_key } : {}),
        ...(isUnchangedSecret(newModel.embedding_api_key) ? { embedding_api_key: oldModel.embedding_api_key } : {}),
        // 意图/Rerank 块 Key 同款按块独立回填（页面「打开直接保存」不丢已配 Key；
        // rerank Key 不与主块互联回退，三块凭证互不串扰）
        ...(isUnchangedSecret(newModel.query_planner_api_key) ? { query_planner_api_key: oldModel.query_planner_api_key } : {}),
        ...(isUnchangedSecret(newModel.rerank_api_key) ? { rerank_api_key: oldModel.rerank_api_key } : {}),
      };
    }
    doc.memory = newMemory;
  }
  return doc;
}

/** GET /api/config 响应构建：深拷贝 doc 并把 secret 字段替换为脱敏提示 */
export function docForClient(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = JSON.parse(JSON.stringify(doc ?? {}));
  if (Array.isArray(out.apps)) {
    out.apps = (out.apps as Array<Record<string, unknown>>).map((app) => ({
      ...app,
      app_secret: maskSecret(typeof app?.app_secret === 'string' ? app.app_secret : undefined),
    }));
  }
  if (out.claude && typeof out.claude === 'object') {
    const c = { ...(out.claude as Record<string, unknown>) };
    for (const key of ['auth_token', 'api_key'] as const) {
      c[key] = maskSecret(typeof c[key] === 'string' ? c[key] as string : undefined);
    }
    if (Array.isArray(c.profiles)) {
      c.profiles = (c.profiles as Array<Record<string, unknown>>).map((p) => ({
        ...p,
        auth_token: maskSecret(typeof p?.auth_token === 'string' ? p.auth_token : undefined),
        api_key: maskSecret(typeof p?.api_key === 'string' ? p.api_key : undefined),
      }));
    }
    out.claude = c;
  }
  // memory 段脱敏（§6.8）：root key / 模型 key 只回显尾 4 位提示。P2 双端点拆分：主 Key 与
  // 向量 Key（embedding_api_key）按块独立脱敏
  if (out.memory && typeof out.memory === 'object' && !Array.isArray(out.memory)) {
    const m = { ...(out.memory as Record<string, unknown>) };
    m.api_key = maskSecret(typeof m.api_key === 'string' ? m.api_key : undefined);
    // 双侧段 Key 脱敏（v0.x 双侧并存）：remote.api_key / embedded.api_key 只回显尾 4 位提示
    if (m.remote && typeof m.remote === 'object' && !Array.isArray(m.remote)) {
      const r = m.remote as Record<string, unknown>;
      m.remote = { ...r, api_key: maskSecret(typeof r.api_key === 'string' ? r.api_key : undefined) };
    }
    if (m.embedded && typeof m.embedded === 'object' && !Array.isArray(m.embedded)) {
      const e = m.embedded as Record<string, unknown>;
      m.embedded = { ...e, api_key: maskSecret(typeof e.api_key === 'string' ? e.api_key : undefined) };
    }
    if (m.model && typeof m.model === 'object' && !Array.isArray(m.model)) {
      const mm = m.model as Record<string, unknown>;
      m.model = {
        ...mm,
        api_key: maskSecret(typeof mm.api_key === 'string' ? mm.api_key : undefined),
        embedding_api_key: maskSecret(typeof mm.embedding_api_key === 'string' ? mm.embedding_api_key : undefined),
        // 意图/Rerank 块 Key 按块独立脱敏（与主 Key / 向量 Key 同款：只回显尾 4 位提示）
        query_planner_api_key: maskSecret(typeof mm.query_planner_api_key === 'string' ? mm.query_planner_api_key : undefined),
        rerank_api_key: maskSecret(typeof mm.rerank_api_key === 'string' ? mm.rerank_api_key : undefined),
      };
    }
    out.memory = m;
  }
  return out;
}

/**
 * Host header 校验（防 DNS rebinding）：host 部分（去端口）必须是回环名或配置的 host。
 * 端口不校验（localhost:port 与 127.0.0.1:port 等价放行，用户从哪个名字进来无从假设）。
 */
export function isAllowedHost(hostHeader: string | undefined, cfgHost: string): boolean {
  if (!hostHeader) return false;
  let hostPart = hostHeader;
  const bracket = hostPart.match(/^\[([^\]]+)\]/); // 规范 IPv6 host：[::1]:8080
  if (bracket) {
    hostPart = bracket[1];
  } else {
    // 仅单一冒号视为 host:port（裸 IPv6 多冒号整体保留；多冒号场景只可能命中 '::1' 白名单）
    const last = hostPart.lastIndexOf(':');
    if (last !== -1 && hostPart.indexOf(':') === last) hostPart = hostPart.slice(0, last);
  }
  return hostPart === '127.0.0.1' || hostPart === 'localhost' || hostPart === '::1' || hostPart === cfgHost;
}

/** Origin header 校验（存在才查；同源 fetch 一定带且 host 合法，跨站请求携带外域 Origin） */
export function isAllowedOrigin(originHeader: string | undefined, cfgHost: string, cfgPort: number): boolean {
  if (!originHeader) return true; // 非 CORS 场景（curl / 同源部分实现）无 Origin，放行给 Host 校验兜底
  try {
    const u = new URL(originHeader);
    return u.origin === `http://${cfgHost}:${cfgPort}`
      || u.origin === `http://127.0.0.1:${cfgPort}`
      || u.origin === `http://localhost:${cfgPort}`;
  } catch {
    return false;
  }
}

/** PUT 前后比较，列出需重启的段落（其余段落经热重载器下一条消息生效） */
export function computeRestartRequired(before: BridgeConfig, after: BridgeConfig): string[] {
  const sections: string[] = [];
  if (!sameApps(before.apps, after.apps)) sections.push('apps');
  if (before.concurrency !== after.concurrency) sections.push('concurrency');
  // claude 段需重启形状：env 除外（env 每任务经 buildTaskEnv 现读热生效；managed 下热重载器即时重写托管盘）
  const claudeRestartShape = (c: BridgeConfig['claude']): string => JSON.stringify(c
    ? { mode: c.mode, authToken: c.authToken, apiKey: c.apiKey, baseUrl: c.baseUrl, model: c.model, profiles: c.profiles }
    : {});
  if (claudeRestartShape(before.claude) !== claudeRestartShape(after.claude)) sections.push('claude');
  if (JSON.stringify(before.server ?? {}) !== JSON.stringify(after.server ?? {})) sections.push('server');
  return sections;
}

/** apps 启动态摘要（GET /api/status 用；lcb ui 独立进程无法得知，标 unknown） */
export function appStatusSummary(apps: FeishuAppConfig[], started?: Array<{ name: string; started: boolean }>): Array<{ name: string; appId: string; started: boolean | 'unknown' }> {
  return apps.map((a) => ({
    name: a.name,
    appId: a.appId,
    started: started?.find((s) => s.name === a.name)?.started ?? 'unknown',
  }));
}

/**
 * GET /api/config 显示层权限默认回填：permissions 键缺失（undefined/null，多见于老版本升级配置）时
 * 回显运行时默认，让用户「打开页面就能看到/编辑默认值」；键存在但为空数组 = 用户有意清空，原样返回。
 * PUT 整段替换语义下「回显 → 保存 → 固化写盘」为预期行为（老配置保存会把该段固化为默认并重写，
 * 丢段内手写注释；bootstrap 出身的配置磁盘已有相同默认，走「值未变跳过重写」不受影响）。
 */
export function applyPermissionDisplayDefaults(doc: Record<string, unknown>): Record<string, unknown> {
  const p = doc.permissions;
  if (p === undefined || p === null) {
    return {
      ...doc,
      permissions: {
        allow_all_tools: DEFAULT_ALLOW_ALL_TOOLS,
        allow_tools: [...DEFAULT_ALLOW_TOOLS_LIST],
        dangerous_commands: [...DEFAULT_DANGEROUS_COMMAND_SOURCES],
      },
    };
  }
  if (typeof p !== 'object' || Array.isArray(p)) return doc; // 脏形状：loadConfig/parseConfigText 会拦，GET 原样透出
  const np = { ...(p as Record<string, unknown>) };
  let changed = false;
  // 判空用 undefined/null 而非真值：显式 false（用户主动关闭开关）必须原样回显，不能被缺省 true 覆盖
  if (np.allow_all_tools === undefined || np.allow_all_tools === null) { np.allow_all_tools = DEFAULT_ALLOW_ALL_TOOLS; changed = true; }
  if (np.allow_tools === undefined || np.allow_tools === null) { np.allow_tools = [...DEFAULT_ALLOW_TOOLS_LIST]; changed = true; }
  if (np.dangerous_commands === undefined || np.dangerous_commands === null) { np.dangerous_commands = [...DEFAULT_DANGEROUS_COMMAND_SOURCES]; changed = true; }
  return changed ? { ...doc, permissions: np } : doc;
}

/** 当前生效 Claude 配置摘要（GET /api/status 展示用）：settings.json 内容 → 凭证脱敏。inherit/managed 均适用 */
export interface ClaudeCurrentSummary {
  baseUrl?: string;
  model?: string;
  authToken: SecretHint;
  apiKey: SecretHint;
  /** env 块中非 ANTHROPIC_* 键数量（managed 模式自定义环境变量生效情况的可观测口径） */
  envCount?: number;
}

/** 纯函数：解析 settings.json（顶层 model + env 块 ANTHROPIC_*），凭证过 maskSecret，明文永不离开本机 */
export function claudeSettingsSummary(settings: unknown): ClaudeCurrentSummary {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return { authToken: maskSecret(undefined), apiKey: maskSecret(undefined) };
  }
  const doc = settings as Record<string, unknown>;
  const env = doc.env && typeof doc.env === 'object' && !Array.isArray(doc.env)
    ? doc.env as Record<string, unknown>
    : {};
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
  const baseUrl = str(env.ANTHROPIC_BASE_URL);
  const model = str(env.ANTHROPIC_MODEL) ?? str(doc.model);
  const envCount = Object.keys(env).filter((k) => !k.startsWith('ANTHROPIC_')).length;
  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    authToken: maskSecret(str(env.ANTHROPIC_AUTH_TOKEN)),
    apiKey: maskSecret(str(env.ANTHROPIC_API_KEY)),
    ...(envCount > 0 ? { envCount } : {}),
  };
}
