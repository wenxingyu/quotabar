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
      parsePlan, parseMiniMax, parseDeepSeek,
      queryMock(env, fn, name) { loadSettingsEnv = () => env; getJson = fn; return query(name); },
      draw(provider, data, tokens) {
        state = { provider, data, tokens, updatedAt: Date.now() };
        item = {};
        render();
        return item;
      }
    })`, {
    require: id => id === 'vscode' ? vscode : require(id),
    module: {}, URL,
  });
}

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
    assert.equal(item.text, '$(pulse) GLM 47% · 59%');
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

test('域名不匹配或未知时不发送请求', async () => {
  const f = fixture();
  let calls = 0;
  for (const name of ['minimax', 'glm', null]) {
    const env = { ANTHROPIC_BASE_URL: name ? 'https://api.deepseek.com' : 'https://example.org', ANTHROPIC_AUTH_TOKEN: 'test' };
    assert.ok((await f.queryMock(env, () => calls++, name)).error);
  }
  assert.equal(calls, 0);
});

test('GLM 隐藏页脚，额度和会话共用一张图', () => {
  const item = fixture().draw('glm', { plan: { five: { remaining: 100 }, weekly: { remaining: 59 } }, balance: 0 },
    { total: 100, input: 45, cacheRead: 50, cacheCreation: 5, samples: [] });
  assert.equal(item.tooltip.value.match(/<img /g).length, 1);
  assert.doesNotMatch(item.tooltip.value, /余额|跟随|秒刷新/);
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
  for (const [n, icon] of [[0.99,'warning'], [1,'warning'], [9.99,'warning'], [10,'pulse']]) {
    const balances = f.parseDeepSeek({ balance_infos: [{ currency: 'CNY', total_balance: n, topped_up_balance: n, granted_balance: '0' }] });
    const item = f.draw('deepseek', { balances });
    assert.equal(item.text, '$(' + icon + ') DS ¥' + n.toFixed(2));
    assert.ok(item.tooltip.value.includes('充值 ¥' + n.toFixed(2) + ' 赠送 ¥0.00'));
    assert.doesNotMatch(item.tooltip.value, /%3Crect|每周剩余/);
  }
  assert.match(f.draw('deepseek', {}).tooltip.value, /可用余额 -- · 余额明细 充值 -- 赠送 --/);
  assert.match(f.draw('deepseek', { balances: [{ currency: 'USD', balance: 5 }] }).tooltip.value, /可用余额 \$5.00 · 余额明细 充值 -- 赠送 --/);
});
