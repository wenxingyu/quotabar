const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(kind = 2, locale = 'zh-cn', showBalance = false) {
  const bundle = ['zh-cn', 'zh-tw'].includes(locale) ? require('./l10n/bundle.l10n.' + locale + '.json') : {};
  const vscode = {
    l10n: {
      t(key, ...args) {
        return (bundle[key] ?? key).replace(/\{(\d+)\}/g, (_, n) => args[n]);
      },
    },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrastLight: 4 },
    window: { activeColorTheme: { kind } },
    workspace: {
      workspaceFolders: [],
      getConfiguration() { return { get: () => showBalance }; },
      onDidChangeConfiguration(fn) { this.configurationChanged = fn; },
    },
    ThemeColor: class {
      constructor(id) { this.id = id; }
    },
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
      deactivate, vscode, toggleDetails, toggleBalance, refresh, resetPin,
      changeBalanceSetting(value) {
        updateMockSetting(value);
        vscode.workspace.configurationChanged({ affectsConfiguration: key => key === 'quotabar.deepseek.showBalance' });
      },
      mockResult(result) {
        query = async () => result;
        sessionTokens = () => null;
        out = { appendLine() {} };
      },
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
    module: {}, process: { env: {} }, __dirname, URL, setInterval, clearInterval, setTimeout, clearTimeout,
    updateMockSetting(value) { showBalance = value; },
  });
}

test('QuotaBar 的刷新命令、状态栏、输出频道与扩展清单一致', async (t) => {
  const manifest = require('./package.json');
  const { vscode, activateMock, deactivate } = fixture();
  const item = { show() {} };
  let outputName;
  const commands = new Map();
  Object.assign(vscode.window, {
    createOutputChannel(name) { outputName = name; return { appendLine() {} }; },
    createStatusBarItem() { return item; },
    onDidChangeActiveColorTheme() {},
    onDidChangeActiveTextEditor() {},
    onDidChangeTextEditorSelection() {},
    onDidChangeWindowState(fn) { this.windowChanged = fn; },
  });
  vscode.commands = { registerCommand(id, fn) { commands.set(id, fn); } };
  vscode.StatusBarAlignment = { Right: 2 };
  t.after(deactivate);
  activateMock({ subscriptions: [] });
  await commands.get('quotabar.refresh')();
  assert.equal(`${manifest.publisher}.${manifest.name}`, 'wenxingyu.quotabar');
  assert.equal(outputName, 'QuotaBar');
  assert.equal(item.name, manifest.displayName);
  for (const { command } of manifest.contributes.commands) assert.ok(commands.has(command));
  assert.equal(item.command, 'quotabar.toggleDetails');
  assert.deepEqual([...item.tooltip.isTrusted.enabledCommands], ['quotabar.refresh']);
  assert.ok(item.tooltip.value.includes('href="command:quotabar.refresh"'));
  for (const provider of ['glm', 'minimax', 'deepseek']) {
    assert.ok(manifest.contributes.icons[`quotabar-${provider}`]);
  }
});

test('运行时和清单的简繁翻译完整，保留所有参数', () => {
  const source = fs.readFileSync(require.resolve('./extension.js'), 'utf8');
  const keys = [...new Set([...source.matchAll(/\btr\('([^']+)'/g)].map(m => m[1]))].sort();
  const placeholders = text => (text.match(/\{\d+\}/g) || []).sort();
  for (const locale of ['zh-cn', 'zh-tw']) {
    const bundle = require('./l10n/bundle.l10n.' + locale + '.json');
    assert.deepEqual(Object.keys(bundle).sort(), keys);
    for (const key of keys) {
      assert.ok(bundle[key].trim());
      assert.deepEqual(placeholders(bundle[key]), placeholders(key));
    }
    const manifest = require('./package.nls.' + locale + '.json');
    assert.deepEqual(Object.keys(manifest).sort(), Object.keys(require('./package.nls.json')).sort());
  }
});

test('英文、简繁中文和英文回退均保留脱敏、倒计时与安全的错误提示', async () => {
  for (const [locale, status, title, reset, error] of [
    ['en', 'Low', 'Balance status', 'Reset 09:00', 'Request failed'],
    ['zh-cn', '偏低', '余额状态', '09:00 重置', '查询失败'],
    ['zh-tw', '偏低', '餘額狀態', '09:00 重設', '查詢失敗'],
    ['fr', 'Low', 'Balance status', 'Reset 09:00', 'Request failed'],
  ]) {
    const f = fixture(2, locale);
    const item = f.draw('deepseek', { balances: [{ currency: 'CNY', balance: 7.35 }] });
    assert.equal(item.text, '$(quotabar-deepseek) DS ' + status);
    assert.equal(item.color.id, 'editorWarning.foreground');
    assert.ok(chartSvg(item).includes(title));
    assert.doesNotMatch(item.tooltip.value + chartSvg(item), /7\.35/);
    const now = new Date(2026, 11, 23, 8).getTime();
    assert.equal(f.fmtReset(now + 3600000, now), reset + ' (1h0m)');
    const config = { ANTHROPIC_BASE_URL: 'https://api.deepseek.com' };
    assert.ok(f.resolveAccount(config, {}).error.includes('DEEPSEEK_API_KEY'));
    const result = await f.queryMock({ ...config, DEEPSEEK_API_KEY: 'mock' }, () => { throw Error('secret'); });
    assert.ok(result.error.includes(error));
    assert.doesNotMatch(result.error, /secret/);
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
  assert.equal(item.text, '$(quotabar-minimax) MM -- · 12%');
  assert.equal(item.color.id, 'editorError.foreground');
  assert.match(item.tooltip.value, /5 小时剩余 -- --/);
  assert.throws(() => f.parseMiniMax({ base_resp: { status_code: 2062 } }), /2062/);
});

test('DeepSeek 零余额', () => {
  const f = fixture();
  const balances = f.parseDeepSeek({ balance_infos: [{ currency: 'CNY', total_balance: '0' }] });
  const item = f.draw('deepseek', { balances });
  assert.equal(item.text, '$(quotabar-deepseek) DS 不足');
  assert.equal(item.color.id, 'editorError.foreground');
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
    assert.match(header, /<svg x="3" y="4.5" width="[^"]+" height="17" viewBox="[^"]+"><image href="data:image\/png;base64,[^"]+"/);
    assert.match(header, /<text x="(?:27|34)" y="18" font-size="13" font-weight="700"/);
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
    assert.ok(balance.includes(`font-weight="700" fill="${warning}">不足</text>`));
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
  for (const [n, color] of [[0.99, 'editorError.foreground'], [1, 'editorWarning.foreground'],
    [9.99, 'editorWarning.foreground'], [10, undefined]]) {
    const balances = f.parseDeepSeek({ balance_infos: [{ currency: 'CNY', total_balance: n, topped_up_balance: n, granted_balance: '0' }] });
    const item = f.draw('deepseek', { balances });
    assert.equal(item.text, '$(quotabar-deepseek) DS ' + (n < 1 ? '不足' : n < 10 ? '偏低' : '正常'));
    assert.equal(item.color?.id, color);
    assert.ok(item.tooltip.value.includes('充值 •••• 赠送 ••••'));
    assert.doesNotMatch(item.tooltip.value, /%3Crect|每周剩余/);
  }
  assert.match(f.draw('deepseek', {}).tooltip.value, /余额状态 -- · 余额明细 充值 -- 赠送 --/);
  assert.match(f.draw('deepseek', { balances: [{ currency: 'USD', balance: 5 }] }).tooltip.value, /余额状态 正常 · 余额明细 充值 -- 赠送 --/);
});

test('GLM 剩余 40% 时保留 Z 图标并使用预警色', () => {
  const f = fixture();
  const item = f.draw('glm', { plan: { five: { remaining: 52 }, weekly: { remaining: 40 } } });
  assert.equal(item.text, '$(quotabar-glm) GLM 52% · 40%');
  assert.equal(item.color.id, 'editorWarning.foreground');
});

test('连续点击原位固定、关闭、重新打开，保留同一张卡片', async () => {
  const f = fixture();
  const calls = [];
  f.vscode.commands = { executeCommand(id) { if (id !== 'setContext') calls.push(id); } };
  const item = f.draw('minimax', { plan: { five: { remaining: 99 }, weekly: { remaining: 89 } } });
  const original = item.tooltip;
  await f.toggleDetails();
  assert.deepEqual(calls, ['workbench.action.showHover']);
  await f.toggleDetails();
  assert.equal(calls.length, 1);
  await f.toggleDetails();
  assert.equal(calls.length, 2);
  assert.equal(item.tooltip, original);
  f.resetPin();
  await f.toggleDetails();
  assert.equal(calls.length, 3);
});

test('Esc 清除固定状态，下一次点击直接打开，未固定时不接管 Esc', async t => {
  const f = fixture();
  const commands = new Map();
  const calls = [];
  f.vscode.commands = {
    registerCommand(id, fn) { commands.set(id, fn); },
    executeCommand(...args) { calls.push(args); },
  };
  Object.assign(f.vscode.window, {
    createOutputChannel() { return { appendLine() {} }; },
    createStatusBarItem() { return { show() {} }; },
    onDidChangeActiveColorTheme() {}, onDidChangeActiveTextEditor() {},
    onDidChangeTextEditorSelection() {}, onDidChangeWindowState() {},
  });
  f.vscode.StatusBarAlignment = { Right: 2 };
  f.mockResult({ provider: null });
  f.activateMock({ subscriptions: [] });
  t.after(f.deactivate);
  const binding = require('./package.json').contributes.keybindings.find(b => b.key === 'escape');
  assert.match(binding.when, /quotabar\.pinned \|\| quotabar\.balanceRevealed\) && !editorFocus && !inputFocus/);
  const click = commands.get('quotabar.toggleDetails');
  await click();
  await commands.get(binding.command)();
  await click();
  assert.deepEqual(calls, [
    ['workbench.action.showHover'], ['setContext', 'quotabar.pinned', true],
    ['setContext', 'quotabar.pinned', false],
    ['workbench.action.showHover'], ['setContext', 'quotabar.pinned', true],
  ]);
});

test('DeepSeek 关闭默认金额时，眼睛临时在状态栏和卡片显示金额，关闭、失焦和刷新后重新隐藏', async t => {
  const f = fixture();
  t.after(f.deactivate);
  let windowChanged;
  Object.assign(f.vscode.window, {
    createOutputChannel() { return { appendLine() {} }; },
    createStatusBarItem() { return { show() {} }; },
    onDidChangeActiveColorTheme() {},
    onDidChangeActiveTextEditor() {},
    onDidChangeTextEditorSelection() {},
    onDidChangeWindowState(fn) { windowChanged = fn; },
  });
  f.vscode.commands = { registerCommand() {} };
  f.vscode.StatusBarAlignment = { Right: 2 };
  f.mockResult({ provider: null });
  f.activateMock({ subscriptions: [] });
  await new Promise(resolve => setImmediate(resolve));
  const balances = [{ currency: 'CNY', balance: 123.45, toppedUp: 111.11, granted: 12.34 },
    { currency: 'USD', balance: 67.89 }];
  const item = f.draw('deepseek', { balances });
  const amounts = /123\.45|111\.11|12\.34|67\.89/;
  assert.equal(item.text, '$(quotabar-deepseek) DS 正常');
  assert.doesNotMatch(item.text + item.tooltip.value + chartSvg(item) + item.accessibilityInformation.label, amounts);
  assert.match(item.tooltip.value, /command:quotabar\.showBalance/);
  assert.deepEqual([...item.tooltip.isTrusted.enabledCommands], ['quotabar.refresh', 'quotabar.showBalance']);
  f.vscode.commands.executeCommand = () => {};
  await f.toggleDetails();
  f.toggleBalance();
  assert.match(chartSvg(item), /¥123\.45/);
  assert.match(chartSvg(item), /¥111\.11/);
  assert.match(chartSvg(item), /¥12\.34/);
  assert.match(chartSvg(item), /\$67\.89/);
  assert.match(item.tooltip.value, /隐藏余额/);
  assert.equal(item.text, '$(quotabar-deepseek) DS ¥123.45');
  assert.match(item.accessibilityInformation.label, /¥123\.45/);
  f.toggleBalance();
  assert.equal(item.text, '$(quotabar-deepseek) DS 正常');
  assert.doesNotMatch(item.text + item.tooltip.value + chartSvg(item) + item.accessibilityInformation.label, amounts);
  f.toggleBalance();
  assert.equal(item.text, '$(quotabar-deepseek) DS ¥123.45');
  windowChanged({ focused: false });
  assert.equal(item.text, '$(quotabar-deepseek) DS 正常');
  assert.doesNotMatch(item.text + item.tooltip.value + chartSvg(item) + item.accessibilityInformation.label, amounts);
  f.toggleBalance();
  assert.equal(item.text, '$(quotabar-deepseek) DS ¥123.45');
  f.resetPin();
  assert.equal(item.text, '$(quotabar-deepseek) DS 正常');
  assert.doesNotMatch(item.text + item.tooltip.value + chartSvg(item) + item.accessibilityInformation.label, amounts);
  f.toggleBalance();
  assert.equal(item.text, '$(quotabar-deepseek) DS ¥123.45');
  f.mockResult({ provider: 'deepseek', data: { balances } });
  await f.refresh();
  assert.equal(item.text, '$(quotabar-deepseek) DS 正常');
  assert.doesNotMatch(item.text + item.tooltip.value + chartSvg(item) + item.accessibilityInformation.label, amounts);
  f.mockResult({ provider: 'glm', data: { plan: { five: { remaining: 87 } } } });
  await f.refresh();
  assert.deepEqual([...item.tooltip.isTrusted.enabledCommands], ['quotabar.refresh']);
  const original = item.tooltip;
  f.toggleBalance();
  assert.equal(item.tooltip, original);
});

test('默认在状态栏和卡片显示 DeepSeek 金额，设置与眼睛切换立即同步', async t => {
  const setting = require('./package.json').contributes.configuration.properties['quotabar.deepseek.showBalance'];
  assert.equal(setting.default, true);
  const f = fixture(2, 'zh-cn', setting.default);
  t.after(f.deactivate);
  Object.assign(f.vscode.window, {
    createOutputChannel() { return { appendLine() {} }; },
    createStatusBarItem() { return { show() {} }; },
    onDidChangeActiveColorTheme() {}, onDidChangeActiveTextEditor() {},
    onDidChangeTextEditorSelection() {}, onDidChangeWindowState() {},
  });
  f.vscode.commands = { registerCommand() {}, executeCommand() {} };
  f.vscode.StatusBarAlignment = { Right: 2 };
  f.mockResult({ provider: null });
  f.activateMock({ subscriptions: [] });
  await new Promise(resolve => setImmediate(resolve));
  const data = { balances: [{ currency: 'CNY', balance: 123.45, toppedUp: 111.11, granted: 12.34 }] };
  const item = f.draw('deepseek', data);
  assert.match(chartSvg(item), /¥123\.45/);
  assert.match(chartSvg(item), /¥111\.11/);
  assert.match(chartSvg(item), /¥12\.34/);
  assert.equal(item.text, '$(quotabar-deepseek) DS ¥123.45');
  assert.match(item.accessibilityInformation.label, /¥123\.45/);
  f.toggleBalance();
  assert.equal(item.text, '$(quotabar-deepseek) DS 正常');
  assert.doesNotMatch(item.text + item.accessibilityInformation.label + chartSvg(item), /123\.45|111\.11|12\.34/);
  f.toggleBalance();
  assert.equal(item.text, '$(quotabar-deepseek) DS ¥123.45');
  assert.match(chartSvg(item), /¥123\.45/);
  f.changeBalanceSetting(false);
  assert.equal(item.text, '$(quotabar-deepseek) DS 正常');
  assert.doesNotMatch(item.text + item.accessibilityInformation.label + chartSvg(item), /123\.45|111\.11|12\.34/);
  f.toggleBalance();
  assert.equal(item.text, '$(quotabar-deepseek) DS ¥123.45');
  assert.match(item.accessibilityInformation.label, /¥123\.45/);
  assert.match(chartSvg(item), /¥123\.45/);
  f.changeBalanceSetting(true);
  assert.equal(item.text, '$(quotabar-deepseek) DS ¥123.45');
  assert.match(chartSvg(item), /¥123\.45/);
});
