// GLM / DeepSeek / MiniMax 配额状态栏：按 settings.json 的 ANTHROPIC_BASE_URL 自动识别服务商，
// 60s 轮询，悬停显示双栏配额明细卡片。接口与解析逻辑同 ~/.claude/glm-statusline/*.mjs。
const vscode = require('vscode');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const REFRESH_MS = 60 * 1000;
const TIMEOUT_MS = 8000;

const GLM_PLAN_URL = {
  cn: 'https://open.bigmodel.cn/api/monitor/usage/quota/limit',
  en: 'https://api.z.ai/api/monitor/usage/quota/limit',
};
const GLM_BALANCE_URL = 'https://bigmodel.cn/api/biz/account/query-customer-account-report';
const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
const MINIMAX_BASE = { cn: 'https://www.minimaxi.com', en: 'https://www.minimax.io' };

let state = {};
let item = null;
let timer = null;
let out = null;

// ── 设置读取与服务商识别（同 glm-statusline 的 detectProvider）──
function loadSettingsEnv(file) {
  try {
    const p = path.join(os.homedir(), '.claude', file);
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))?.env ?? {};
  } catch (e) {
    return {};
  }
}

function detectProvider(base) {
  try {
    const host = new URL(base).hostname.toLowerCase();
    if (host === 'api.deepseek.com') return 'deepseek';
    if (['minimaxi.com', 'minimax.cn', 'minimax.io', 'minimax.chat'].some((d) => host === d || host.endsWith('.' + d))) return 'minimax';
    if (host === 'bigmodel.cn' || host.endsWith('.bigmodel.cn') || host === 'z.ai' || host.endsWith('.z.ai')) return 'glm';
  } catch (e) { /* base 缺失或无效 */ }
  return null;
}

// ── 请求 ──
function getJson(url, headers) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'glm-quota-vscode/0.2', ...headers },
      timeout: TIMEOUT_MS,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) {
          reject(new Error(`Key 无效 (HTTP ${res.statusCode})`));
        } else if (res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
        } else {
          try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('响应解析失败')); }
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('查询超时')));
    req.on('error', reject);
  });
}



// ── 数值工具 ──
function num(v) {
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function asResetMs(v) {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

// ── GLM ──
// unit=3 → 5 小时滚动窗口；unit=6 → 每周窗口；缺失时按重置时间兜底分桶
function parsePlan(body) {
  if (body && body.success === false) throw new Error(String(body.msg || '接口返回失败'));
  const limits = body && body.data && body.data.limits;
  if (!Array.isArray(limits)) throw new Error('响应缺少 data.limits');
  let five = null;
  let weekly = null;
  const loose = [];
  for (const entry of limits) {
    const type = String((entry && entry.type) ?? '');
    if (!/^(TOKENS_LIMIT|CREDIT_LIMIT)$/i.test(type)) continue;
    const used = num(entry && entry.percentage);
    if (used === null) throw new Error('响应无有效额度百分比');
    const w = {
      remaining: Math.min(100, Math.max(0, 100 - used)),
      resetMs: asResetMs(entry && entry.nextResetTime),
    };
    switch (Number(entry && entry.unit)) {
      case 3: if (!five) five = w; break;
      case 6: if (!weekly) weekly = w; break;
      default: loose.push(w); break;
    }
  }
  loose.sort((a, b) =>
    ((a.resetMs === null ? 0 : 1) - (b.resetMs === null ? 0 : 1)) ||
    ((a.resetMs ?? 0) - (b.resetMs ?? 0)));
  for (const w of loose) {
    if (!five) five = w;
    else if (!weekly) weekly = w;
  }
  if (!five && !weekly) throw new Error('响应无有效套餐额度');
  const level = body && body.data && body.data.level;
  return { level: typeof level === 'string' ? level : null, five, weekly };
}

function parseBalance(body) {
  if (Number(body && body.code) !== 200) {
    throw new Error(String((body && body.msg) || `查询失败 code=${body && body.code}`));
  }
  const d = (body && body.data) || {};
  const n = num(d.availableBalance) ?? num(d.balance);
  if (n === null) throw new Error('响应无有效余额字段');
  return n;
}

// ── DeepSeek ──
function parseDeepSeek(body) {
  if (!Array.isArray(body && body.balance_infos) || !body.balance_infos.length) {
    throw new Error('响应中无有效余额字段');
  }
  return body.balance_infos.map((entry) => {
    const raw = entry && entry.total_balance;
    if (!entry || !['CNY', 'USD'].includes(entry.currency) ||
      (typeof raw !== 'number' && typeof raw !== 'string') ||
      String(raw).trim() === '' || !Number.isFinite(Number(raw))) {
      throw new Error('响应中无有效余额字段');
    }
    return {
      currency: entry.currency, balance: Number(raw),
      toppedUp: num(entry.topped_up_balance), granted: num(entry.granted_balance),
    };
  });
}

// ── MiniMax ──（percentage 字段直接是剩余量，status=3 表示已耗尽）
function mmWindow(entry, prefix, endField, remainsField, now) {
  const remaining = num(entry[`${prefix}_remaining_percent`]);
  if (remaining === null || remaining < 0 || remaining > 100 || num(entry[`${prefix}_status`]) === 3) return null;
  const end = num(entry[endField]);
  const duration = num(entry[remainsField]);
  const resetMs = end > 0 ? (end < 1e12 ? end * 1000 : end)
    : duration !== null && duration >= 0 ? now + duration : null;
  return { remaining, resetMs };
}

function parseMiniMax(body) {
  if (body && body.base_resp && body.base_resp.status_code != null && num(body.base_resp.status_code) !== 0) {
    if (num(body.base_resp.status_code) === 2062) throw new Error('MiniMax 暂无生效的 Token Plan（2062）');
    throw new Error('MiniMax 接口拒绝请求');
  }
  const entries = (body && body.model_remains) || (body && body.data && body.data.model_remains);
  if (!Array.isArray(entries)) throw new Error('响应缺少 model_remains');
  const valid = entries.filter((e) => e && typeof e.model_name === 'string');
  const entry = valid.find((e) => e.model_name.toLowerCase() === 'general') ?? (valid.length === 1 ? valid[0] : null);
  if (!entry) throw new Error('无匹配的 MiniMax 额度模型');
  const now = Date.now();
  const five = mmWindow(entry, 'current_interval', 'end_time', 'remains_time', now);
  const weekly = mmWindow(entry, 'current_weekly', 'weekly_end_time', 'weekly_remains_time', now);
  if (!five && !weekly) throw new Error('无可用的额度百分比');
  return { model: entry.model_name, five, weekly };
}

// 重置的具体钟点：今日显示「HH:MM」，跨天显示「M/D HH:MM」
function fmtResetAbsolute(resetMs) {
  const d = new Date(resetMs);
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// ── 会话 token 统计（规则同 glm-statusline v1.1.1 tokens.mjs）──
// 扫 transcript 的 assistant 记录；同一条消息（message.id/uuid）的多条 usage 各字段取最大值去重；
// 主日志跳过 sidechain，subagents/agent-*.jsonl 单独合并；缓存命中率按读取缓存的输入 token 占全部输入的比例计算。
const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const hashId = (s) => crypto.createHash('sha256').update(s).digest('hex');
const validNum = (n) => Number.isSafeInteger(n) && n >= 0;
const fmtTokens = (n) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

function emptyTokenState() {
  return { totals: [0, 0, 0, 0], seen: new Map(), records: 0, samples: [], maxTimestamp: 0 };
}

function consumeUsage(line, token, includeSidechain) {
  let record;
  try { record = JSON.parse(line); } catch (e) { return; }
  if (!record || (record.isSidechain && !includeSidechain)) return;
  const timestamp = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  const previousTime = token.maxTimestamp;
  if (Number.isFinite(timestamp)) token.maxTimestamp = Math.max(timestamp, previousTime);
  if (record.type !== 'assistant' && record.message?.role !== 'assistant') return;
  const usage = record.message?.usage;
  if (!usage || !TOKEN_FIELDS.some((f) => validNum(usage[f])) ||
    TOKEN_FIELDS.some((f) => usage[f] != null && !validNum(usage[f]))) return;
  const values = TOKEN_FIELDS.map((f) => usage[f] ?? 0);
  const identity = record.message?.id || record.uuid;
  const id = identity ? hashId(String(identity)) : null;
  const old = id ? token.seen.get(id) : null;
  const next = values.map((v, i) => Math.max(v, old ? old[i] : 0));
  const totals = token.totals.map((v, i) => v + next[i] - (old ? old[i] : 0));
  if (!totals.every(validNum)) return;
  token.totals = totals;
  if (id) token.seen.set(id, next);
  if (!old) token.records++;
  if (includeSidechain) return;
  const sample = id ? token.samples.find((s) => s.id === id) : null;
  if (sample) sample.tokens = next[1];
  else if (!old && record.message?.id && previousTime > 0 && timestamp > previousTime) {
    token.samples.push({ id, tokens: next[1], ms: timestamp - previousTime });
    if (token.samples.length > 20) token.samples = token.samples.slice(-20);
  }
}

// 返回是否发生截断（文件超过 32MB 只扫尾部，totals 加 ~ 标记）
function scanTokenFile(file, token, includeSidechain) {
  const MAX_BYTES = 32 * 1024 * 1024;
  let truncated = false;
  let data;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return false;
    truncated = stat.size > MAX_BYTES;
    const start = truncated ? stat.size - MAX_BYTES : 0;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      data = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return false;
  }
  if (truncated) data = data.slice(data.indexOf('\n') + 1);
  for (const line of data.split('\n')) {
    if (line !== '') consumeUsage(line, token, includeSidechain);
  }
  return truncated;
}

// 定位当前会话 transcript：工作区路径按 Claude Code 规则变形为 ~/.claude/projects/ 下的目录名，
// 取其中最近修改的 .jsonl（多工作区时取全局最近），并合并其 subagents/agent-*.jsonl
function sessionTokens() {
  const folders = vscode.workspace.workspaceFolders || [];
  let main = null;
  let bestM = 0;
  for (const folder of folders) {
    const munged = folder.uri.fsPath.replace(/[^a-zA-Z0-9]/g, '-');
    const dir = path.join(os.homedir(), '.claude', 'projects', munged);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      try {
        const st = fs.statSync(path.join(dir, e.name));
        if (st.mtimeMs > bestM) {
          bestM = st.mtimeMs;
          main = path.join(dir, e.name);
        }
      } catch (err) { /* 忽略单个文件失败 */ }
    }
  }
  if (!main) return null;
  const token = emptyTokenState();
  let partial = scanTokenFile(main, token, false);
  try {
    const agentDir = path.join(path.dirname(main), path.basename(main, '.jsonl'), 'subagents');
    const agents = fs.readdirSync(agentDir)
      .filter((n) => /^agent-.*\.jsonl$/.test(n))
      .map((n) => path.join(agentDir, n));
    for (const f of agents) {
      if (scanTokenFile(f, token, true)) partial = true;
    }
  } catch (e) { /* 无子代理日志 */ }
  if (!token.records) return null;
  const [input, output, cacheRead, cacheCreation] = token.totals;
  return {
    input, output, cacheRead, cacheCreation,
    total: input + output + cacheRead + cacheCreation,
    samples: token.samples, partial,
  };
}

function generationSpeed(samples, count = 5) {
  const recent = (Array.isArray(samples) ? samples : [])
    .filter((s) => Number.isFinite(s.tokens) && s.tokens > 0 && Number.isFinite(s.ms) && s.ms > 0)
    .slice(-Math.min(20, Math.max(1, Math.floor(count) || 5)));
  if (!recent.length) return null;
  return recent.reduce((n, s) => n + s.tokens, 0) * 1000 / recent.reduce((n, s) => n + s.ms, 0);
}

const profiles = {
  glm: { file: 'settings.json.glm', name: 'GLM', tag: 'GLM', key: 'GLM_API_KEY' },
  minimax: { file: 'settings.minimax', name: 'MiniMax', tag: 'MM', key: 'MINIMAX_API_KEY' },
  deepseek: { file: 'settings.json.deepseek', name: 'DeepSeek', tag: 'DS', key: 'DEEPSEEK_API_KEY' },
};

async function query(selected) {
  const file = profiles[selected]?.file || 'settings.json';
  const env = loadSettingsEnv(file);
  const provider = detectProvider(env.ANTHROPIC_BASE_URL);
  if (!provider || (selected && provider !== selected)) {
    return { provider: selected, error: file + ' 缺失或服务商域名不匹配' };
  }
  const key = env[profiles[provider].key] || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
  if (!key) return { provider, error: file + ' 缺少 API Key' };
  const host = new URL(env.ANTHROPIC_BASE_URL).hostname.toLowerCase();
  const bearer = { Authorization: 'Bearer ' + key };
  const data = {};
  const errors = [];
  async function read(field, url, parse, headers = bearer) {
    try {
      data[field] = parse(await getJson(url, headers));
    } catch (e) {
      if (e.message === 'MiniMax 暂无生效的 Token Plan（2062）') {
        errors.push(e.message);
        return;
      }
      const detail = /^(Key 无效 \(HTTP \d+\)|HTTP \d+|查询超时)$/.test(e.message) ? e.message : '查询失败';
      errors.push((field === 'plan' ? '套餐' : '余额') + detail);
    }
  }
  if (provider === 'glm') {
    const en = /(^|\.)z\.ai$/.test(host);
    await Promise.all([
      read('plan', GLM_PLAN_URL[en ? 'en' : 'cn'], parsePlan, { Authorization: key }),
      !en && read('balance', GLM_BALANCE_URL, parseBalance),
    ]);
  } else if (provider === 'deepseek') {
    await read('balances', DEEPSEEK_BALANCE_URL, parseDeepSeek);
  } else {
    const base = MINIMAX_BASE[/(^|\.)minimax\.io$/.test(host) ? 'en' : 'cn'];
    await read('plan', base + '/v1/token_plan/remains', parseMiniMax);
  }
  return { provider, data, error: errors.join('，') };
}

// VS Code 会按内联图片宽度之和测量悬浮框。所有数据行合成一张图。
function chart(md, rows) {
  if (!rows.length) return;
  const light = [vscode.ColorThemeKind.Light, vscode.ColorThemeKind.HighContrastLight]
    .includes(vscode.window.activeColorTheme.kind);
  const fg = light ? '#18202b' : '#f3f5f8';
  const muted = light ? '#4c5562' : '#c3cad3';
  const track = light ? '#dce2eb' : '#414750';
  const width = 348;
  let total = 0;
  const alt = [];
  const parts = [];
  function label(x, y, value, size, color, bold, anchor = 'start') {
    const safe = String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    parts.push(`<text text-anchor="${anchor}" x="${x}" y="${y}" font-size="${size}" font-weight="${bold ? 700 : 400}" fill="${color}">${safe}</text>`);
  }
  for (const { cells, stats } of rows) {
    const height = stats ? 59 : 116;
    const col = width / cells.length;
    if (total) {
      parts.push(`<path d="M0 ${total + 3}h${width}" stroke="${track}"/>`);
      total += 8;
    }
    parts.push(`<g transform="translate(0 ${total})">`);
    alt.push(...cells.map(c => [c.title, c.value, c.reset].filter(Boolean).join(' ')));
    cells.forEach(({ title, value, reset, pct, account, details }, i) => {
      const x = col * i;
      if (i) parts.push(`<path d="M${x} 6V${height - 6}" stroke="${track}"/>`);
      if (stats) {
        const start = x + (i ? 16 : 3);
        label(start, 20, title, 13, muted, false);
        label(start, 46, value, Math.min(18, (col - 20) / (value.length * 0.59)), fg, true);
        return;
      }
      const left = x + (i ? 16 : 3);
      const w = col - (cells.length === 1 ? 6 : 19);
      if (account) {
        label(left, 25, title, 14, fg, true);
        if (details) {
          for (const [index, [name, amount]] of details.entries()) {
            const y = 56 + index * 34;
            label(left, y, name, 14, muted, false);
            label(left + w, y, amount, Math.min(16, 180 / amount.length), fg, true, 'end');
          }
        } else {
          const level = balanceLevel(account);
          const tint = level === 2 ? (light ? '#c53025' : '#ff7970')
            : level === 1 ? (light ? '#b45309' : '#ffb454') : fg;
          label(left, 73, value, Math.min(32, 245 / value.length), tint, true);
        }
        return;
      }
      const color = pct == null ? muted : pct <= 15 ? (light ? '#c53025' : '#ff7970')
        : pct <= 40 ? (light ? '#b45309' : '#ffb454') : (light ? '#087de5' : '#18abff');
      label(left, 20, title, 14, fg, true);
      label(left, 59, value, 32, pct <= 40 ? color : fg, true);
      const bar = (length, fill) => `<rect x="${left}" y="74" width="${length}" height="7" rx="3.5" fill="${fill}"/>`;
      parts.push(bar(w, track));
      if (pct != null) parts.push(bar(w * pct / 100, color));
      label(left, 104, reset, 13, muted, false);
    });
    parts.push('</g>');
    total += height;
  }
  const height = total;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Segoe UI, Microsoft YaHei, sans-serif">${parts.join('')}</svg>`;
  md.appendMarkdown(`<img src="data:image/svg+xml,${encodeURIComponent(svg)}" width="${width}" height="${height}" alt="${alt.join(' · ')}">\n\n`);
}

function usageCells(t) {
  const input = t ? t.input + t.cacheRead + t.cacheCreation : 0;
  const speed = generationSpeed(t?.samples);
  return [
    { title: '会话用量', value: t ? (t.partial ? '~' : '') + fmtTokens(t.total) : '--' },
    { title: '缓存命中', value: input ? (t.cacheRead * 100 / input).toFixed(2) + '%' : '--' },
    { title: '生成速度', value: speed == null ? '--' : Math.round(speed) + ' tok/s' },
  ];
}

function windows(data) {
  return [['5 小时剩余', data?.plan?.five], ['每周剩余', data?.plan?.weekly]]
    .map(([title, w]) => {
      const pct = w ? Math.round(w.remaining) : null;
      return { title, pct, value: pct == null ? '--' : pct + '%',
        reset: w?.resetMs ? fmtResetAbsolute(w.resetMs) + ' 重置' : '--' };
    });
}

function money(b, amount = b.balance) {
  return amount == null ? '--' : (b.currency === 'CNY' ? '¥' : '$') + amount.toFixed(2);
}

function balanceLevel(b) {
  if (b?.balance == null) return 0;
  if (b.balance <= 0) return 2;
  if (b.currency !== 'CNY') return 0;
  return b.balance < 1 ? 2 : b.balance < 10 ? 1 : 0;
}

function accountCells(account) {
  const details = [['充值', money(account, account.toppedUp ?? null)], ['赠送', money(account, account.granted ?? null)]];
  return [
    { title: '可用余额', value: money(account), account },
    { title: '余额明细', value: details.flat().join(' '), account, details },
  ];
}
function buildTooltip() {
  const md = new vscode.MarkdownString();
  md.isTrusted = { enabledCommands: ['glm-quota.refresh', 'glm-quota.select'] };
  md.supportHtml = true;
  md.supportThemeIcons = true;
  const { provider, data, error } = state;
  const title = provider === 'minimax' ? 'MiniMax Token Plan' : provider === 'deepseek'
    ? 'DeepSeek 账户' : provider === 'glm' ? 'GLM Coding Plan' : '配额';
  const level = data?.plan?.level;
  const suffix = level && /^[a-z0-9 -]{1,16}$/i.test(level) ? ' ' + level.toUpperCase() : '';
  md.appendMarkdown(`**${title}${suffix}**${'　'.repeat(Math.max(2, 24 - Math.round((title.length + suffix.length) * 0.55)))} [$(refresh)](command:glm-quota.refresh "立即刷新")　[$(gear)](command:glm-quota.select "切换查看的服务商")\n\n---\n\n`);
  const rows = [];
  if (provider === 'glm' || provider === 'minimax') rows.push({ cells: windows(data) });
  if (provider === 'deepseek') {
    for (const account of data?.balances ?? [{}]) rows.push({ cells: accountCells(account) });
  }
  rows.push({ stats: true, cells: usageCells(state.tokens) });
  chart(md, rows);
  if (error) md.appendMarkdown('$(warning) ' + error + '\n\n');
  return md;
}

function render() {
  if (!item || !state.updatedAt) return;
  const { provider, data } = state;
  const cells = provider === 'deepseek' || !provider ? [] : windows(data);
  const balance = data?.balances?.[0];
  const values = cells.map(c => c.value).join(' · ') || (balance ? money(balance) : '--');
  const tight = Math.min(...cells.map(c => c.pct ?? Infinity));
  const danger = tight <= 15 || balanceLevel(balance) === 2 || (!balance && tight === Infinity);
  const warn = danger || tight <= 40 || balanceLevel(balance) === 1;
  item.color = warn ? new vscode.ThemeColor(danger ? 'editorError.foreground' : 'editorWarning.foreground') : undefined;
  item.text = `$(${warn ? 'warning' : 'pulse'}) ${profiles[provider]?.tag || '配额'} ${values}`;
  item.tooltip = buildTooltip();
}

let selected = null;
let revision = 0;
async function refresh() {
  const id = ++revision;
  const result = await query(selected);
  if (id !== revision || !item) return;
  let tokens = null;
  try { tokens = sessionTokens(); } catch { /* 工作区日志不可用 */ }
  state = { ...result, updatedAt: Date.now(), tokens };
  out.appendLine(`refresh[${state.provider}]: ${state.error || 'ok'}`);
  render();
}

async function chooseProvider(context) {
  const choices = [{ label: '自动识别 Claude Code 当前服务商', id: null, description: 'settings.json' },
    ...Object.entries(profiles).map(([id, p]) => ({ label: p.name, id, description: p.file,
      detail: id === 'glm' && state.provider === id && state.data?.balance != null
        ? '账户余额 ¥' + state.data.balance.toFixed(2) : undefined }))];
  const next = await vscode.window.showQuickPick(choices.map(c => ({
    ...c, label: (c.id === selected ? '$(check) ' : '') + c.label,
  })), { title: '切换配额视图', placeHolder: '仅改变当前窗口的显示，不修改 Claude Code 配置' });
  if (!next) return;
  selected = next.id;
  await context.workspaceState.update('view', selected);
  item.text = '$(sync~spin) 刷新中';
  item.tooltip = undefined;
  await refresh();
}

function activate(context) {
  selected = context.workspaceState.get('view') || null;
  if (!Object.hasOwn(profiles, selected)) selected = null;
  out = vscode.window.createOutputChannel('GLM Quota');
  item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 950);
  item.name = '配额状态';
  item.command = 'glm-quota.refresh';
  item.text = '$(sync~spin) 配额';
  context.subscriptions.push(item, out,
    vscode.commands.registerCommand('glm-quota.refresh', refresh),
    vscode.commands.registerCommand('glm-quota.select', () => chooseProvider(context)),
    vscode.window.onDidChangeActiveColorTheme(render),
    { dispose: () => clearInterval(timer) });
  item.show();
  refresh();
  timer = setInterval(refresh, REFRESH_MS);
}

function deactivate() {
  clearInterval(timer);
  item = null;
  revision++;
}

module.exports = { activate, deactivate };
