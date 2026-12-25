// ============ 记忆增强（OpenViking 长期记忆） ============
// 页内双 Tab：「服务与配置」|「用户与密钥」（形态同配置页分栏；侧边栏不加一级导航）。
// - Tab1 服务与配置：服务状态 Panel（总开关 + 状态指标 + 启停/检查修复/刷新 + 安装流水线 stepper）
//   + 本地OV模型配置 Panel（下划线式子 Tab：提炼 VLM | 向量 | 意图 | Rerank，各自独立配置；
//   P2 双端点，可选块 ✓ 角标；Rerank 支持「不启用」一键停用，二次确认后清空三件配置）。
//   P1 保存即生效：模型变更保存后弹「立即生效」确认 → /api/memory/apply 重渲染 ov.conf + 重启服务。
// - Tab2 用户与密钥：Studio 快捷栏（Root 密钥复制/打开） + 记忆用户列表（.urow：打开空间 /
//   复制 Key / 编辑显示名 / 重置 / 删除） + 机器人关联（identityMap，保存热重载自动重签）。
//   「记忆粒度」升级（bot×人）后端暂未开放，页面暂不展示该卡（恢复点见 git 历史）。
// 文案原则：字段靠「标题 + placeholder」自明，长解释收敛进 ⓘ 弹窗 / title 悬浮 / details 折叠。
// 配置读写走标准 doc 管道（saveDoc → PUT /api/config，secret 自动回填）；测试连接走
// /api/memory/test-connection（表单现值，不落盘）；安装/启停走 /api/memory/install|start|stop。
import { S, $, esc, api, toast, saveDoc, hooks, refresh } from '../core.js';
import { confirmDialog, openModal, closeModal } from '../ui.js';

/** 服务商预设（填表助手：只预填空字段，已填值不覆盖）。预设只填主块（vlm）；
 *  向量块留空沿用主块——跨厂商组合时单独填向量端点/Key */
const PRESETS = {
  glm: { label: '智谱 GLM', api_base: 'https://open.bigmodel.cn/api/paas/v4', vlm_model: 'glm-4.7', embedding_model: 'embedding-3', key_hint: 'open.bigmodel.cn 的 API Key' },
  volcengine: { label: '火山方舟', api_base: 'https://ark.cn-beijing.volces.com/api/v3', vlm_model: '', embedding_model: '', key_hint: '方舟 API Key；模型名填推理接入点 EP ID' },
  'openai-compatible': { label: 'OpenAI 兼容（中转 / 自建）', api_base: '', vlm_model: '', embedding_model: '', key_hint: '任意 OpenAI 协议端点的 Key（本地端点可留空）' },
  ollama: { label: 'Ollama 本地（零 Key）', api_base: 'http://127.0.0.1:11434/v1', vlm_model: 'qwen3:8b', embedding_model: 'nomic-embed-text', key_hint: '本地服务无需 Key' },
};
const DEFAULT_ENDPOINT = 'http://127.0.0.1:1933';
const DOC_URL = 'https://github.com/volcengine/OpenViking';

/** 探活失败分类 → 下一步行动建议（后端 reason 驱动；not-running 由状态机接管，不在此列） */
const REASON_HINT = {
  auth: '鉴权失败——api_key 模式下网页/机器人各需一把用户密钥：到「用户与密钥」一键初始化，或检查 Root Key 与本页保存的 API Key 是否一致',
  timeout: '服务无响应——进程可能卡死，可「检查修复」重拉',
  unreachable: '端点不可达——检查服务端点地址与网络（远程模式常见），或服务是否监听该地址',
  'http-error': '服务返回异常状态码——可「检查修复」重拉，或查看服务日志定位',
  unhealthy: '服务进程在但自报异常——可「检查修复」重拉，或查看服务日志定位',
};

/** 向导 idle 态的五步预览（真实进度以 /api/memory/install/status 为准） */
const IDLE_STEPS = [
  { id: 'runtime', title: '运行时（uv）', status: 'pending' },
  { id: 'service', title: '安装 OpenViking 服务', status: 'pending' },
  { id: 'config', title: '生成服务配置（ov.conf）', status: 'pending' },
  { id: 'start', title: '拉起受管服务', status: 'pending' },
  { id: 'plugin', title: '接入记忆插件', status: 'pending' },
];

/** 路径缩短（家目录前缀折叠为 ~） */
const shortPath = (p) => esc(String(p)
  .replace(/^C:\\Users\\[^\\]+/i, '~')
  .replace(/^\/(home|Users)\/[^/]+/, '~'));

/** 受管运行时间人性化（ISO → 「2天 3小时」/「4小时 12分钟」/「35分钟」） */
const fmtSince = (iso) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const min = Math.floor((Date.now() - t) / 60000);
  if (min < 1) return '刚刚';
  const h = Math.floor(min / 60), d = Math.floor(h / 24);
  return d > 0 ? `${d}天 ${h % 24}小时` : h > 0 ? `${h}小时 ${min % 60}分钟` : `${min}分钟`;
};

/** 端点是否指向本机（非本机 + mode=remote = 远程模式，不引导本地安装） */
const isLocalHost = (u) => {
  try {
    const h = new URL(u).hostname;
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || h === '0.0.0.0';
  } catch { return false; }
};

/** 信息网格字段图标（Lucide 风格线性 SVG，stroke:currentColor） */
const cellIcon = (inner) => `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const ICONS = {
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>',
  box: '<path d="M3 8l9-5 9 5v8l-9 5-9-5z"/><path d="M3 8l9 5 9-5"/><path d="M12 13v8"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7.5h.01M7 17h.01"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>',
  spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>',
};

/** 关键信息网格单元（图标+标签在上、值在下；值行 flex 防错位换行；span>1 时跨多列） */
const infoCell = (icon, label, valueHtml, span = 1) =>
  `<div style="min-width:0${span > 1 ? `;grid-column:span ${span}` : ''}">
    <div class="hint" style="display:flex;align-items:center;gap:5px;margin-bottom:4px">${cellIcon(ICONS[icon])}${label}</div>
    <div style="font-size:13px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;line-height:1.5">${valueHtml}</div>
  </div>`;

// ============ 页内双 Tab（「服务与配置」|「用户与密钥」） ============

/** 当前 Tab（模块级：rerender 保持）；用户快照（红点判定 + Tab2 渲染数据） */
let activeTab = 'service';
let usersSnapshot = null;
/** 总开关关闭时禁用服务操作按钮（rerender 重置；renderInstallState 与之求或） */
let svcOff = false;
/** 模型配置当前子 Tab（模块级：rerender 保持，不跳回第一个 Tab） */
let modelTab = 'vlm';

/** 切 Tab（重渲染整个记忆页——S.doc/状态已在内存，切换零请求） */
function switchTab(tab) {
  activeTab = tab;
  hooks.rerender();
}

/** Tab 条：与「权限」页同款标准 .tabs 组件；待初始化时 Tab2 亮红点 */
function tabBarHtml(authInitNeeded) {
  const dot = authInitNeeded ? '<span class="dot err" style="margin-left:6px" title="待初始化鉴权：服务为 api_key 模式但网页端用户未创建"></span>' : '';
  return `<div class="tabs">
    <button data-memtab="service" class="${activeTab === 'service' ? 'active' : ''}">服务与配置</button>
    <button data-memtab="users" class="${activeTab === 'users' ? 'active' : ''}">用户与密钥${dot}</button>
  </div>`;
}

function bindTabBar() {
  document.querySelectorAll('[data-memtab]').forEach((b) => {
    b.onclick = () => switchTab(b.dataset.memtab);
  });
}

// ============ 服务状态八态（「一概而论异常」→ 精确状态；探活 reason 全量映射） ============

function deriveState(st, svcInstalled) {
  const h = st.health ?? {};
  if (h.healthy) return 'running';
  switch (h.reason) {
    case 'not-running': return svcInstalled ? 'stopped' : 'not-installed';
    case 'auth': return 'auth';
    case 'timeout': return 'timeout';
    case 'unreachable': return 'unreachable';
    case 'http-error': case 'unhealthy': return 'unhealthy';
    default: return 'error';
  }
}

/** 状态元数据：标签 + tag 色（css 定义 ok/off/err） */
const STATE_META = {
  running: { label: '运行中', cls: 'ok' },
  stopped: { label: '已停止', cls: 'off' },
  auth: { label: '鉴权失败', cls: 'err' },
  timeout: { label: '无响应', cls: 'err' },
  unreachable: { label: '端点不可达', cls: 'err' },
  unhealthy: { label: '服务异常', cls: 'err' },
  error: { label: '未知错误', cls: 'err' },
  'not-installed': { label: '未安装', cls: 'off' },
};

/** 记忆插件加载渠道标注（status.plugin.source）：与任务装配实际加载源一一对应 */
const PLUGIN_SOURCE_LABEL = {
  marketplace: 'CLI 安装',
  explicit: '显式引用',
  managed: 'LCB 自管副本',
};

/** 客户端接入状态标注（status.plugin.clientConfState）：插件侧启用判定 env 优先、文件兜底——
 *  与 LCB 侧「加载渠道」是两回事（加载渠道 ✓ 不代表启用 ✓）。missing 且记忆开启 = env 通道
 *  启用（LCB 每任务下发 OPENVIKING_MEMORY_ENABLED，无须任何文件） */
const CLIENT_CONF_LABEL = {
  'lcb-managed': 'LCB 托管',
  'user-managed': '本机自管',
  external: '外部 ov.conf',
  missing: 'env 通道',
};

/** 记忆插件 cell 尾部的启用徽标：未启用红字提醒（全绿但 hooks 空转的历史盲区在此现形） */
function clientConfBadge(p) {
  if (!p) return '';
  if (p.clientEnabled === false) return ' <span class="hint" style="color:var(--warn-tx)" title="无 env、无客户端配置文件——插件不会被启用">未启用</span>';
  const label = p.clientConfState && CLIENT_CONF_LABEL[p.clientConfState];
  return label ? ` <span class="hint" title="插件侧启用判定：env 优先，客户端配置兜底（${esc(p.clientConfPath || '')}）">${esc(label)}</span>` : '';
}

// ============ 模型表单（双视图共用：渲染 + 绑定；P2 双端点拆分） ============

function modelFormHtml(model, endpoint) {
  const secretVal = (v) => (v && typeof v === 'object' && v.secretSet) ? v.secretHint : '';
  // 向量块独立凭证展示：own=显式配置；未配置=沿用主块（placeholder 提示现沿用语义）
  const embOwn = !!model.embeddingKeyOwn;
  const embKeyHint = secretVal(model.embeddingApiKey);
  // 意图模型块（可选）：端点/Key 的「已生效沿用值」由后端按渲染 ov.conf 同口径给出
  const qpOwn = !!model.queryPlannerKeyOwn;
  const qpKeyHint = secretVal(model.queryPlannerApiKeyResolved);
  const qpSet = !!model.queryPlannerModel;
  // Rerank 块（可选）：Key/端点均不沿用主块，三件齐全才启用
  const rrOwn = !!model.rerankKeyOwn;
  const rrKeyHint = secretVal(model.rerankApiKey);
  const rrSet = !!(model.rerankModel && model.rerankApiBase && model.rerankApiKey);
  // 无 hint 字段行：语义全靠 label + placeholder 自明
  const fld = (label, inner) => `
    <div style="margin-bottom:12px"><label class="fld" style="margin:0 0 5px">${label}</label>${inner}</div>`;
  // 已保存的 Key 以紧凑 tag 展示在 label 旁（输入框一律留空 = 不修改）
  const keyTag = (set, hint) => set ? ` <span class="tag off">已保存 ${esc(hint || '••••')}</span>` : '';
  // 已配置的可选模型加 ✓ 角标（一眼看出哪些增强块在生效）
  const optBadge = (set) => set ? ' <span style="color:var(--ok-tx)">✓</span>' : '';
  // Tab 面板容器（modelTab 模块级保持，rerender 不跳回第一个 Tab）
  const pane = (key, body) => `<div data-mmpanel="${key}"${modelTab === key ? '' : ' style="display:none"'}>${body}</div>`;
  return `
  <div class="tabs" id="memModelTabs">
    <button class="${modelTab === 'vlm' ? 'active' : ''}" data-mmtab="vlm">提炼模型（VLM）</button>
    <button class="${modelTab === 'emb' ? 'active' : ''}" data-mmtab="emb">向量模型（Embedding）</button>
    <button class="${modelTab === 'qp' ? 'active' : ''}" data-mmtab="qp">意图模型${optBadge(qpSet)}</button>
    <button class="${modelTab === 'rr' ? 'active' : ''}" data-mmtab="rr">Rerank${optBadge(rrSet)}</button>
  </div>
  ${pane('vlm', `
    <div class="grid2" style="gap:12px 18px">
      ${fld('服务商预设', `<select id="memProvider">
        <option value="">— 选择预设 —</option>
        ${Object.entries(PRESETS).map(([k, p]) => `<option value="${k}" ${model.provider === k ? 'selected' : ''}>${p.label}</option>`).join('')}
      </select>`)}
      ${fld('API 端点', `<input type="text" id="memApiBase" value="${esc(model.apiBase || '')}" placeholder="https://…/v1">`)}
      ${fld(`API Key${keyTag(!!model.apiKey?.secretSet, secretVal(model.apiKey))}`, `<input type="password" id="memApiKey" value="" placeholder="${esc(model.apiKey?.secretSet ? '留空保持不变' : (PRESETS[model.provider]?.key_hint || 'sk-…（本地端点可留空）'))}">`)}
      ${fld('模型名称', `<input type="text" id="memVlm" value="${esc(model.vlmModel || '')}" placeholder="glm-4.7">`)}
    </div>
  `)}
  ${pane('emb', `
    <div class="grid3" style="gap:12px">
      ${fld('模型名称', `<input type="text" id="memEmb" value="${esc(model.embeddingModel || '')}" placeholder="embedding-3">`)}
      ${fld('独立端点', `<input type="text" id="memEmbBase" value="${esc(model.embeddingApiBase || '')}" placeholder="留空沿用主端点">`)}
      ${fld(`独立 Key${keyTag(embOwn, embKeyHint)}`, `<input type="password" id="memEmbKey" value="" placeholder="${embOwn ? '留空保持不变' : '留空沿用主 Key'}">`)}
    </div>
  `)}
  ${pane('qp', `
    <div class="grid3" style="gap:12px">
      ${fld('模型名称', `<input type="text" id="memQpModel" value="${esc(model.queryPlannerModel || '')}" placeholder="留空不启用">`)}
      ${fld('独立端点', `<input type="text" id="memQpBase" value="${esc(model.queryPlannerApiBase || '')}" placeholder="留空沿用主端点">`)}
      ${fld(`独立 Key${keyTag(qpOwn, qpKeyHint)}`, `<input type="password" id="memQpKey" value="" placeholder="${qpOwn ? '留空保持不变' : '留空沿用主 Key'}">`)}
    </div>
  `)}
  ${pane('rr', `
    <div class="grid3" style="gap:12px">
      ${fld('模型名称', `<input type="text" id="memRrModel" value="${esc(model.rerankModel || '')}" placeholder="留空不启用">`)}
      ${fld('完整接口 URL', `<input type="text" id="memRrBase" value="${esc(model.rerankApiBase || '')}" placeholder="https://api.siliconflow.cn/v1/rerank">`)}
      ${fld(`独立 Key${keyTag(rrOwn, rrKeyHint)}`, `<input type="password" id="memRrKey" value="" placeholder="${rrOwn ? '留空保持不变' : '独立 Key（不沿用主 Key）'}">`)}
    </div>
    <div class="mini-note" style="margin-top:2px">三项齐全才生效（缺任一保持纯向量召回，零风险）；端点为完整请求地址（含 /rerank 路径），不拼接主端点。调用失败自动回落向量检索。</div>
    ${rrSet ? `<div style="margin-top:12px"><button class="btn sm" id="memRrDisable" title="清空三件 Rerank 配置并停用：检索回落为纯向量召回">⛔ 不启用 Rerank</button></div>` : ''}
  `)}
  <details class="adv" style="margin-top:12px"><summary>高级：服务端点（OpenViking server，一般无须修改）</summary>
    <div class="adv-body" style="padding-top:8px">
      <input type="text" id="memEndpoint" value="${esc(endpoint || DEFAULT_ENDPOINT)}" placeholder="${DEFAULT_ENDPOINT}">
      <div class="mini-note" style="margin-top:6px">一键安装自动回写；远程模式填外部服务地址。</div>
    </div>
  </details>`;
}

/** 绑定模型表单交互（预设联动 / 测试连接 / 保存 + P1 立即生效）。isWizard 只影响保存后的
 *  提示文案；canApply（已安装视图）= 保存后检测到模型变更时提供「立即生效」 */
function bindModelForm(isWizard, canApply) {
  // 模型配置四 Tab 切换（VLM | 向量 | 意图 | Rerank）：纯前端显隐，跨 Tab 字段保存时统一读取
  document.querySelectorAll('#memModelTabs [data-mmtab]').forEach((b) => {
    b.onclick = () => {
      modelTab = b.dataset.mmtab;
      document.querySelectorAll('#memModelTabs [data-mmtab]').forEach((x) => x.classList.toggle('active', x === b));
      document.querySelectorAll('[data-mmpanel]').forEach((p) => { p.style.display = p.dataset.mmpanel === modelTab ? '' : 'none'; });
    };
  });
  // 预设联动：只预填主块空字段（已手填的值不覆盖；向量块留空沿用——跨厂商组合才手填）
  $('#memProvider').onchange = (e) => {
    const p = PRESETS[e.target.value];
    if (!p) return;
    if (!$('#memApiBase').value.trim()) $('#memApiBase').value = p.api_base;
    if (!$('#memVlm').value.trim()) $('#memVlm').value = p.vlm_model;
    if (!$('#memEmb').value.trim()) $('#memEmb').value = p.embedding_model;
    $('#memApiKey').placeholder = p.key_hint || 'sk-…';
  };
  // 不启用 Rerank（显式停用入口）：确认后清空三件配置 → saveDoc；已安装视图续问「立即生效」
  const rrDisableBtn = $('#memRrDisable');
  if (rrDisableBtn) rrDisableBtn.onclick = async () => {
    if (!(await confirmDialog({
      title: '不启用 Rerank',
      message: `停用后检索回落为<b>纯向量召回</b>，不影响提炼 / 向量 / 意图模型；三件 Rerank 配置将被清空（随时可重新填写启用）。${canApply ? '<br><br>需<b>重渲染配置并重启</b>记忆服务才会实际生效，停用后可再选「立即生效」。' : ''}`,
      confirmText: '不启用',
      danger: true,
    }))) return;
    if (!S.doc.memory || typeof S.doc.memory !== 'object') return;
    const memModel = S.doc.memory.model;
    if (memModel && typeof memModel === 'object') {
      delete memModel.rerank_model;
      delete memModel.rerank_api_base;
      delete memModel.rerank_api_key;
    }
    if (!await saveDoc()) return;
    hooks.rerender(); // 字段与 ✓ 角标即时刷新（确认弹窗挂在 body，不受页面重渲染影响）
    if (canApply) {
      const ok = await confirmDialog({
        title: '使配置立即生效',
        message: 'Rerank 已停用（配置已保存）。<br><br>记忆服务需<b>重新渲染配置并重启</b>才能应用。立即生效？',
        confirmText: '立即生效',
      });
      if (ok) { await startPipeline('/api/memory/apply', '正在应用新配置（重渲染 → 重启服务 → 校验插件），本页实时显示进度')(); return; }
      toast('已停用 Rerank。稍后点「检查修复」即可应用');
    } else {
      toast('已停用 Rerank');
    }
  };
  // 测试连接：表单现值直测（不落盘）——向量块留空回退主块现值，与渲染 ov.conf 同口径；
  // 意图/Rerank 为可选报告项（真调一次但不计入门禁：主配置可用性不因可选块失败而受阻）
  $('#memTest').onclick = async () => {
    const btn = $('#memTest');
    btn.disabled = true;
    $('#memTestResult').textContent = '测试中…（真实调用各模型一次）';
    $('#memTestReport').style.display = 'none';
    try {
      const r = await api('POST', '/api/memory/test-connection', {
        api_base: $('#memApiBase').value.trim(),
        api_key: $('#memApiKey').value.trim(),
        vlm_model: $('#memVlm').value.trim(),
        embedding_model: $('#memEmb').value.trim(),
        embedding_api_base: $('#memEmbBase').value.trim(),
        embedding_api_key: $('#memEmbKey').value.trim(),
        query_planner_model: $('#memQpModel').value.trim(),
        query_planner_api_base: $('#memQpBase').value.trim(),
        query_planner_api_key: $('#memQpKey').value.trim(),
        rerank_model: $('#memRrModel').value.trim(),
        rerank_api_base: $('#memRrBase').value.trim(),
        rerank_api_key: $('#memRrKey').value.trim(),
      });
      const line = (name, c) => `${c.ok ? '✅' : '❌'} ${name}：${c.detail}`;
      $('#memTestResult').innerHTML = r.ok
        ? '<span class="tag ok">通过</span> 可以保存' + (isWizard ? '并一键安装' : '') + '（可选块结果见下）'
        : '<span class="tag err">未通过</span> 请按下方报告修正';
      $('#memTestReport').style.display = '';
      $('#memTestReport').textContent = [
        line('向量模型', r.embedding),
        line('提炼模型', r.vlm),
        ...(r.queryPlanner ? [line('意图模型（可选）', r.queryPlanner)] : []),
        ...(r.rerank ? [line('Rerank（可选）', r.rerank)] : []),
      ].join('\n');
    } catch (e) {
      $('#memTestResult').innerHTML = `<span class="tag err">请求失败</span> ${esc(e.message)}`;
    }
    btn.disabled = false;
  };
  // 保存模型配置：写入 S.doc.memory（secret 空值保持脱敏对象 → 后端 applySecrets 按块独立回填）。
  // P1 保存即生效：已安装视图检测到模型实际变更 → 弹「立即生效」确认 → apply 流水线
  //（重渲染 ov.conf + 强制重启受管服务）——消灭「保存后还需手动检查修复」两步坑
  $('#memSaveModel').onclick = async () => {
    if (!S.doc.memory || typeof S.doc.memory !== 'object') S.doc.memory = {};
    const mem = S.doc.memory;
    const prev = (mem.model && typeof mem.model === 'object') ? mem.model : {};
    // 变更检测须在改 S.doc 前取原值（api_key 输入非空视为换 Key）
    const newApiBase = $('#memApiBase').value.trim();
    const newVlm = $('#memVlm').value.trim();
    const newEmb = $('#memEmb').value.trim();
    const newEmbBase = $('#memEmbBase').value.trim();
    const rawKey = $('#memApiKey').value.trim();
    const rawEmbKey = $('#memEmbKey').value.trim();
    // 意图/Rerank 可选块（模型名留空 = 关闭该增强；端点/Key 留空 = 沿用/保持）
    const newQpModel = $('#memQpModel').value.trim();
    const newQpBase = $('#memQpBase').value.trim();
    const rawQpKey = $('#memQpKey').value.trim();
    const newRrModel = $('#memRrModel').value.trim();
    const newRrBase = $('#memRrBase').value.trim();
    const rawRrKey = $('#memRrKey').value.trim();
    const pv = $('#memProvider').value;
    const modelChanged = newApiBase !== (prev.api_base || '')
      || newVlm !== (prev.vlm_model || '')
      || newEmb !== (prev.embedding_model || '')
      || newEmbBase !== (prev.embedding_api_base || '')
      || (pv || '') !== (prev.provider || '')
      || !!rawKey || !!rawEmbKey
      // 可选块变更同样触发「立即生效」检测（否则保存了意图/Rerank 却不会重渲染 ov.conf）
      || newQpModel !== (prev.query_planner_model || '')
      || newQpBase !== (prev.query_planner_api_base || '')
      || newRrModel !== (prev.rerank_model || '')
      || newRrBase !== (prev.rerank_api_base || '')
      || !!rawQpKey || !!rawRrKey;
    mem.endpoint = $('#memEndpoint').value.trim() || DEFAULT_ENDPOINT;
    const next = {
      ...prev,
      ...(pv ? { provider: pv } : {}),
      api_base: newApiBase,
      vlm_model: newVlm,
      embedding_model: newEmb,
    };
    if (!pv) delete next.provider;
    // 向量端点（非凭证）：留空 = 清除 → 沿用主端点（与输入框提示一致）
    if (!newEmbBase) delete next.embedding_api_base;
    else next.embedding_api_base = newEmbBase;
    // 意图块：模型名留空 = 整块清除（未启用）；端点留空沿用主端点。Key 空值保留脱敏对象回填
    if (!newQpModel) delete next.query_planner_model;
    else next.query_planner_model = newQpModel;
    if (!newQpBase) delete next.query_planner_api_base;
    else next.query_planner_api_base = newQpBase;
    // Rerank 块：模型名留空 = 整块清除；端点/Key 渲染层要求三件齐全才渲染
    if (!newRrModel) delete next.rerank_model;
    else next.rerank_model = newRrModel;
    if (!newRrBase) delete next.rerank_api_base;
    else next.rerank_api_base = newRrBase;
    mem.model = next;
    if (rawKey) mem.model.api_key = rawKey; // Key 空值保留脱敏对象 → applySecrets 回填主 Key（留空=不修改）
    if (rawEmbKey) mem.model.embedding_api_key = rawEmbKey; // 向量 Key 按块独立，同款回填
    if (rawQpKey) mem.model.query_planner_api_key = rawQpKey; // 意图 Key 按块独立（留空沿用主 Key）
    if (rawRrKey) mem.model.rerank_api_key = rawRrKey; // Rerank Key 独立（不沿用主块）
    // Rerank 完整性预检（三件齐全才被 renderOvConf 渲染；Key 视「已保存值」为齐）——
    // 半填给出提示但不阻塞保存（主配置照常生效，Rerank 段不渲染 = 纯向量召回零风险）
    const rrComplete = !!(newRrModel && newRrBase && (rawRrKey || (typeof prev.rerank_api_key === 'string' && prev.rerank_api_key)));
    const rrPartial = !!((newRrModel || newRrBase || rawRrKey) && !rrComplete);
    if (!await saveDoc()) return;
    // Rerank 半填提示（并入各分支文案——toast 单元素覆盖，分开弹会互吃）
    const rrWarn = rrPartial ? '⚠ Rerank 三项（模型/完整URL/Key）需齐全才启用，当前将不生效。' : '';
    if (isWizard) {
      // 保存即解锁「⚡ 一键安装」：重渲染让 modelSaved 重新计算（不让用户对着灰按钮困惑到刷新）
      toast(rrWarn + '模型配置已保存——「⚡ 一键安装」已解锁', rrPartial);
      hooks.rerender();
      return;
    }
    if (modelChanged && canApply) {
      const ok = await confirmDialog({
        title: '使新配置立即生效',
        message: '模型配置已保存。<br><br>记忆服务需<b>重新渲染配置并重启</b>才能应用新模型（运行中的进程不会热加载）。'
          + (rrPartial ? '<br><br>⚠ Rerank 三项（模型/完整URL/Key）需齐全才启用，当前将不生效。' : '')
          + '<br><br>立即生效？',
        confirmText: '立即生效',
      });
      if (ok) {
        await startPipeline('/api/memory/apply', '正在应用新模型配置（重渲染 → 重启服务 → 校验插件），本页实时显示进度')();
        return;
      }
      toast(rrWarn + '已保存。稍后点「检查修复」或再次保存时选择「立即生效」即可应用', rrPartial);
      return;
    }
    toast(rrWarn + '记忆模型配置已保存（未开启记忆时仅保存，打开开关后生效）', rrPartial);
  };
}

// ============ 安装流水线（Tab1 共用：水平 stepper + 轮询 + 进页恢复） ============

/** 模块级轮询句柄：rerender 不产生重复 interval（旧闭包继续刷新 DOM，gate 以最新渲染为准） */
let installTimer = null;
/** 已安装视图的门禁（受管 conf 缺失且模型未保存时禁「检查修复」）；向导视图 = 模型未保存禁安装 */
let installGateFn = () => false;

function installStepsHtml(steps) {
  const chip = (s, i) => {
    const done = s.status === 'done' || s.status === 'skipped';
    const badge = done
      ? '<span style="width:20px;height:20px;border-radius:50%;background:var(--ok-tx);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:11px;flex:0 0 auto">✓</span>'
      : s.status === 'failed'
        ? '<span style="width:20px;height:20px;border-radius:50%;background:var(--err-tx);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:11px;flex:0 0 auto">✗</span>'
        : s.status === 'running'
          ? '<span class="br-spin-sm" style="margin:0;flex:0 0 auto"></span>'
          : `<span style="width:20px;height:20px;border-radius:50%;border:1.5px solid var(--muted);color:var(--muted);display:inline-flex;align-items:center;justify-content:center;font-size:11px;flex:0 0 auto">${i + 1}</span>`;
    const fallback = ({ pending: '等待中', running: '执行中…', done: '完成', skipped: '已就绪（跳过）' })[s.status] || '';
    const sub = esc(s.detail || fallback);
    return `<div style="flex:1;min-width:0;background:var(--sunk);border-radius:10px;padding:9px 11px">
      <div style="display:flex;align-items:center;gap:7px">${badge}<b style="font-size:12px;line-height:1.35">${esc(s.title)}</b></div>
      <div class="hint" style="margin-top:5px;font-size:11px;line-height:1.5;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical" title="${esc(s.detail || '')}">${sub || '&nbsp;'}</div>
    </div>`;
  };
  return `<div style="display:flex;gap:6px;align-items:stretch;margin-top:12px">${steps.map(chip).join('<span class="hint" style="align-self:center;flex:0 0 auto">→</span>')}</div>`;
}

/** 安装状态渲染（慢启动时「拉起受管服务」步骤保持 running 并实时显示「已等 N 秒」，
 *  不出现红叉——后端转后台续等，就绪自动续跑后续步骤）。svcOff 时按钮保持禁用 */
function renderInstallState(ist) {
  const box = $('#memInstallSteps');
  if (box) box.innerHTML = installStepsHtml(ist.steps);
  const failed = ist.steps.find((s) => s.status === 'failed');
  const hintEl = $('#memInstallHint');
  const kindTxt = ist.kind === 'start' ? '启动流水线' : ist.steps.some((s) => s.detail && s.detail.includes('重渲染')) ? '应用流水线' : '安装流水线';
  if (hintEl) hintEl.innerHTML = ist.running ? `${kindTxt}执行中…`
    : failed ? `<span style="color:var(--warn-tx)">「${esc(failed.title)}」失败：${esc(failed.detail || '')}——修正后可重跑（已就绪步骤自动跳过）</span>`
    : ist.finishedAt ? (ist.kind === 'start'
      ? '<span class="tag ok">启动完成</span> 服务已就绪、记忆插件已接入'
      : '<span class="tag ok">全部就绪</span> 配置已回写（endpoint / mode=embedded），机器人记忆即刻生效')
    : '';
  const btn = $('#memInstall');
  if (btn) btn.disabled = !!ist.running || svcOff || installGateFn();
  ['memStart', 'memStop', 'memRefresh'].forEach((id) => { const b = $('#' + id); if (b) b.disabled = !!ist.running || svcOff; });
}

const pollInstall = async () => {
  try {
    const ist = await api('GET', '/api/memory/install/status');
    renderInstallState(ist);
    if (!ist.running) {
      if (installTimer) { clearInterval(installTimer); installTimer = null; }
      // 回写改了 config.yaml：refresh 重拉 S.doc 再整页渲染（防止陈旧 doc 在下次保存时覆盖回写）
      refresh().catch(() => hooks.rerender());
      return;
    }
  } catch { /* 轮询失败静默重试 */ }
};

/** 发起流水线（安装 / 启动 / P1 立即生效共用）：POST + toast + 轮询 */
function startPipeline(path, runningMsg) {
  return async () => {
    try {
      await api('POST', path, {});
      toast(runningMsg);
      if (!installTimer) installTimer = setInterval(pollInstall, 2000);
      pollInstall();
    } catch (e) { toast(e.message, true); }
  };
}

/**
 * 绑定安装按钮 + 轮询 + 进页恢复。gate() = 额外禁用条件（向导：模型未保存时禁装——
 * 首装生成 ov.conf 需要模型三件套；已安装视图的「检查/修复」不受此限）。
 */
function bindInstallActions(gate) {
  installGateFn = gate;
  const installBtn = $('#memInstall');
  if (installBtn) installBtn.onclick = startPipeline('/api/memory/install', '安装流水线已启动（后台执行，本页实时显示进度）');
  // 启动服务：LCB 接管式启动流水线（检查 → 拉起探活 → 接入插件），同款 stepper 实时进度
  const startBtn = $('#memStart');
  if (startBtn) startBtn.onclick = startPipeline('/api/memory/start', '启动流水线已开始（检查 → 拉起 → 接入插件，本页实时显示进度）');
  // 进页恢复（切页回来 / 安装刚结束）：在跑则继续轮询，刚结束则展示结果
  api('GET', '/api/memory/install/status').then((ist) => {
    if (ist.running || ist.finishedAt) {
      renderInstallState(ist);
      if (ist.running && !installTimer) installTimer = setInterval(pollInstall, 2000);
    }
  }).catch(() => {});
}

// ============ 主渲染 ============

export async function renderMemory(el) {
  el.innerHTML = '<div class="panel"><div class="panel-body"><div class="br-spin-sm"></div><div class="hint">正在读取记忆服务状态…</div></div></div>';
  let st;
  try {
    st = await api('GET', '/api/memory/status');
  } catch (e) {
    el.innerHTML = `<div class="panel"><div class="panel-body"><div class="banner err"><span>状态读取失败：${esc(e.message)}</span></div></div></div>`;
    return;
  }
  // 用户快照（Tab2 数据 + 红点判定）；失败按 null（Tab2 内可重试），不阻塞 Tab1
  try { usersSnapshot = await api('GET', '/api/memory/users'); } catch { usersSnapshot = null; }

  const m = st.memory ?? { enabled: false, mode: 'remote', endpoint: DEFAULT_ENDPOINT };
  const model = m.model ?? {};
  const inst = st.install ?? {};
  const svcInstalled = !!inst.serverFound;
  const svcOk = !!st.health?.healthy;
  // 远程接入（激活侧感知）：remote 段端点优先，平铺端点兜底——非本机 + remote 激活 = 外部服务管理模式
  const effectiveEp = m.effectiveEndpoint || m.endpoint || DEFAULT_ENDPOINT;
  const remoteConfigured = m.mode === 'remote' && !!effectiveEp && !isLocalHost(effectiveEp);
  const showWizard = !svcInstalled && !svcOk && !remoteConfigured;
  const authInitNeeded = !!usersSnapshot?.authInitNeeded;

  el.innerHTML = `${tabBarHtml(authInitNeeded)}<div id="memTabBody"></div>`;
  bindTabBar();
  const body = $('#memTabBody');
  if (activeTab === 'users') return renderUsersTab(body, { st, m });
  if (showWizard) return renderWizard(body, { m, model, modelSaved: !!(model.apiBase && model.vlmModel && model.embeddingModel) });
  return renderInstalled(body, { st, m, model, inst, state: deriveState(st, svcInstalled), meta: STATE_META[deriveState(st, svcInstalled)] ?? STATE_META.error, remoteConfigured, authInitNeeded });
}

// ============ Tab1 · 未安装向导 ============

function renderWizard(el, { m, model, modelSaved }) {
  svcOff = false;
  const epVal = (m.endpoint && m.endpoint !== DEFAULT_ENDPOINT) ? m.endpoint : '';
  el.innerHTML = `
  <div class="panel">
    <header class="panel-head">
      <h3>开始使用</h3>
      <span class="panel-sub">${modelSaved ? '模型配置已就绪——点右上「⚡ 一键安装」自动完成安装与接入' : '先在下方填写并保存模型配置，再一键安装'}</span>
      <div class="panel-actions">
        <button class="btn sm primary" id="memInstall" ${modelSaved ? '' : 'disabled'} title="${modelSaved ? '自动完成安装与配置（检测/安装 uv → 服务 → 配置 → 拉起 → 插件）' : '请先在下方「本地OV模型配置」填写并保存（安装需要模型三件套）'}">⚡ 一键安装</button>
      </div>
    </header>
    <div class="panel-body">
      <div id="memInstallSteps">${installStepsHtml(IDLE_STEPS)}</div>
      <div id="memInstallHint" class="hint" style="margin-top:8px"></div>
    </div>
  </div>

  <div class="panel">
    <header class="panel-head"><h3>本地OV模型配置</h3>
      <span class="panel-sub">提炼与向量走 OpenAI 协议端点；意图 / Rerank 为可选增强</span>
      <div class="panel-actions">
        <button class="btn sm" id="memTest">测试连接</button>
        <button class="btn sm primary" id="memSaveModel">保存配置</button>
      </div></header>
    <div class="panel-body">
      ${modelFormHtml(model, m.endpoint)}
      <div id="memTestResult" class="hint" style="margin-top:8px"></div>
      <pre class="report" id="memTestReport" style="display:none;margin-top:6px"></pre>
    </div>
  </div>

  <details class="adv" style="margin-bottom:10px"><summary>已有外部 OpenViking 服务？接入远程端点</summary>
    <div class="adv-body">
      <div class="row" style="align-items:end">
        <div><label class="fld">服务端点</label><input type="text" id="memRemoteEp" value="${esc(epVal)}" placeholder="http://192.168.x.x:1933"></div>
        <div class="btn-wrap"><button class="btn" id="memRemoteSave">保存并切换</button></div>
      </div>
      <div class="mini-note" style="margin-top:6px">保存后本页改为管理该外部服务（探活 + 模型配置，不接管其进程）。</div>
    </div>
  </details>
  <details class="adv" style="margin-bottom:16px"><summary>高级：手动安装指引与常见问题（一键安装失败时的兜底路径）</summary>
    <div class="adv-body">
      <pre class="report" style="margin-top:8px">① 安装并启动 OpenViking 服务（本机）：
    uv tool install openviking
    openviking-server init        # 初始化配置（含模型）
    openviking-server start

② 安装 Claude Code 记忆插件（一次性）：
    claude marketplace add openviking
    claude plugin install openviking-memory@openviking

③ 回到本页：保存模型配置 → 一键安装 → 「用户与密钥」一键初始化</pre>
      <div class="mini-note" style="margin-top:8px;line-height:1.9">常见问题：
· 启动失败 / 服务异常 → 「检查修复」重跑流水线（已就绪步骤自动跳过）；首装冷启动可能超 1 分钟，流水线会转后台等待并实时显示秒数
· 鉴权失败 → 「用户与密钥」一键初始化
· 模型支持任意 OpenAI 协议端点（智谱 / 方舟 / 中转 / Ollama 本地），提炼与向量可分别指定 · <a href="${DOC_URL}" target="_blank" rel="noreferrer">查看文档 ↗</a>
· 端口修改 → 「高级：服务端点」；一键安装会自动避开占用端口</div>
    </div>
  </details>`;

  bindModelForm(true, false);
  bindInstallActions(() => !modelSaved);

  // 外部服务入口：保存远程 endpoint → remoteConfigured → 切到已安装（外部）视图。
  // 双侧并存（v0.x）：端点同时写入平铺承载与 remote 段（memoryEndpoint 激活侧感知优先读 remote 段），
  // active/mode 同步钉到 remote——保存即激活远程接入
  $('#memRemoteSave').onclick = async () => {
    const val = $('#memRemoteEp').value.trim();
    if (!/^https?:\/\//.test(val)) return toast('服务端点必须以 http(s):// 开头', true);
    if (!S.doc.memory || typeof S.doc.memory !== 'object') S.doc.memory = {};
    const seg = S.doc.memory;
    seg.endpoint = val;
    seg.mode = 'remote';
    seg.active = 'remote';
    if (!(seg.remote && typeof seg.remote === 'object')) seg.remote = {};
    seg.remote.endpoint = val;
    if (await saveDoc()) toast('已保存远程端点并激活远程接入（外部服务管理模式）');
  };
}

// ============ Tab1 · 已安装视图 ============

function renderInstalled(el, { st, m, model, inst, state, meta, remoteConfigured, authInitNeeded }) {
  const ver = st.health?.version;
  // 生效端点（激活侧感知）：remote 激活显示 remote 端点，embedded 激活显示平铺承载端点
  const endpoint = m.effectiveEndpoint || m.endpoint || DEFAULT_ENDPOINT;
  const authNote = st.authNote;
  const off = !m.enabled;
  svcOff = off; // 开关关闭时禁用服务操作按钮（renderInstallState 与之求或）

  // 异常 / 未就绪才出提示条；running 一行不赘（状态 tag 已说明）
  const needUsers = state === 'auth' || authInitNeeded;
  let bannerHtml = '';
  if (state !== 'running') {
    if (state === 'stopped' || state === 'not-installed') {
      bannerHtml = `<div class="banner warn" style="margin-bottom:12px"><span>${state === 'stopped' ? '服务进程未运行——点右上「▶ 启动服务」一键拉起。' : '服务尚未安装——填好下方模型配置后可「检查修复」安装。'}</span></div>`;
    } else {
      const hint = REASON_HINT[st.health?.reason];
      bannerHtml = `<div class="banner err" style="margin-bottom:12px"><span>${esc(st.health?.detail || meta.label)}${hint ? `<br>➜ ${esc(hint)}` : ''}</span></div>`;
    }
  }
  if (authInitNeeded && state !== 'auth') {
    bannerHtml += `<div class="banner warn" style="margin-bottom:12px"><span>🔑 网页端用户未创建（api_key 模式），浏览器打开记忆空间会 401——到「用户与密钥」一键初始化。</span></div>`;
  }
  const goUsersBtn = needUsers ? '<button class="btn sm" id="memGoUsers" style="margin-bottom:12px">去 用户与密钥 →</button>' : '';

  // 信息网格：只渲染「有值」的列；sunk 浅底分区（与全站设计系统一致）
  const cells = [
    infoCell('globe', '服务地址', `<span style="white-space:nowrap;display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%"><code style="font-size:11.5px;min-width:0;overflow:hidden;text-overflow:ellipsis">${esc(endpoint)}</code><button class="btn sm" id="memCopy" title="复制服务地址" style="padding:2px 9px;flex:0 0 auto">⧉</button>${remoteConfigured ? '<span class="hint">远程</span>' : ''}</span>`),
    ...(state === 'running' && ver ? [infoCell('box', '版本', `v${esc(ver)}`)] : []),
    infoCell('server', '运行方式', m.mode === 'embedded'
      ? `LCB 受管${inst.managedRunning ? '' : ' <span class="hint">（未运行）</span>'}`
      : '外部自管'),
    ...(inst.autoStart ? [infoCell('clock', '启动自举', inst.autoStart.ready
      ? `<span style="color:var(--ok-tx);font-weight:600">✓</span> 随 LCB 自动拉起 <span class="hint">${esc(fmtSince(inst.autoStart.at))}</span>`
      : `<span style="color:var(--warn-tx);font-weight:600">⚠ 未就绪</span><span class="hint" title="${esc(inst.autoStart.detail || '')}${inst.autoStart.hint ? `。手动开启：${esc(inst.autoStart.hint)}` : ''}">详情</span>`)] : []),
    ...(st.health?.authMode ? [infoCell('server', '鉴权模式', `${esc(st.health.authMode)}${authNote ? ` <span class="hint" title="${esc(authNote)}">ⓘ</span>` : ''}`)] : []),
    infoCell('spark', '记忆插件', (st.plugin?.found
      ? `<span style="white-space:nowrap;display:inline-flex;align-items:center;gap:6px"><span style="color:var(--ok-tx);font-weight:600">✓</span><code>${esc(st.plugin.name)}</code>${st.plugin.version ? `<span class="hint">v${esc(st.plugin.version)}</span>` : ''}${st.plugin.source && PLUGIN_SOURCE_LABEL[st.plugin.source] ? `<span class="hint" title="实际加载渠道：与机器人任务装配一致">${esc(PLUGIN_SOURCE_LABEL[st.plugin.source])}</span>` : ''}</span>`
      : '<span style="color:var(--warn-tx);font-weight:600">未安装</span><span class="hint">「检查修复」可补装</span>') + clientConfBadge(st.plugin)),
  ];

  // 卡头按钮组：主行动随状态切换（启动/停止），刷新与检查修复常驻
  // 检查/修复门禁与向导一键安装同口径：受管 conf 缺失（= 重跑会走首装生成 ov.conf）且模型
  // 三件套未保存时禁用——把「缺模型」挡在点击之前
  const needModelFirst = !inst.confFound && !modelSavedCheck(model);
  const repairBtn = `<button class="btn sm" id="memInstall" ${off ? 'disabled' : ''} title="${needModelFirst
    ? '受管服务配置缺失，生成配置需要模型三件套——请先在下方「本地OV模型配置」填写并保存'
    : '重跑安装流水线（已就绪部件自动跳过）'}">检查修复</button>`;
  const refreshBtn = `<button class="btn sm" id="memRefresh" title="重新探活" ${off ? 'disabled' : ''}>↻ 刷新</button>`;
  const actionBtns = state === 'stopped'
    ? `${repairBtn} ${refreshBtn} <button class="btn sm primary" id="memStart" ${off ? 'disabled' : ''}>▶ 启动服务</button>`
    : state === 'running'
      ? `${repairBtn} ${refreshBtn}${inst.managedRunning ? ` <button class="btn sm danger" id="memStop" title="停止 LCB 受管服务" ${off ? 'disabled' : ''}>⏹ 停止</button>` : ''}`
      : `${repairBtn} ${refreshBtn}`;

  // ============ 接入方式（双侧并存 + 单激活，v0.x） ============
  // 本机受管与远程接入可同时配置；active 开关决定当前激活哪侧——env 下发（OPENVIKING_URL/KEY）、
  // hooks 会话写入目标、启停拉起全部跟随激活侧。切换即热生效（下一条消息起走新侧）
  const activeSide = m.active || m.mode || 'remote';
  const docRemote = (S.doc.memory && typeof S.doc.memory === 'object' && S.doc.memory.remote && typeof S.doc.memory.remote === 'object') ? S.doc.memory.remote : {};
  const remoteKeyHint = (st.memory?.remote?.apiKey && st.memory.remote.apiKey.secretSet) ? st.memory.remote.apiKey.secretHint : '';
  // 对侧状态灯（st.sides：后端对非激活侧已配置端点的探活结果）
  const otherSideHealth = st.sides?.[activeSide === 'embedded' ? 'remote' : 'embedded']?.health;
  const otherSideTxt = otherSideHealth
    ? (otherSideHealth.healthy
      ? '<span class="tag ok" title="对侧服务探活通过——可随时切换">对侧在线</span>'
      : `<span class="tag warn" title="${esc(otherSideHealth.detail || '对侧服务探活未通过')}">对侧未通</span>`)
    : '';
  const accessPanel = `
  <div class="panel">
    <header class="panel-head"><h3>接入方式</h3>
      <span class="panel-sub">本机受管与远程接入可同时配置，同一时刻只激活一侧——记忆读写与启停跟随激活侧</span>
      <div class="panel-actions">${otherSideTxt}</div></header>
    <div class="panel-body">
      <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap">
        <button class="btn sm ${activeSide === 'embedded' ? 'primary' : ''}" id="memSideEmb" ${off ? 'disabled' : ''} title="激活本机受管实例：LCB 自动拉起/停止本机 OpenViking，密钥走 Admin API 自动签发">💻 本机受管${activeSide === 'embedded' ? '（当前）' : ''}</button>
        <button class="btn sm ${activeSide === 'remote' ? 'primary' : ''}" id="memSideRemote" ${off ? 'disabled' : ''} title="激活远程接入：只配连接（端点 + Key），LCB 不签发不代管，记忆读写直达远程实例">☁ 远程接入${activeSide === 'remote' ? '（当前）' : docRemote.endpoint ? '' : '（未配置）'}</button>
      </div>
      <details ${activeSide === 'remote' && docRemote.endpoint ? '' : docRemote.endpoint ? '' : 'open'}>
        <summary class="fld" style="cursor:pointer">远程连接配置 ${docRemote.endpoint ? `<code style="font-size:11.5px">${esc(docRemote.endpoint)}</code>` : '<span class="hint">（未配置——填好端点并保存后即可切换）</span>'}</summary>
        <div style="margin-top:10px">
          <div class="row" style="align-items:end;margin-bottom:12px">
            <div style="flex:1;min-width:0"><label class="fld">服务端点（API base，不带 /mcp）</label><input type="text" id="memRemoteCfgEp" value="${esc(docRemote.endpoint || '')}" placeholder="https://ov.example.com"></div>
          </div>
          <div class="row" style="align-items:end;margin-bottom:12px">
            <div style="flex:1;min-width:0"><label class="fld">远程 Key（root / user key 均可）${remoteKeyHint ? ` <span class="tag off">已保存 ${esc(remoteKeyHint)}</span>` : ''}</label><input type="password" id="memRemoteCfgKey" placeholder="${remoteKeyHint ? '留空 = 不修改已保存 Key' : '远程实例签发的 API Key'}"></div>
            <div style="flex:1;min-width:0"><label class="fld">账号（可选）</label><input type="text" id="memRemoteCfgAccount" value="${esc(docRemote.account || '')}" placeholder="api_key 模式身份由 Key 自带，通常留空"></div>
          </div>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <button class="btn sm primary" id="memRemoteCfgSave">保存远程配置</button>
            <span class="hint">纯连接接入：LCB 不签发、不代管；Key 原样直发，身份由 Key 自带（identityMap 多身份隔离在该形态不生效）</span>
          </div>
        </div>
      </details>
    </div>
  </div>`;

  el.innerHTML = `
  <div class="panel">
    <header class="panel-head">
      <label class="switch"><input type="checkbox" id="memEnabled" ${m.enabled ? 'checked' : ''}><span class="track"></span></label>
      <span class="switch-label" style="font-weight:600">启用长期记忆</span>
      <span class="dot ${meta.cls === 'ok' ? 'ok' : meta.cls === 'err' ? 'err' : 'off'}" title="${esc(shortPath(inst.serverBin || ''))}"></span>
      <span class="tag ${meta.cls}">${meta.label}${state === 'running' && ver ? ` · v${esc(ver)}` : ''}</span>
      <div class="panel-actions">${actionBtns}</div>
    </header>
    <div class="panel-body" style="padding-top:12px">
      ${bannerHtml}
      ${goUsersBtn}
      <div class="metric-grid" style="background:var(--sunk);border:1px solid var(--border);border-radius:10px;padding:14px 16px">${cells.join('')}</div>
      <div id="memInstallSteps"></div>
      <div id="memInstallHint" class="hint" style="margin-top:8px"></div>
    </div>
  </div>
  ${accessPanel}
  ${off ? '<div class="block-disabled">' : ''}
  <div class="panel">
    <header class="panel-head"><h3>本地OV模型配置</h3>
      <div class="panel-actions">
        <button class="btn sm" id="memTest">测试连接</button>
        <button class="btn sm primary" id="memSaveModel">保存配置</button>
      </div></header>
    <div class="panel-body">
      ${modelFormHtml(model, m.endpoint)}
      <div id="memTestResult" class="hint" style="margin-top:8px"></div>
      <pre class="report" id="memTestReport" style="display:none;margin-top:6px"></pre>
    </div>
  </div>
  ${off ? '</div>' : ''}`;

  // 总开关：即时保存；开启时确认 + 预检（服务/插件状态给出真实提示，指引指向服务状态卡）
  $('#memEnabled').onchange = async (e) => {
    const next = e.target.checked;
    if (next) {
      const blockers = [];
      if (!st.health?.healthy) {
        blockers.push(`OpenViking 服务不可达：${esc(st.health?.detail || '未知原因')}${state === 'stopped' ? '——开启后可在「服务状态」点「▶ 启动服务」拉起' : ''}`);
      }
      if (!st.plugin?.found) blockers.push('记忆插件未安装——开启后点「检查修复」补装');
      if (authInitNeeded) blockers.push('网页端用户未创建——开启后到「用户与密钥」一键初始化');
      const warnTxt = blockers.length
        ? `开启前请注意：<br>· ${blockers.join('<br>· ')}<br><br>仍可开启（保存配置，日志会在每条消息给出指引），确认继续？`
        : '开启后机器人每条消息将自动注入记忆召回，并按记忆身份隔离读写。确认开启？';
      if (!(await confirmDialog({ title: '启用长期记忆', message: warnTxt, confirmText: '开启' }))) {
        e.target.checked = false;
        return;
      }
    }
    const old = (S.doc.memory && typeof S.doc.memory === 'object') ? S.doc.memory.enabled : undefined;
    if (!S.doc.memory || typeof S.doc.memory !== 'object') {
      S.doc.memory = { enabled: next, mode: 'remote', endpoint: DEFAULT_ENDPOINT };
    } else {
      S.doc.memory.enabled = next;
    }
    if (!await saveDoc()) {
      if (old === undefined) delete S.doc.memory;
      else S.doc.memory.enabled = old;
      e.target.checked = !next;
    }
  };

  // 刷新：整页重渲染（重新探活）
  const refreshBtnEl = $('#memRefresh');
  if (refreshBtnEl) refreshBtnEl.onclick = () => hooks.rerender();

  // 复制服务地址
  const copyBtn = $('#memCopy');
  if (copyBtn) copyBtn.onclick = async () => {
    try { await navigator.clipboard.writeText(endpoint); toast('服务地址已复制'); }
    catch { toast('复制失败（浏览器未授权剪贴板）', true); }
  };

  // 去「用户与密钥」Tab（入口联动：Tab1 只留跳转，不承载密钥操作——权限隔离）
  const goUsers = $('#memGoUsers');
  if (goUsers) goUsers.onclick = () => switchTab('users');

  // 停止受管服务（危险确认；外部自管服务不显示此按钮）
  const stopBtn = $('#memStop');
  if (stopBtn) stopBtn.onclick = async () => {
    if (!(await confirmDialog({ title: '停止受管服务', message: '停止 LCB 托管的 OpenViking 服务？记忆功能将不可用（独立手动安装的服务不受影响，可随时重新拉起）。', confirmText: '停止' }))) return;
    try { await api('POST', '/api/memory/stop', {}); toast('已停止'); hooks.rerender(); } catch (e) { toast(e.message, true); }
  };

  bindModelForm(false, true);
  // 已安装视图：检查/修复门禁——受管 conf 已存在时放行（沿用现值重跑）；缺失时与向导同口径要模型三件套
  bindInstallActions(() => needModelFirst);
  // 远程激活时的「▶ 启动服务」语义确认：拉起的是本机受管实例（维护用途），会话记忆仍走远程
  if (activeSide === 'remote') {
    const startBtnRemote = $('#memStart');
    if (startBtnRemote) {
      const prevStart = startBtnRemote.onclick;
      startBtnRemote.onclick = async () => {
        if (!(await confirmDialog({
          title: '启动本机受管实例',
          message: '当前激活的是 <b>☁ 远程接入</b>——「启动服务」拉起的是本机受管实例（维护用途：查数据/看日志），会话记忆仍走远程。<br><br>确认拉起？',
          confirmText: '拉起',
        }))) return;
        prevStart?.();
      };
    }
  }

  // ============ 接入方式绑定（切换 + 远程配置保存） ============
  // 切激活侧：写 active + mode 双键（兼容旧读取方）→ 确认 → 保存 → 重渲染。
  // 热生效语义：env 每任务现读，下一条消息即走新侧；常驻进程经配置指纹自动回收重建
  const bindSide = (side) => async () => {
    if ((m.active || m.mode) === side) return;
    const seg = (S.doc.memory && typeof S.doc.memory === 'object') ? S.doc.memory : {};
    if (side === 'remote' && !(seg.remote && seg.remote.endpoint)) {
      toast('请先在下方「远程连接配置」填好服务端点并保存', true);
      return;
    }
    const prevSide = seg.active || seg.mode;
    if (!(await confirmDialog({
      title: '切换激活侧',
      message: side === 'remote'
        ? '切到 <b>☁ 远程接入</b>：记忆读写将直达远程实例，本机受管服务不再自动拉起。<br><br>两侧记忆互相独立（切换 = 换记忆大脑，不迁移数据）。确认切换？'
        : '切回 <b>💻 本机受管</b>：LCB 将自动拉起本机 OpenViking 服务，记忆读写回到本机。<br><br>确认切换？',
      confirmText: '切换',
    }))) return;
    if (!S.doc.memory || typeof S.doc.memory !== 'object') S.doc.memory = {};
    S.doc.memory.active = side;
    S.doc.memory.mode = side;
    if (await saveDoc()) {
      toast(side === 'remote' ? '已激活远程接入——hooks 读写直达远程（下一条消息起生效）' : '已激活本机受管——LCB 将自动拉起本机服务（下一条消息起生效）');
      hooks.rerender();
    }
  };
  const embBtn = $('#memSideEmb');
  if (embBtn) embBtn.onclick = bindSide('embedded');
  const remBtn = $('#memSideRemote');
  if (remBtn) remBtn.onclick = bindSide('remote');

  // 远程连接配置保存（端点必填；Key 留空 = 不修改已保存值，doc 中的脱敏对象原样保留由后端回填）
  const remoteCfgSave = $('#memRemoteCfgSave');
  if (remoteCfgSave) remoteCfgSave.onclick = async () => {
    const ep = $('#memRemoteCfgEp').value.trim();
    if (!/^https?:\/\//.test(ep)) return toast('服务端点必须以 http(s):// 开头（API base，不带 /mcp）', true);
    if (!S.doc.memory || typeof S.doc.memory !== 'object') S.doc.memory = {};
    const seg = S.doc.memory;
    const prev = (seg.remote && typeof seg.remote === 'object') ? seg.remote : {};
    const next = { ...prev, endpoint: ep };
    const key = $('#memRemoteCfgKey').value.trim();
    if (key) next.api_key = key;
    const acct = $('#memRemoteCfgAccount').value.trim();
    if (acct) next.account = acct; else delete next.account;
    seg.remote = next;
    if (await saveDoc()) toast('远程连接配置已保存' + ((seg.active || seg.mode) === 'remote' ? '（当前已激活远程接入）' : '——切到「☁ 远程接入」即启用'));
  };
}

/** 模型三件套就绪判定（status 数据源：apiBase/vlmModel/embeddingModel） */
const modelSavedCheck = (model) => !!(model && model.apiBase && model.vlmModel && model.embeddingModel);

// ============ Tab2 · 用户与密钥 ============

/** 体量人性化 */
const fmtSize = (b) => (b === undefined || b === null) ? '—'
  : b < 1024 ? `${b} B`
    : b < 1048576 ? `${(b / 1024).toFixed(0)} KB`
      : `${(b / 1048576).toFixed(1)} MB`;

/** 最近活跃人性化（目录最大 mtime） */
const fmtActive = (iso) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const diff = Date.now() - t;
  if (diff < 86400000) return '今天';
  const days = Math.floor(diff / 86400000);
  if (days < 30) return `${days} 天前`;
  return new Date(t).toLocaleDateString();
};

// ============ 记忆身份关联（identityMap：机器人 → OpenViking 用户） ============

/** doc.memory 兜底取段；identityMap / displayNames 均为可选 Record */
const memSeg = () => (S.doc.memory && typeof S.doc.memory === 'object') ? S.doc.memory : {};
/** 缺省共享记忆身份（与后端 DEFAULT_MEMORY_UID 同口径：未显式关联的机器人共用 main） */
const DEFAULT_UID = 'main';
/** 机器人生效记忆身份（与后端 resolveMemoryUid 同口径：显式映射优先，缺省 = 共享用户 main） */
const resolvedUid = (appId) => {
  const map = memSeg().identityMap;
  return (map && typeof map === 'object' ? (map[appId] || '').trim() : '') || DEFAULT_UID;
};
/** uid 的中文显示名（doc.displayNames 显式条目；服务端 user_id 仅 ASCII，人可读对照以本映射为准） */
const uidDisplayName = (uid) => {
  const dn = memSeg().displayNames;
  return (dn && typeof dn === 'object' ? (dn[uid] || '').trim() : '') || '';
};
/** 关联到某 uid 的机器人（前端按 doc.identityMap 现算，与后端签发/下发同口径） */
const membersOf = (bots, uid) => bots.filter((b) => resolvedUid(b.appId) === uid);
/** 用户 ID 合法性（与后端 isValidUserId / OpenViking identifiers 同口径：仅 ASCII） */
const UID_RE = /^[A-Za-z0-9_.@-]{1,128}$/;
/** 列表排序：网页管理 → 共享（多成员）→ 机器人专属 → 其余（历史/未关联） */
const identityOrder = (r) => r.u.userId === 'web' ? 0 : r.members.length > 1 ? 1 : r.members.length === 1 ? 2 : 3;

/**
 * 用户行（.urow 标准组件）：显示名优先（displayNames > 唯一成员机器人名 > 推导名 > uid），
 * 技术 ID 缩为 code；类型徽标与关联信息由前端按 identityMap + bots 现算。
 * members = 关联到该 uid 的机器人列表（{appId, name}）
 */
function userRowHtml(u, members, bots) {
  const isWeb = u.userId === 'web';
  const disp = uidDisplayName(u.userId);
  const ownBot = bots.find((b) => b.appId === u.userId);
  // 历史聊天者：复合 ID（{appId}-{ou_xxx}）且无成员关联、无显示名（旧口径遗留身份）
  const isLegacyChat = !isWeb && members.length === 0 && !disp && !ownBot
    && bots.some((b) => u.userId.startsWith(`${b.appId}-`));
  const displayName = disp
    || (members.length === 1 ? (members[0].name || members[0].appId)
      : members.length > 1 ? '共享身份'
      : isWeb ? '网页管理'
      : ownBot ? (ownBot.name || ownBot.appId)
      : u.userId);
  let kindTag;
  if (isWeb) kindTag = '<span class="tag ok">网页管理</span>';
  else if (members.length > 1) kindTag = `<span class="tag warn">共享 × ${members.length}</span>`;
  else if (members.length === 1) kindTag = '<span class="tag info">专属</span>';
  else if (isLegacyChat) kindTag = '<span class="tag off">历史聊天者</span>';
  else if (ownBot) kindTag = '<span class="tag ghost">历史身份</span>';
  else kindTag = '<span class="tag ghost">未关联</span>';
  const sharedWarning = members.length > 1
    ? `<span class="tag warn" title="重置密钥会使这 ${members.length} 台机器人的会话记忆暂不可用（下一条消息自动恢复）；删除前需先解除全部关联">⚠ 联动</span>`
    : '';
  const keyState = u.keyAvailable
    ? `密钥 ${esc(u.keyHint || '••••')}`
    : '<span style="color:var(--warn-tx)">密钥未在库</span>';
  const meta = [keyState, fmtSize(u.sizeBytes), u.lastActive ? `活跃于 ${fmtActive(u.lastActive)}` : '暂无记忆数据'].join(' · ');
  const memberTxt = members.length ? ` · 关联 ${esc(members.map((b) => b.name || b.appId).join('、'))}` : '';
  const avatar = esc((displayName || u.userId).charAt(0).toUpperCase());
  return `<div class="urow">
    <span class="u-ava">${avatar}</span>
    <div class="u-main">
      <div class="u-name">${esc(displayName)}
        <code style="font-size:11px" title="用户 ID 由 OpenViking 绑定在密钥与数据目录中（服务端无改名接口），不支持修改；中文对照点「编辑」修改">${esc(u.userId)}</code>
        ${kindTag}${sharedWarning}
      </div>
      <div class="u-sub">${meta}${memberTxt}</div>
    </div>
    <div class="u-ops">
      <button class="btn sm primary" data-open="${esc(u.userId)}" title="以该身份进入记忆空间：密钥进剪贴板并自动打开 Studio，粘贴一次即连接${members.length > 1 ? `（共享身份：打开的是这 ${members.length} 台机器人共用的记忆）` : ''}">打开记忆空间</button>
      <button class="btn sm" data-copy="${esc(u.userId)}" title="复制密钥（脱敏显示，此操作会留痕）">⧉ Key</button>
      <button class="btn sm" data-rename="${esc(u.userId)}" title="编辑中文显示名称（仅本页展示；用户 ID 不支持修改）">编辑</button>
      <button class="btn sm" data-reset="${esc(u.userId)}" title="重签密钥：旧密钥立即失效${members.length > 1 ? `，影响全部 ${members.length} 台关联机器人` : ''}">重置</button>
      <button class="btn sm danger" data-del="${esc(u.userId)}" title="删除用户与记忆（先自动备份本地数据）">删除</button>
    </div>
  </div>`;
}

/**
 * 「连接 OpenViking Studio」快捷栏（单行 Panel）——① Studio 那个框填哪把钥匙；② 为什么进去
 * 之后身份显示 default 且切不了。完整解释收进「ⓘ 说明」弹窗（openStudioGuideModal）。
 */
function studioGuideCardHtml(rk, endpoint) {
  const srcLabel = rk?.source === 'config' ? 'config.yaml 的 memory.api_key'
    : rk?.source === 'ov-conf' ? '受管 ov.conf 的 server.root_api_key' : '';
  const stateHtml = rk?.configured
    ? `<span class="tag ok">✓ 已配置</span> <span class="hint">来源：${esc(srcLabel)}；查看行为会留痕</span>`
    : '<span class="tag err">✗ 未配置</span> <span class="hint">请到「服务与配置」点「检查修复」重新生成</span>';
  return `<div class="panel">
    <header class="panel-head">
      <h3>OpenViking Studio</h3>
      <span class="hint"><code style="font-size:11px">${esc((endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, ''))}/studio</code></span>
      <button class="btn sm ghost" id="memGuideInfo" title="Root 密钥与用户密钥的区别、如何进入某个机器人的记忆空间">ⓘ 说明</button>
      <div class="panel-actions">
        ${rk?.configured ? '<span class="tag ok">Root 密钥已配置</span>' : '<span class="tag err">Root 密钥未配置</span>'}
        <button class="btn sm" id="memCopyRoot" title="复制 Root 密钥到剪贴板（查看行为留痕）" ${rk?.configured ? '' : 'disabled style="opacity:.5;cursor:not-allowed"'}>⧉ 复制 Root 密钥</button>
        <button class="btn sm primary" id="memOpenStudio" title="复制 Root 密钥 → 打开 Studio 新标签，粘贴一次即进入">打开 Studio</button>
      </div>
      <span id="memRootStatus" class="hint" style="flex-basis:100%"></span>
    </header>
    <template id="memGuideState">${stateHtml}</template>
  </div>`;
}

/** 「ⓘ 说明」弹窗（点击打开；富文本排版，替代塞不下也看不清的 hover 长提示） */
function openStudioGuideModal() {
  const stateHtml = document.getElementById('memGuideState')?.innerHTML || '';
  openModal({
    title: '连接 OpenViking Studio 说明',
    width: 'min(560px,92vw)',
    bodyHtml: `
      <div class="sub-title">方式一 · 管理员（Root 密钥）</div>
      <div class="desc" style="margin:0 0 4px">用于<b>管理</b>：列出用户、复制/重置他人密钥、账号设置。用它登录后，Studio 里的身份<b>固定显示为 <code>default</code> 且无法切换</b>——这是 Studio 的设计（管理员凭证不含具体用户身份），<b>不代表机器人记忆没隔离</b>。</div>
      <div class="sub-title" style="margin-top:14px">方式二 · 查看某个机器人的记忆（该机器人的用户密钥）</div>
      <div class="desc" style="margin:0 0 4px">在用户列表点那一行<b>「打开记忆空间」</b>：密钥自动进剪贴板并打开该身份的记忆页，粘贴一次即可进入。每个机器人一把独立密钥、一机一目录，数据物理隔离。</div>
      <div class="banner warn" style="margin-top:12px"><span>⚠️ 两种登录态<b>不能互相切换</b>：看 A 机器人就用 A 的密钥进。<br>⚠️ <b>不要</b>把「本地OV模型配置」里的模型厂商 API Key（智谱等）填进 Studio——那是调模型用的，与鉴权无关，填了必 401。</span></div>
      <div class="hint" style="margin-top:12px">Root 密钥状态：${stateHtml}</div>`,
    footHtml: `<span class="sp"></span><button class="btn primary" id="mgOk">知道了</button>`,
  });
  $('#mgOk').onclick = closeModal;
}

/** Tab2 主渲染：Studio 快捷栏 + 用户列表 + 机器人关联（粒度升级暂未开放，不展示） */
function renderUsersTab(el, { st, m }) {
  const u = usersSnapshot;
  const healthy = !!st.health?.healthy;
  const apiKeyMode = st.health?.authMode === 'api_key';

  let bodyHtml;
  if (!u) {
    bodyHtml = `<div class="panel"><div class="panel-body">
      <div class="hint">用户列表加载失败（服务未运行或请求异常）。</div>
      <button class="btn sm" id="memUsersRetry" style="margin-top:10px">重试</button></div></div>`;
  } else if (!healthy) {
    bodyHtml = `<div class="panel"><div class="panel-body">
      <div class="banner warn"><span>${esc(u.error || st.health?.detail || 'OpenViking 服务不可达')}——请先到「服务与配置」启动服务，再回来管理用户与密钥。</span></div>
    </div></div>`;
  } else if (!apiKeyMode) {
    bodyHtml = `<div class="banner info" style="margin-bottom:16px"><span>当前为 ${esc(u.authMode || 'dev')} 模式：本机免鉴权，浏览器可直接访问记忆空间；机器人身份经命名空间隔离（缺省共享 main，显式映射为映射 uid）。</span></div>
      ${bindingCardHtml(st.bots || [])}`;
  } else {
    const bots = st.bots || [];
    // 记忆身份单列表：按 成员数 排序（网页管理 → 共享 → 专属 → 历史/未关联）
    const rows = u.users
      .map((x) => ({ u: x, members: membersOf(bots, x.userId) }))
      .sort((a, b) => identityOrder(a) - identityOrder(b));
    bodyHtml = `
      ${studioGuideCardHtml(u.rootKey, m.endpoint)}
      <div class="panel">
        <header class="panel-head"><h3>记忆用户</h3>
          <span class="panel-sub">账号 <code>${esc(m.account || 'default')}</code> · ${esc(String(u.users.length))} 个 · ${fmtSize(u.totalBytes)}</span>
          <div class="panel-actions">
            <button class="btn sm primary" id="memUserCreate" title="新建 OpenViking 用户（可填中文显示名称，仅本页展示）">＋ 新建用户</button>
            <button class="btn sm" id="memUsersRefresh">↻ 刷新</button>
          </div></header>
        <div class="panel-body" style="padding-top:6px">
          ${u.authInitNeeded ? `<div class="banner warn" style="margin-bottom:10px"><span>🔑 网页端用户尚未创建——LCB 启动已包含自动签发，稍候点「↻ 刷新」；持续缺失请检查服务与 Root Key。</span></div>` : ''}
          ${u.users.length === 0 && !u.authInitNeeded ? '<div class="hint">暂无用户——点「＋ 新建用户」创建，或由 LCB 启动时自动补签。</div>' : ''}
          ${rows.map((r) => userRowHtml(r.u, r.members, bots)).join('')}
        </div>
      </div>
      ${bindingCardHtml(bots)}`;
  }
  el.innerHTML = bodyHtml;
  bindUsersTabActions(el, { m, st });
}

/**
 * 「飞书机器人 → 记忆身份」关联卡：每台机器人一个下拉（关联且仅关联一个用户；多台关联同一
 * 用户 = 共享记忆）。选择只暂存（行内亮「保存」），保存经确认弹窗写 doc.identityMap → saveDoc
 * 落盘 → memory 热重载自动重签 → 下一条消息生效。
 * web / 历史聊天者身份不可作为关联目标（前者网页专用，后者是旧口径遗留）。
 */
function bindingCardHtml(bots) {
  if (!bots.length) return '';
  const users = usersSnapshot?.users ?? [];
  const isLegacyChat = (uid) => bots.some((b) => uid.startsWith(`${b.appId}-`) && uid !== b.appId);
  const eligible = users.filter((x) => x.userId !== 'web' && !isLegacyChat(x.userId));
  const rowsHtml = bots.map((b) => {
    const cur = resolvedUid(b.appId);
    const opts = [];
    // 首选项 = 缺省共享用户 main（与后端 DEFAULT_MEMORY_UID 同口径）
    const mainDisp = uidDisplayName(DEFAULT_UID);
    const mainN = membersOf(bots, DEFAULT_UID).length;
    const mainOwn = users.some((x) => x.userId === DEFAULT_UID);
    opts.push(`<option value="${esc(DEFAULT_UID)}" ${cur === DEFAULT_UID ? 'selected' : ''}>${esc(mainDisp || DEFAULT_UID)}（默认 · 共享${mainOwn ? '' : ' · 待创建'}${mainN ? ` · ${mainN} 台` : ''}）</option>`);
    for (const x of eligible) {
      if (x.userId === DEFAULT_UID) continue;
      const n = membersOf(bots, x.userId).length;
      const disp = uidDisplayName(x.userId);
      const label = `${disp || x.userId}（${[disp ? x.userId : null, n ? `${n} 台关联` : '未关联'].filter(Boolean).join(' · ')}）`;
      opts.push(`<option value="${esc(x.userId)}" ${cur === x.userId ? 'selected' : ''}>${esc(label)}</option>`);
    }
    opts.push('<option value="__new__">＋ 新建身份并绑定…</option>');
    return `<div class="urow" data-bindrow="${esc(b.appId)}">
      <div class="u-main">
        <div class="u-name">${esc(b.name || b.appId)} <code style="font-size:11px">${esc(b.appId)}</code></div>
      </div>
      <div class="u-ops">
        <select data-bindsel="${esc(b.appId)}" style="width:280px" title="每台机器人只能关联一个记忆身份；多台关联同一身份即共享记忆">${opts.join('')}</select>
        <button class="btn sm primary" data-savebind="${esc(b.appId)}" hidden>保存</button>
      </div>
    </div>`;
  }).join('');
  return `<div class="panel">
    <header class="panel-head"><h3>机器人关联</h3>
      <span class="panel-sub">一台机器人关联一个记忆身份；多台关联同一身份即共享记忆</span>
      <button class="btn sm ghost" id="memBindInfo" title="关联规则、共享记忆语义、生效与迁移">ⓘ 说明</button>
    </header>
    <div class="panel-body" style="padding-top:4px">${rowsHtml}</div>
  </div>`;
}

/**
 * 新建用户弹窗（bindTo 传 appId = 创建并关联到该机器人）。
 * 创建走 POST /api/memory/users/create（Admin API 建户 + 密钥入保险库）；显示名称写
 * doc.displayNames、关联写 doc.identityMap，一并 saveDoc 落盘（memory 热重载自动重签生效）。
 * 校验失败红字留在弹窗内；Enter 提交 / Esc 关闭。
 */
function openCreateModal(bindTo, bindToName) {
  openModal({
    title: '新建 OpenViking 用户',
    width: 'min(520px,92vw)',
    bodyHtml: `
      ${bindTo ? `<div class="banner info" style="margin-bottom:8px"><span>创建后将关联到机器人：<b>${esc(bindToName || bindTo)}</b>（下一条消息生效）</span></div>` : ''}
      <label class="fld" style="margin-top:0">用户 ID</label>
      <input type="text" id="muDlgUid" placeholder="仅字母/数字/_ . @ -（如 shared-work）" autocomplete="off">
      <div id="muDlgErr" style="display:none;color:var(--err-tx);font-size:12px;margin-top:5px"></div>
      <label class="fld">显示名称</label>
      <input type="text" id="muDlgDisp" placeholder="可选 · 中文友好名，仅本页展示" autocomplete="off">`,
    footHtml: `<span class="sp"></span><button class="btn" id="muDlgCancel">取消</button><button class="btn primary" id="muDlgOk">${bindTo ? '创建并关联' : '创建并签发密钥'}</button>`,
  });
  const uidEl = $('#muDlgUid');
  const dispEl = $('#muDlgDisp');
  const errEl = $('#muDlgErr');
  const okBtn = $('#muDlgOk');
  const close = () => closeModal();
  const submit = async () => {
    const uid = uidEl.value.trim();
    const fail = (msg) => { errEl.textContent = msg; errEl.style.display = 'block'; };
    if (!UID_RE.test(uid)) return fail('仅允许字母、数字、下划线、点、@、连字符，长度 1–128（如 shared-work）');
    if ((usersSnapshot?.users ?? []).some((x) => x.userId === uid)) return fail(`用户 ${uid} 已存在`);
    okBtn.disabled = true;
    okBtn.textContent = '创建中…';
    try {
      const r = await api('POST', '/api/memory/users/create', { user_id: uid });
      if (!r.ok) {
        okBtn.disabled = false;
        okBtn.textContent = bindTo ? '创建并关联' : '创建并签发密钥';
        return fail(r.error || '创建失败');
      }
    } catch (e) {
      okBtn.disabled = false;
      okBtn.textContent = bindTo ? '创建并关联' : '创建并签发密钥';
      return fail(e.message);
    }
    // 显示名称与关联走配置 doc 管道落盘（一次 saveDoc 同时持久化；memory 热重载自动重签）
    if (!S.doc.memory || typeof S.doc.memory !== 'object') S.doc.memory = {};
    const dispName = dispEl.value.trim();
    if (dispName) {
      if (!S.doc.memory.displayNames || typeof S.doc.memory.displayNames !== 'object') S.doc.memory.displayNames = {};
      S.doc.memory.displayNames[uid] = dispName;
    }
    if (bindTo) {
      if (!S.doc.memory.identityMap || typeof S.doc.memory.identityMap !== 'object') S.doc.memory.identityMap = {};
      S.doc.memory.identityMap[bindTo] = uid;
    }
    close();
    if (dispName || bindTo) await saveDoc();
    else toast(`已创建用户 ${uid} 并签发密钥（密钥在库加密存储）`);
    usersSnapshot = await api('GET', '/api/memory/users').catch(() => null);
    hooks.rerender();
  };
  okBtn.onclick = submit;
  $('#muDlgCancel').onclick = close;
  uidEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  dispEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  uidEl.focus();
}

/**
 * 修改显示名弹窗（用户行「编辑」按钮入口）：displayNames 是 LCB 侧中文对照映射（doc.memory.displayNames，
 * 仅本页与列表展示）。用户 ID 锁定只读——OpenViking 无 rename 接口，且 user_id 硬编码在
 * 每把密钥与数据目录里，改 ID 即全部密钥失效、历史记忆失联，故只放开显示名。
 * 清空保存 = 删除映射条目（列表回落为机器人名/技术 ID）；落盘走 saveDoc。
 */
function openRenameModal(uid) {
  const cur = uidDisplayName(uid);
  openModal({
    title: '修改显示名称',
    width: 'min(520px,92vw)',
    bodyHtml: `
      <label class="fld" style="margin-top:0">用户 ID（只读）</label>
      <div style="display:flex;align-items:center;gap:8px">
        <code style="font-size:12.5px;padding:9px 12px;background:rgba(127,127,127,.08);border-radius:8px;flex:1;user-select:text;overflow-wrap:anywhere">${esc(uid)}</code>
        <span class="tip" data-tip="用户 ID 硬编码进密钥与数据目录（服务端无改名接口），修改即密钥全部失效——故锁定只读，中文对照请改下方显示名称。">ⓘ</span>
      </div>
      <label class="fld">显示名称</label>
      <input type="text" id="muRenDisp" placeholder="可选 · 中文友好名，仅本页展示" value="${esc(cur)}" maxlength="64" autocomplete="off">
      <div class="mini-note" style="margin-top:10px">清空并保存 = 删除显示名称；不影响密钥、记忆数据与机器人关联。</div>`,
    footHtml: `<span class="sp"></span><button class="btn" id="muRenCancel">取消</button><button class="btn primary" id="muRenOk">保存</button>`,
  });
  const dispEl = $('#muRenDisp');
  const okBtn = $('#muRenOk');
  const close = () => closeModal();
  const submit = async () => {
    const next = dispEl.value.trim();
    if (next === cur) return close(); // 无变更：直接关（不空转落盘）
    if (!S.doc.memory || typeof S.doc.memory !== 'object') S.doc.memory = {};
    if (!S.doc.memory.displayNames || typeof S.doc.memory.displayNames !== 'object') S.doc.memory.displayNames = {};
    if (next) S.doc.memory.displayNames[uid] = next;
    else delete S.doc.memory.displayNames[uid];
    close();
    await saveDoc(); // 失败已有 toast（displayNames 改动留在内存编辑态，可再次保存）
    try { usersSnapshot = await api('GET', '/api/memory/users'); } catch { /* 保持旧快照 */ }
    hooks.rerender();
  };
  okBtn.onclick = submit;
  $('#muRenCancel').onclick = close;
  dispEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  dispEl.focus();
  dispEl.select();
}

/** 「分配说明」弹窗（关联卡 ⓘ）：关联规则 / 共享语义 / 生效与迁移 / 联动风险 */
function openBindInfoModal() {
  openModal({
    title: '机器人 → 记忆身份 · 分配说明',
    width: 'min(560px,92vw)',
    bodyHtml: `
      <div class="sub-title">关联规则</div>
      <div class="desc" style="margin:0">每台飞书机器人<b>只能关联一个</b> OpenViking 用户；缺省统一关联共享用户 <code>main</code>（所有未显式关联的机器人共用一份记忆）。</div>
      <div class="sub-title" style="margin-top:14px">共享记忆</div>
      <div class="desc" style="margin:0">多台机器人关联<b>同一个</b>用户即共享记忆：互相可见、互相沉淀（A 机器人记住的事，B 机器人也能召回）。</div>
      <div class="sub-title" style="margin-top:14px">生效与迁移</div>
      <div class="desc" style="margin:0">· 保存后<b>下一条消息生效</b>，运行中的会话自动重建，无须重启桥接器<br>· <b>历史记忆不迁移</b>：改关联只影响之后的新记忆，原用户的记忆原地保留</div>
      <div class="banner warn" style="margin-top:12px"><span>⚠️ 共享用户被多台机器人关联时，重置 / 删除会影响<b>所有</b>关联它的机器人：重置密钥后成员会话记忆暂不可用（自动恢复）；删除前需先解除全部关联。</span></div>`,
    footHtml: `<span class="sp"></span><button class="btn primary" id="muBindOk">知道了</button>`,
  });
  $('#muBindOk').onclick = closeModal;
}

function bindUsersTabActions(el, { m, st }) {
  const endpoint = (m.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, '');

  const reload = async () => {
    try { usersSnapshot = await api('GET', '/api/memory/users'); } catch { usersSnapshot = null; }
    hooks.rerender();
  };

  const retry = $('#memUsersRetry');
  if (retry) retry.onclick = reload;

  const refreshBtn = $('#memUsersRefresh');
  if (refreshBtn) refreshBtn.onclick = reload;

  // —— 新建用户弹窗入口（用户卡「＋ 新建用户」） ——
  const createBtn = $('#memUserCreate');
  if (createBtn) createBtn.onclick = () => openCreateModal();

  // —— 关联卡：选择只暂存（行内亮「保存」）→ 确认 → identityMap 落盘（热重载自动重签生效） ——
  const bots = st.bots || [];
  const bindInfoBtn = $('#memBindInfo');
  if (bindInfoBtn) bindInfoBtn.onclick = openBindInfoModal;
  el.querySelectorAll('select[data-bindsel]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const appId = sel.dataset.bindsel;
      const row = el.querySelector(`[data-bindrow="${CSS.escape(appId)}"]`);
      const saveBtn = row?.querySelector('[data-savebind]');
      if (!saveBtn) return;
      if (sel.value === '__new__') {
        // 弹窗创建：先把下拉回退到当前关联，创建成功后统一刷新
        sel.value = resolvedUid(appId);
        openCreateModal(appId, bots.find((b) => b.appId === appId)?.name);
      } else {
        saveBtn.hidden = sel.value === resolvedUid(appId);
      }
    });
  });
  el.querySelectorAll('[data-savebind]').forEach((btn) => {
    btn.onclick = async () => {
      const appId = btn.dataset.savebind;
      const sel = el.querySelector(`select[data-bindsel="${CSS.escape(appId)}"]`);
      if (!sel) return;
      const from = resolvedUid(appId);
      const target = sel.value;
      if (!target || target === from || target === '__new__') return;
      const botName = bots.find((b) => b.appId === appId)?.name || appId;
      const dispOf = (uid) => uidDisplayName(uid) || (usersSnapshot?.users ?? []).find((x) => x.userId === uid)?.userId || uid;
      const others = (uid) => membersOf(bots, uid).filter((b) => b.appId !== appId);
      const uidDesc = (uid) => uid === DEFAULT_UID
        ? `缺省共享用户 <b>${esc(DEFAULT_UID)}</b>（与未显式关联的机器人共用一份记忆）`
        : `用户 <b>${esc(dispOf(uid))}</b>（当前关联：${esc(others(uid).map((b) => b.name || b.appId).join('、')) || '无'}）`;
      if (!(await confirmDialog({
        title: '确认更改关联的用户',
        message: `${esc(botName)}：<code>${esc(from)}</code> → ${uidDesc(target)}<br><br>· 一台机器人只能关联一个用户，保存后即改为关联新用户<br>· 下一条消息生效，运行中的会话自动重建<br>· <b>历史记忆不迁移</b>：原用户的既有记忆原地保留，随时可用「打开记忆空间」查看`,
        confirmText: '保存',
      }))) { sel.value = from; return; }
      if (!S.doc.memory || typeof S.doc.memory !== 'object') S.doc.memory = {};
      if (!S.doc.memory.identityMap || typeof S.doc.memory.identityMap !== 'object') S.doc.memory.identityMap = {};
      S.doc.memory.identityMap[appId] = target;
      if (await saveDoc()) await reload();
      else sel.value = from;
    };
  });

  // Root 密钥放行 → 剪贴板 →（可选）打开 Studio。后端顺带做了「拿这把 key 实打服务端」的校验，
  // 结果直接回显在卡片里：拷贝即用，不必等 Studio 报 401 才回头猜是哪把钥匙不对
  const showRootResult = (r) => {
    const box = $('#memRootStatus');
    if (!box) return;
    if (r.valid === false) {
      box.innerHTML = `<span style="color:var(--danger)">⚠ ${esc(r.validDetail || '这把 Root 密钥未通过服务端校验')}</span>`;
    } else if (r.valid) {
      box.innerHTML = `<span style="color:var(--ok-tx)">✓ 这把 Root 密钥已通过服务端校验，可直接粘贴</span>`;
    }
  };
  const fetchRootKey = async () => {
    const r = await api('POST', '/api/memory/users/reveal-root', {});
    if (!r.ok || !r.key) { toast(r.error || 'Root 密钥未配置', true); return null; }
    showRootResult(r);
    return r.key;
  };
  const copyRoot = async () => {
    try {
      const key = await fetchRootKey();
      if (!key) return;
      try { await navigator.clipboard.writeText(key); } catch { return toast('Root 密钥已放行但剪贴板不可用——请手动复制', true); }
      toast('Root 密钥已复制（查看行为已留痕）——到 Studio 的「Root 或账号管理员 API 密钥」框 Ctrl+V');
    } catch (e) { toast(e.message, true); }
  };
  const openStudio = async () => {
    try {
      const key = await fetchRootKey();
      if (!key) return;
      let copied = true;
      try { await navigator.clipboard.writeText(key); } catch { copied = false; }
      window.open(`${endpoint}/studio`, '_blank', 'noopener');
      toast(copied
        ? 'Root 密钥已复制并打开 Studio——在「Root 或账号管理员 API 密钥」框 Ctrl+V 即可进入'
        : '已打开 Studio（剪贴板不可用，请手动填写 Root 密钥）');
    } catch (e) { toast(e.message, true); }
  };
  const copyRootBtn = $('#memCopyRoot');
  if (copyRootBtn) copyRootBtn.onclick = copyRoot;
  const openStudioBtn = $('#memOpenStudio');
  if (openStudioBtn) openStudioBtn.onclick = openStudio;
  // 指引卡内的「复制 Root 密钥」（同一 handler，多入口）
  el.querySelectorAll('[data-root-copy]').forEach((b) => { b.onclick = copyRoot; });
  // ⓘ 连接说明 → 点击弹富文本弹窗
  const guideBtn = $('#memGuideInfo');
  if (guideBtn) guideBtn.onclick = openStudioGuideModal;

  // 打开记忆空间：密钥进剪贴板 → 自动新标签开 Web Studio 文件系统页（深链 /studio/filesystem
  // 直落记忆目录树）。未连接的浏览器会被 Studio 引导到连接设置页，粘贴一次即可。
  const openSpace = async (uid) => {
    try {
      const r = await api('POST', '/api/memory/users/reveal', { user_id: uid });
      if (!r.ok || !r.key) return toast(r.error || '密钥获取失败', true);
      try { await navigator.clipboard.writeText(r.key); } catch { return toast('密钥已放行但剪贴板不可用——请在浏览器地址栏手动粘贴', true); }
      window.open(`${endpoint}/studio/filesystem`, '_blank', 'noopener');
      toast('密钥已复制到剪贴板——在打开的页面粘贴一次（Ctrl+V）即可连接');
    } catch (e) { toast(e.message, true); }
  };

  const copyKey = async (uid) => {
    try {
      const r = await api('POST', '/api/memory/users/reveal', { user_id: uid });
      if (!r.ok || !r.key) return toast(r.error || '密钥获取失败', true);
      await navigator.clipboard.writeText(r.key);
      toast(`已复制 ${uid} 的密钥（查看行为已留痕）`);
    } catch (e) { toast(e.message, true); }
  };

  const resetKey = async (uid) => {
    // 共享身份联动提示：被多台机器人关联时，重置会影响全部成员的会话记忆（自动恢复）
    const linked = membersOf(st.bots || [], uid);
    const linkedNote = linked.length > 1
      ? `<br><br>⚠ 该身份被 <b>${esc(linked.map((b) => b.name || b.appId).join('、'))}</b> 共 ${linked.length} 台机器人关联：重置后它们的会话记忆将暂不可用（下一条消息自动恢复）。`
      : '';
    if (!(await confirmDialog({
      title: '重置密钥', danger: true,
      message: `确定重置 <b>${esc(uid)}</b> 的密钥？<br><br>旧密钥将<b>立即失效</b>——所有使用此密钥的一方（浏览器连接、已打开的记忆空间、机器人会话）需同步更新并重启会话。${linkedNote}`,
      confirmText: '重置',
    }))) return;
    try {
      const r = await api('POST', '/api/memory/users/reset', { user_id: uid });
      if (!r.ok || !r.key) return toast(r.error || '重置失败', true);
      try { await navigator.clipboard.writeText(r.key); toast('新密钥已生成并复制到剪贴板（旧密钥已失效）'); }
      catch { toast('新密钥已生成（旧密钥已失效；剪贴板不可用，可稍后复制）'); }
    } catch (e) { toast(e.message, true); }
  };

  const delUser = async (uid) => {
    // 关联防呆：仍有机器人关联该身份时禁止删除（先改关联，防止成员机器人集体失忆）
    const linked = membersOf(st.bots || [], uid);
    if (linked.length > 0) {
      return toast(`无法删除：${esc(linked.map((b) => b.name || b.appId).join('、'))} 仍关联着该用户，请先改关联到其他用户`, true);
    }
    if (!(await confirmDialog({
      title: '删除用户', danger: true,
      message: `确定删除 <b>${esc(uid)}</b>？<br><br>该用户的服务端数据将被异步清理；删除前会自动把本地记忆目录打包备份到 <code>openviking/backups/</code>（备份失败会中止删除）。`,
      confirmText: '删除',
    }))) return;
    try {
      const r = await api('POST', '/api/memory/users/delete', { user_id: uid });
      toast(r.ok ? (r.detail || '已删除') : (r.error || r.detail || '删除失败'), !r.ok);
      // 顺手清理中文对照映射（displayNames 是 LCB 侧条目，用户已删则映射无主；清理失败不回滚删除本身）
      if (r.ok && S.doc?.memory && typeof S.doc.memory === 'object'
        && S.doc.memory.displayNames && typeof S.doc.memory.displayNames === 'object'
        && uid in S.doc.memory.displayNames) {
        delete S.doc.memory.displayNames[uid];
        await saveDoc();
      }
    } catch (e) { toast(e.message, true); }
    await reload();
  };

  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-open],[data-copy],[data-reset],[data-del],[data-rename]');
    if (!t) return;
    if (t.dataset.open) return void openSpace(t.dataset.open);
    if (t.dataset.copy) return void copyKey(t.dataset.copy);
    if (t.dataset.reset) return void resetKey(t.dataset.reset);
    if (t.dataset.del) return void delUser(t.dataset.del);
    if (t.dataset.rename) return void openRenameModal(t.dataset.rename);
  });
}

export const page = {
  id: 'memory',
  title: '记忆增强',
  desc: 'OpenViking 长期记忆服务与身份隔离',
  legend: false,
  icon: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
  render: renderMemory,
};
