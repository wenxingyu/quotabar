// QuotaBar 按进程环境或 settings.json 的 ANTHROPIC_BASE_URL 自动识别服务商，
// 60s 轮询，悬停显示双栏配额明细卡片。接口与解析逻辑同 ~/.claude/glm-statusline/*.mjs。
const vscode = require('vscode');
const tr = (message, ...args) => vscode.l10n.t(message, ...args);
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { displayName, version } = require('./package.json');

const REFRESH_COMMAND = 'quotabar.refresh';
const DETAILS_COMMAND = 'quotabar.toggleDetails';
const BALANCE_COMMAND = 'quotabar.showBalance';
const SHOW_BALANCE_SETTING = 'quotabar.deepseek.showBalance';
const REFRESH_MS = 60 * 1000;
const BALANCE_REVEAL_MS = 10 * 1000;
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
let balanceRevealTimer;
let balanceHidden = false;
let pinned = false;
let timer = null;
let out = null;

// ── 设置读取与服务商识别（同 glm-statusline 的 detectProvider）──
function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function loadSettingsEnv() {
  try {
    const p = path.join(claudeDir(), 'settings.json');
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))?.env ?? {};
  } catch (e) {
    return {};
  }
}

const providers = {
  glm: { tag: 'GLM', key: 'GLM_API_KEY' },
  minimax: { tag: 'MM', key: 'MINIMAX_API_KEY' },
  deepseek: { tag: 'DS', key: 'DEEPSEEK_API_KEY' },
};

// 与 glm-statusline 的 auto 模式一致，服务商和站点共同确定通用密钥能否复用。
function detectEndpoint(base) {
  let url;
  try { url = new URL(base); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  const matches = domain => host === domain || host.endsWith('.' + domain);
  if (host === 'api.deepseek.com') return { provider: 'deepseek' };
  if (matches('minimax.io')) return { provider: 'minimax', platform: 'en' };
  if (['minimaxi.com', 'minimax.cn', 'minimax.chat'].some(matches)) return { provider: 'minimax', platform: 'cn' };
  if (matches('z.ai')) return { provider: 'glm', platform: 'en' };
  if (matches('bigmodel.cn')) return { provider: 'glm', platform: 'cn' };
  return null;
}

function resolveAccount(settings, current) {
  const base = current.ANTHROPIC_BASE_URL ?? settings.ANTHROPIC_BASE_URL;
  const endpoint = detectEndpoint(base);
  if (!endpoint) return { provider: null, error: tr('Unrecognized ANTHROPIC_BASE_URL. Query skipped.') };
  const dedicated = providers[endpoint.provider].key;
  const explicit = current[dedicated] || settings[dedicated];
  if (explicit) return { ...endpoint, key: explicit };

  const names = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];
  const saved = names.map(name => settings[name]);
  const override = names.map(name => current[name]).find(value => value && !saved.includes(value));
  if (override) return { ...endpoint, key: override };
  const key = names.map(name => current[name] ?? settings[name]).find(Boolean);
  if (!key) return { ...endpoint, error: tr('No {0} or shared API key found', dedicated) };
  // glm-statusline 兼容只有通用密钥的旧版国内 GLM 配置。
  const original = settings.ANTHROPIC_BASE_URL ? detectEndpoint(settings.ANTHROPIC_BASE_URL)
    : { provider: 'glm', platform: 'cn' };
  if (original?.provider !== endpoint.provider || original.platform !== endpoint.platform) {
    return { ...endpoint, error: tr('The shared API key does not match this provider or region. Query skipped.') };
  }
  return { ...endpoint, key };
}

// ── 请求 ──
// 只有扩展自身生成的错误可以显示，避免输出服务商原始响应或凭据。
class QueryError extends Error {}

function getJson(url, headers) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { Accept: 'application/json', 'User-Agent': `${displayName}/${version}`, ...headers },
      timeout: TIMEOUT_MS,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) {
          reject(new QueryError(tr('API key rejected (HTTP {0})', res.statusCode)));
        } else if (res.statusCode >= 300) {
          reject(new QueryError(`HTTP ${res.statusCode}`));
        } else {
          try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('响应解析失败')); }
        }
      });
    });
    req.on('timeout', () => req.destroy(new QueryError(tr('Request timed out'))));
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
    if (num(body.base_resp.status_code) === 2062) throw new QueryError(tr('No active MiniMax Token Plan (2062)'));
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
function fmtResetAbsolute(resetMs, nowMs) {
  const d = new Date(resetMs);
  const now = new Date(nowMs);
  const p = (n) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// 与 glm-statusline 的 fmtCountdown 保持一致，过期后只保留重置时刻。
function fmtReset(resetMs, nowMs) {
  if (!resetMs || !Number.isFinite(new Date(resetMs).getTime())) return '--';
  const absolute = tr('Reset {0}', fmtResetAbsolute(resetMs, nowMs));
  const seconds = Math.round((resetMs - nowMs) / 1000);
  if (seconds <= 0) return absolute;
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds % 86400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const countdown = days ? `${days}d${hours}h` : hours ? `${hours}h${minutes}m`
    : minutes ? `${minutes}m` : '<1m';
  return `${absolute} (${countdown})`;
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
    const dir = path.join(claudeDir(), 'projects', munged);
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

async function query() {
  const { provider, platform, key, error } = resolveAccount(loadSettingsEnv(), process.env);
  if (error) return { provider, error };
  const bearer = { Authorization: 'Bearer ' + key };
  const data = {};
  const errors = [];
  async function read(field, url, parse, headers = bearer) {
    try {
      data[field] = parse(await getJson(url, headers));
    } catch (e) {
      const detail = e instanceof QueryError ? e.message : tr('Request failed');
      errors.push(field === 'plan' ? tr('Plan: {0}', detail) : tr('Balance: {0}', detail));
    }
  }
  if (provider === 'glm') {
    const en = platform === 'en';
    await Promise.all([
      read('plan', GLM_PLAN_URL[platform], parsePlan, { Authorization: key }),
      !en && read('balance', GLM_BALANCE_URL, parseBalance),
    ]);
  } else if (provider === 'deepseek') {
    await read('balances', DEEPSEEK_BALANCE_URL, parseDeepSeek);
  } else {
    const base = MINIMAX_BASE[platform];
    await read('plan', base + '/v1/token_plan/remains', parseMiniMax);
  }
  return { provider, data, error: errors.join(' · ') };
}

const CARD_WIDTH = 348;

function escapeText(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function svgImage(width, height, body, alt, attrs = '') {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Segoe UI, Microsoft YaHei, sans-serif">${body}</svg>`;
  return `<img src="data:image/svg+xml,${encodeURIComponent(svg)}" width="${width}" height="${height}" alt="${escapeText(alt)}"${attrs}>`;
}

// VS Code 会按内联图片宽度之和测量悬浮框。所有数据行合成一张图。
function chart(md, rows, light, fg) {
  if (!rows.length) return;
  const muted = light ? '#4c5562' : '#c3cad3';
  const placeholder = light ? '#697480' : '#929ca8';
  const divider = light ? '#dce2eb' : '#383d44';
  const track = light ? '#dce2eb' : '#414750';
  const width = CARD_WIDTH;
  // 标题行下方留 4px。所有横线共用 1px 描边，落在像素中心以免边缘模糊。
  const horizontalRule = y => `<path d="M0 ${y + 0.5}h${width}" stroke="${divider}" stroke-width="1"/>`;
  const ruleOffset = 3;
  let total = 1;
  const alt = [];
  const parts = [];
  function label(x, y, value, size, color, bold, anchor = 'start') {
    if (value === '--') {
      color = placeholder;
      bold = false;
    }
    const safe = escapeText(value);
    parts.push(`<text text-anchor="${anchor}" x="${x}" y="${y}" font-size="${size}" font-weight="${bold ? 700 : 400}" fill="${color}">${safe}</text>`);
  }
  for (const [index, { cells, stats, paddingTop = 0 }] of rows.entries()) {
    const height = stats ? 59 : 116;
    const col = width / cells.length;
    const ruleY = index === 0 ? 4 : total + ruleOffset;
    parts.push(horizontalRule(ruleY));
    if (index > 0) total += 8;
    total += paddingTop;
    parts.push(`<g transform="translate(0 ${total})">`);
    alt.push(...cells.map(c => [c.title, c.value, c.reset].filter(Boolean).join(' ')));
    cells.forEach(({ title, value, reset, pct, account, details }, i) => {
      const x = col * i;
      if (i) {
        // 余额行的上边界与文字原点不同。按上下横线的内缘各留 9px。
        const gap = 9;
        const top = account ? ruleY + 1 - total + gap : 6;
        const bottom = account ? height + ruleOffset - gap : height - 6;
        parts.push(`<path d="M${x} ${top}V${bottom}" stroke="${track}"/>`);
      }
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
      label(left, 104, reset, 12, muted, false);
    });
    parts.push('</g>');
    total += height;
  }
  md.appendMarkdown(`<div>${svgImage(width, total, parts.join(''), alt.join(' · '))}</div>\n\n`);
}

function usageCells(t) {
  const input = t ? t.input + t.cacheRead + t.cacheCreation : 0;
  const speed = generationSpeed(t?.samples);
  return [
    { title: tr('Session tokens'), value: t ? (t.partial ? '~' : '') + fmtTokens(t.total) : '--' },
    { title: tr('Cache hit rate'), value: input ? (t.cacheRead * 100 / input).toFixed(2) + '%' : '--' },
    { title: tr('Speed'), value: speed == null ? '--' : Math.round(speed) + ' tok/s' },
  ];
}

function windows(data, nowMs = Date.now()) {
  return [[tr('5h remaining'), data?.plan?.five], [tr('Weekly remaining'), data?.plan?.weekly]]
    .map(([title, w]) => {
      const pct = w ? Math.round(w.remaining) : null;
      return { title, pct, value: pct == null ? '--' : pct + '%',
        reset: fmtReset(w?.resetMs, nowMs) };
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

function balanceStatus(account) {
  if (account?.balance == null) return '--';
  return [tr('OK'), tr('Low'), tr('Critical')][balanceLevel(account)];
}

function accountCells(account, reveal = false) {
  const amount = value => value == null ? '--' : reveal ? money(account, value) : '••••';
  const details = [[tr('Paid'), amount(account.toppedUp)], [tr('Bonus'), amount(account.granted)]];
  return [
    { title: reveal ? tr('Available balance') : tr('Balance status'), value: reveal ? money(account) : balanceStatus(account), account },
    { title: tr('Breakdown'), value: details.flat().join(' '), account, details },
  ];
}
const brandImages = new Map();
// PNG 的透明留白不同。标题图标按可见图形的高度对齐。
const brandBounds = {
  glm: { size: 90, bounds: '3 3 84 84', width: 17 },
  minimax: { size: 32, bounds: '0 0 32 32', width: 17 },
  deepseek: { size: 225, bounds: '0 31 224 165', width: 17 * 224 / 165 },
};
function headerImage(provider, title, balance, fg) {
  const brand = Object.hasOwn(brandBounds, provider) ? brandBounds[provider] : undefined;
  if (brand && !brandImages.has(provider)) {
    const file = path.join(__dirname, 'assets', provider + '.png');
    const content = fs.readFileSync(file).toString('base64');
    brandImages.set(provider, content);
  }
  // 图标和大写字母以 y=13 为中心，Segoe UI 13px 粗体的大写字母高约 10px。
  const icon = brand ? `<svg x="3" y="4.5" width="${brand.width}" height="17" viewBox="${brand.bounds}"><image href="data:image/png;base64,${brandImages.get(provider)}" width="${brand.size}" height="${brand.size}"/></svg>` : '';
  const text = `<text x="${brand ? Math.ceil(brand.width) + 10 : 3}" y="18" font-size="13" font-weight="700" fill="${fg}">${escapeText(title)}</text>`;
  const hint = balance == null ? '' : ` title="${escapeText(tr('Account balance'))} ¥${balance.toFixed(2)}"`;
  return svgImage(CARD_WIDTH - 20, 25, icon + text, title, ' align="absmiddle"' + hint);
}

function accountTitle() {
  const { provider, data } = state;
  const title = provider === 'minimax' ? 'MiniMax Token Plan' : provider === 'deepseek'
    ? tr('DeepSeek account') : provider === 'glm' ? 'GLM Coding Plan' : tr('Quota');
  const level = data?.plan?.level;
  return title + (level && /^[a-z0-9 -]{1,16}$/i.test(level) ? ' ' + level.toUpperCase() : '');
}

function buildTooltip(cells) {
  const md = new vscode.MarkdownString();
  md.isTrusted = { enabledCommands: [REFRESH_COMMAND] };
  md.supportHtml = true;
  md.supportThemeIcons = true;
  const { provider, data, error } = state;
  const light = [vscode.ColorThemeKind.Light, vscode.ColorThemeKind.HighContrastLight]
    .includes(vscode.window.activeColorTheme.kind);
  const fg = light ? '#18202b' : '#f3f5f8';
  // 两行使用 div 消除 Markdown 段距，标题下的分隔线由图表统一绘制。
  const header = headerImage(provider, accountTitle(), data?.balance, fg);
  md.appendMarkdown(`<div>${header} <a href="command:${REFRESH_COMMAND}" title="${escapeText(tr('Refresh now'))}">$(refresh)</a></div>\n`);
  const rows = [];
  const showBalance = provider === 'deepseek' && balanceAmountsVisible();
  if (provider === 'glm' || provider === 'minimax') rows.push({ cells, paddingTop: 6 });
  if (provider === 'deepseek') {
    for (const account of data?.balances ?? [{}]) {
      rows.push({ cells: accountCells(account, showBalance) });
    }
  }
  rows.push({ stats: true, cells: usageCells(state.tokens) });
  chart(md, rows, light, fg);
  if (provider === 'deepseek' && data?.balances?.length) {
    md.isTrusted.enabledCommands.push(BALANCE_COMMAND);
    const control = showBalance ? '$(eye-closed) ' + tr('Hide balance') : '$(eye) ' + tr('Show balance');
    md.appendMarkdown(`[${control}](command:${BALANCE_COMMAND})\n\n`);
  }
  if (error) md.appendMarkdown('$(warning) ' + error + '\n\n');
  return md;
}

// VS Code 在指针按下时收起原有卡片。只在需要固定时对当前聚焦的状态栏项调用 showHover。
async function toggleDetails() {
  hideBalance();
  if (pinned) {
    return resetPin();
  }
  pinned = true;
  try {
    await vscode.commands.executeCommand('workbench.action.showHover');
    if (pinned) await vscode.commands.executeCommand('setContext', 'quotabar.pinned', true);
  } catch {
    resetPin();
  }
}

function showBalanceByDefault() {
  return vscode.workspace.getConfiguration().get(SHOW_BALANCE_SETTING, true);
}

// 设置和眼睛按钮共用同一份可见性，让状态栏与卡片同步显示或隐藏金额。
function balanceAmountsVisible() {
  return balanceRevealTimer !== undefined || (showBalanceByDefault() && !balanceHidden);
}

function toggleBalance() {
  if (!item || state.provider !== 'deepseek' || !state.data?.balances?.length) return;
  if (showBalanceByDefault()) {
    balanceHidden = !balanceHidden;
    render();
    return;
  }
  if (balanceRevealTimer !== undefined) return hideBalance();
  // VS Code 不提供悬停结束事件。限时显示可避免金额一直留在下一次悬停中。
  balanceRevealTimer = setTimeout(hideBalance, BALANCE_REVEAL_MS);
  void vscode.commands.executeCommand('setContext', 'quotabar.balanceRevealed', true);
  render();
}

function clearBalanceReveal() {
  if (balanceRevealTimer === undefined) return;
  clearTimeout(balanceRevealTimer);
  balanceRevealTimer = undefined;
  void vscode.commands.executeCommand('setContext', 'quotabar.balanceRevealed', false);
}

function hideBalance() {
  if (balanceRevealTimer === undefined) return;
  clearBalanceReveal();
  render();
}

function resetPin() {
  hideBalance();
  if (!pinned) return;
  pinned = false;
  return vscode.commands.executeCommand('setContext', 'quotabar.pinned', false);
}

function render() {
  if (!item) return;
  if (!state.updatedAt) return;
  const { provider, data } = state;
  const cells = provider === 'deepseek' || !provider ? [] : windows(data);
  const balance = data?.balances?.[0];
  const showBalance = provider === 'deepseek' && balanceAmountsVisible();
  const values = cells.map(c => c.value).join(' · ') ||
    (showBalance && balance ? money(balance) : balanceStatus(balance));
  const tight = Math.min(...cells.map(c => c.pct ?? Infinity));
  const danger = tight <= 15 || balanceLevel(balance) === 2 || (!balance && tight === Infinity);
  const warn = danger || tight <= 40 || balanceLevel(balance) === 1;
  item.color = warn ? new vscode.ThemeColor(danger ? 'editorError.foreground' : 'editorWarning.foreground') : undefined;
  const icon = Object.hasOwn(providers, provider) ? 'quotabar-' + provider : 'warning';
  item.text = `$(${icon}) ${providers[provider]?.tag || tr('Quota')} ${values}`;
  item.accessibilityInformation = { label: accountTitle() + ' ' + values, role: 'button' };
  item.tooltip = buildTooltip(cells);
}

let revision = 0;
async function refresh() {
  const id = ++revision;
  const result = await query();
  if (id !== revision || !item) return;
  let tokens = null;
  try { tokens = sessionTokens(); } catch { /* 工作区日志不可用 */ }
  state = { ...result, updatedAt: Date.now(), tokens };
  // 刷新可能更换账号，不能把显示授权带到新数据。
  clearBalanceReveal();
  out.appendLine(`refresh[${state.provider}]: ${state.error || 'ok'}`);
  render();
}

function activate(context) {
  out = vscode.window.createOutputChannel(displayName);
  item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 950);
  item.name = displayName;
  item.command = DETAILS_COMMAND;
  item.text = '$(sync~spin) ' + tr('Quota');
  item.tooltip = tr('Loading…');
  context.subscriptions.push(item, out,
    vscode.commands.registerCommand(REFRESH_COMMAND, () => { resetPin(); return refresh(); }),
    vscode.commands.registerCommand(DETAILS_COMMAND, toggleDetails),
    vscode.commands.registerCommand('quotabar.dismiss', resetPin),
    vscode.commands.registerCommand(BALANCE_COMMAND, toggleBalance),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration(SHOW_BALANCE_SETTING)) return;
      clearBalanceReveal();
      balanceHidden = false;
      render();
    }),
    vscode.window.onDidChangeActiveColorTheme(render),
    vscode.window.onDidChangeActiveTextEditor(resetPin),
    vscode.window.onDidChangeTextEditorSelection(resetPin),
    vscode.window.onDidChangeWindowState(({ focused }) => { if (!focused) resetPin(); }),
    { dispose: () => { clearInterval(timer); clearBalanceReveal(); } });
  item.show();
  refresh();
  timer = setInterval(refresh, REFRESH_MS);
}

function deactivate() {
  clearInterval(timer);
  item = null;
  resetPin();
  balanceHidden = false;
  revision++;
}

module.exports = { activate, deactivate };
