const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(kind = 2) {
  const vscode = {
    ColorThemeKind: { Light: 1, Dark: 2, HighContrastLight: 4 },
    window: { activeColorTheme: { kind } },
    ThemeColor: class {},
    MarkdownString: class {
      value = '';
      appendMarkdown(text) { this.value += text; }
    },
  };
  const source = fs.readFileSync(require.resolve('./extension.js'), 'utf8');
  return vm.runInNewContext(source + `
    ({
      activateMock(context) {
        loadSettingsEnv = () => ({});
        activate(context);
      },
      deactivate, vscode,
      parsePlan, parseMiniMax, parseDeepSeek,
      resolveAccount, claudeDir, fmtReset,
      queryMock(env, fn, current = {}) {
        process.env = current;
        loadSettingsEnv = () => env;
        getJson = fn;
        return query();
      },
      draw(provider, data, tokens) {
        state = { provider, data, tokens, updatedAt: Date.now() };
        item = {};
        render();
        return item;
      }
    })`, {
    require: id => id === 'vscode' ? vscode : require(id),
    module: {}, process: { env: {} }, __dirname, URL, setInterval, clearInterval,
  });
}

test('QuotaBar 的刷新命令、状态栏、输出频道与扩展清单一致', async (t) => {
  const manifest = require('./package.json');
  const { vscode, activateMock, deactivate } = fixture();
  const item = { show() {} };
  let outputName, command, refresh;
  Object.assign(vscode.window, {
    createOutputChannel(name) { outputName = name; return { appendLine() {} }; },
    createStatusBarItem() { return item; },
    onDidChangeActiveColorTheme() {},
  });
  vscode.commands = { registerCommand(id, fn) { command = id; refresh = fn; } };
  vscode.workspace = { workspaceFolders: [] };
  vscode.StatusBarAlignment = { Right: 2 };
  t.after(deactivate);
  activateMock({ subscriptions: [] });
  await refresh();
  assert.equal(`${manifest.publisher}.${manifest.name}`, 'wenxingyu.quotabar');
  assert.equal(outputName, 'QuotaBar');
  assert.equal(item.name, manifest.displayName);
  assert.equal(command, manifest.contributes.commands[0].command);
  assert.equal(item.command, command);
  assert.deepEqual([...item.tooltip.isTrusted.enabledCommands], [command]);
  assert.ok(item.tooltip.value.includes(`href="command:${command}"`));
  for (const provider of ['glm', 'minimax', 'deepseek']) {
    assert.ok(manifest.contributes.icons[`quotabar-${provider}`]);
  }
});

function demo(kind) {
  const f = fixture(kind);
  const plan = f.parsePlan({ data: { level: 'MAX', limits: [
    { type: 'TOKENS_LIMIT', unit: 3, percentage: 53, nextResetTime: new Date().setHours(23, 9, 0) },
    { type: 'TOKENS_LIMIT', unit: 6, percentage: 41, nextResetTime: new Date(new Date().getFullYear(), 11, 26, 0, 55).getTime() },
  ] } });
  return f.draw('glm', { plan }, { total: 17800000, input: 487720, cacheRead: 17312280, cacheCreation: 0, samples: [{ tokens: 27, ms: 1000 }] });
}

test('双栏与会话统计跟随主题', () => {
  for (const kind of [1, 2]) {
    const item = demo(kind);
    assert.equal(item.text, '$(quotabar-glm) GLM 47% · 59%');
    const md = decodeURIComponent(item.tooltip.value.replace(/src="data:image\/svg\+xml,([^"]+)"/g, (_, svg) => svg).replace(/%(?![0-9A-Fa-f]{2})/g, '%25'));
    assert.match(md, /27 tok\/s/);
    assert.match(md, /17.8M/);
    assert.ok(md.includes(kind === 1 ? '#18202b' : '#f3f5f8'));
  }
});

test('MiniMax 缺失窗口占位、低额度和接口错误', () => {
  const f = fixture();
  const plan = f.parseMiniMax({ model_remains: [{ model_name: 'general', current_weekly_remaining_percent: 12 }] });
  const item = f.draw('minimax', { plan });
  assert.equal(item.text, '$(warning) MM -- · 12%');
  assert.match(item.tooltip.value, /5 小时剩余 -- --/);
  assert.throws(() => f.parseMiniMax({ base_resp: { status_code: 2062 } }), /2062/);
});

test('DeepSeek 零余额', () => {
  const f = fixture();
  const balances = f.parseDeepSeek({ balance_infos: [{ currency: 'CNY', total_balance: '0' }] });
  assert.equal(f.draw('deepseek', { balances }).text, '$(warning) DS ¥0.00');
});

test('地址无效、服务商或站点变化时不复用旧通用密钥', async () => {
  const f = fixture();
  let calls = 0;
  const saved = { ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn', ANTHROPIC_AUTH_TOKEN: 'saved' };
  for (const base of ['', 'ftp://api.deepseek.com', 'https://bigmodel.cn.example.org',
    'https://api.deepseek.com', 'https://api.z.ai', 'https://api.minimax.io']) {
    const result = await f.queryMock(saved, () => calls++, { ANTHROPIC_BASE_URL: base });
    assert.ok(result.error);
  }
  assert.equal(calls, 0);
});

test('自动识别服务商，优先读取进程中的新凭据和专用密钥', () => {
  const f = fixture();
  const saved = { ANTHROPIC_BASE_URL: 'https://api.minimax.cn', ANTHROPIC_AUTH_TOKEN: 'saved' };
  assert.equal(f.resolveAccount(saved, {}).provider, 'minimax');
  const override = { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'saved', ANTHROPIC_API_KEY: 'new' };
  const account = f.resolveAccount(saved, override);
  assert.equal(account.provider, 'deepseek');
  assert.equal(account.key, 'new');
  assert.equal(f.resolveAccount(saved, { ...override, DEEPSEEK_API_KEY: 'dedicated' }).key, 'dedicated');
  assert.equal(f.resolveAccount({}, {}).provider, null);
  assert.equal(f.resolveAccount({}, { ANTHROPIC_BASE_URL: 'https://api.z.ai' }).platform, 'en');
});

test('每次查询重新检测，不依赖工作区上次选择', async () => {
  const f = fixture();
  const saved = { ANTHROPIC_BASE_URL: 'https://api.deepseek.com', ANTHROPIC_AUTH_TOKEN: 'test' };
  const urls = [];
  const get = url => { urls.push(url); return {}; };
  await f.queryMock(saved, get, { CLAUDE_CONFIG_DIR: 'alt' });
  assert.equal(f.claudeDir(), 'alt');
  saved.ANTHROPIC_BASE_URL = 'https://api.minimax.io';
  await f.queryMock(saved, get);
  assert.deepEqual(urls, ['https://api.deepseek.com/user/balance', 'https://www.minimax.io/v1/token_plan/remains']);
  assert.doesNotMatch(f.draw('deepseek', {}).tooltip.value, /gear|切换/);
});

test('标题和图标共用中线，刷新按钮独立可点击', () => {
  for (const provider of ['glm', 'minimax', 'deepseek']) {
    const md = fixture().draw(provider, { plan: { level: 'max' } }).tooltip.value;
    const header = decodeURIComponent(md.match(/data:image\/svg\+xml,([^"]+)/)[1]);
    assert.match(header, /<svg [^>]*width="328" height="25"/);
    assert.match(header, /<image href="data:image\/png;base64,[^"]+" x="3" y="4" width="18" height="18"/);
    assert.match(header, /<text x="27" y="18" font-size="13" font-weight="700"/);
    assert.doesNotMatch(header, /dominant-baseline/);
    if (provider === 'glm') assert.match(header, />GLM Coding Plan MAX<\/text>/);
    assert.match(md, /^<div><img [^>]+> <a href="command:quotabar\.refresh" title="立即刷新">\$\(refresh\)<\/a><\/div>\n<div><img /);
  }
});

function chartSvg(item) {
  const [, chart] = item.tooltip.value.matchAll(/data:image\/svg\+xml,([^"]+)/g);
  return decodeURIComponent(chart[1]);
}

test('长短重置时间同为 12px，横线等宽同色并保持标题栏高度', () => {
  const now = Date.now();
  const plan = {
    five: { remaining: 99, resetMs: now + 3600000 },
    weekly: { remaining: 58, resetMs: now + 3 * 86400000 },
  };
  for (const kind of [1, 2]) {
    const svg = chartSvg(fixture(kind).draw('glm', { plan }));
    assert.equal(svg.match(/font-size="12"[^>]*>[^<]*重置/g)?.length, 2);
    const rules = [...svg.matchAll(/<path d="M0 ([\d.]+)h348" stroke="([^"]+)" stroke-width="1"/g)];
    // 图表从卡片顶部下方 28px 开始，横线在卡片第 32 和 154 像素处。
    assert.deepEqual(rules.map(rule => rule[1]), ['4.5', '126.5']);
    assert.equal(rules[0][2], rules[1][2]);
  }
});

test('DeepSeek 每行余额的竖线距上下横线均为 9px', () => {
  const balances = [{ currency: 'CNY', balance: 100 }, { currency: 'USD', balance: 0 }];
  for (const data of [{}, { balances: balances.slice(0, 1) }, { balances }]) {
    const svg = chartSvg(fixture().draw('deepseek', data));
    const edges = [...svg.matchAll(/M0 ([\d.]+)h348/g)].map(m => Number(m[1]));
    const lines = [...svg.matchAll(/<g transform="translate\(0 (\d+)\)">.*?<path d="M174 (\d+)V(\d+)"/g)];
    assert.equal(lines.length, data.balances?.length ?? 1);
    lines.forEach(([, origin, start, end], i) => {
      assert.equal(Number(origin) + Number(start) - (edges[i] + 0.5), 9);
      assert.equal(edges[i + 1] - 0.5 - (Number(origin) + Number(end)), 9);
    });
  }
});

test('仅淡化缺失数据，零额度与零余额仍加粗预警', () => {
  for (const kind of [1, 2]) {
    const f = fixture(kind);
    const quota = chartSvg(f.draw('glm', { plan: { five: { remaining: 0 } } }));
    const balance = chartSvg(f.draw('deepseek', { balances: [{ currency: 'CNY', balance: 0 }] }));
    const placeholder = kind === 1 ? '#697480' : '#929ca8';
    const warning = kind === 1 ? '#c53025' : '#ff7970';
    for (const svg of [quota, balance]) {
      const missing = svg.match(/<text [^>]*>--<\/text>/g);
      assert.ok(missing.length >= 5);
      assert.ok(missing.every(tag => tag.includes(`font-weight="400" fill="${placeholder}"`)));
    }
    assert.ok(quota.includes(`font-weight="700" fill="${warning}">0%</text>`));
    assert.ok(balance.includes(`font-weight="700" fill="${warning}">¥0.00</text>`));
  }
});

test('重置时刻和 glm-statusline 倒计时分界', () => {
  const { fmtReset } = fixture();
  const now = new Date(2026, 11, 23, 8, 0).getTime();
  for (const [seconds, expected] of [
    [-60, '07:59 重置'], [0, '08:00 重置'], [59, '08:00 重置 (<1m)'],
    [60, '08:01 重置 (1m)'], [3599, '08:59 重置 (59m)'],
    [3600, '09:00 重置 (1h0m)'], [7920, '10:12 重置 (2h12m)'],
    [86399, '12/24 07:59 重置 (23h59m)'], [86400, '12/24 08:00 重置 (1d0h)'],
    [82 * 3600, '12/26 18:00 重置 (3d10h)'],
  ]) assert.equal(fmtReset(now + seconds * 1000, now), expected);
  for (const value of [null, undefined, Infinity, 1e20]) assert.equal(fmtReset(value, now), '--');
});

test('GLM 和 MiniMax 在图表和替代文字中安全显示不足一分钟的倒计时', () => {
  const f = fixture();
  for (const provider of ['glm', 'minimax']) {
    const plan = { five: { remaining: 99, resetMs: Date.now() + 30000 } };
    const item = f.draw(provider, { plan });
    assert.match(item.tooltip.value, /重置 \(&lt;1m\)/);
    assert.match(chartSvg(item), /重置 \(&lt;1m\)/);
  }
});

test('GLM 隐藏页脚，额度和会话共用一张图', () => {
  const item = fixture().draw('glm', { plan: { five: { remaining: 100 }, weekly: { remaining: 59 } }, balance: 0 },
    { total: 100, input: 45, cacheRead: 50, cacheCreation: 5, samples: [] });
  assert.equal(item.tooltip.value.match(/data:image\/svg/g).length, 2);
  assert.match(item.tooltip.value, /title="账户余额 ¥0\.00"/);
  assert.doesNotMatch(item.tooltip.value.replace(/<img [^>]+>/g, ''), /余额|跟随|秒刷新/);
  assert.match(item.tooltip.value, /缓存命中 50.00% · 生成速度 --/);
  assert.match(item.tooltip.value, /会话用量/);
});

test('缺失数据保留完整双栏和三项统计，0% 仍显示', () => {
  const item = fixture().draw('glm', { plan: { five: { remaining: 0 } } });
  assert.match(item.tooltip.value, /5 小时剩余 0% -- · 每周剩余 -- --/);
  assert.match(item.tooltip.value, /会话用量 -- · 缓存命中 -- · 生成速度 --/);
  assert.doesNotMatch(item.tooltip.value, /NaN|undefined|重置时间未知/);
});

test('DeepSeek 明细、人民币预警阈值和缺失占位', () => {
  const f = fixture();
  for (const [n, icon] of [[0.99,'warning'], [1,'warning'], [9.99,'warning'], [10,'quotabar-deepseek']]) {
    const balances = f.parseDeepSeek({ balance_infos: [{ currency: 'CNY', total_balance: n, topped_up_balance: n, granted_balance: '0' }] });
    const item = f.draw('deepseek', { balances });
    assert.equal(item.text, '$(' + icon + ') DS ¥' + n.toFixed(2));
    assert.ok(item.tooltip.value.includes('充值 ¥' + n.toFixed(2) + ' 赠送 ¥0.00'));
    assert.doesNotMatch(item.tooltip.value, /%3Crect|每周剩余/);
  }
  assert.match(f.draw('deepseek', {}).tooltip.value, /可用余额 -- · 余额明细 充值 -- 赠送 --/);
  assert.match(f.draw('deepseek', { balances: [{ currency: 'USD', balance: 5 }] }).tooltip.value, /可用余额 \$5.00 · 余额明细 充值 -- 赠送 --/);
});
