# QuotaBar

在 VS Code 右下角看一眼，便能知道套餐还剩多少、账户余额是否够用。将鼠标移到状态栏上，还能查看额度重置时间和当前工作区最近一次 Claude Code 会话的用量。

| GLM / Z.AI | MiniMax | DeepSeek |
| :---: | :---: | :---: |
| <img src="https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/glm-status.png" width="112" alt="GLM 状态栏，5 小时剩余 93%，每周剩余 57%"> | <img src="https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/minimax-status.png" width="112" alt="MiniMax 状态栏，5 小时剩余 97%，每周剩余 91%"> | <img src="https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/deepseek-status.png" width="112" alt="DeepSeek 状态栏，显示可用余额"> |
| [<img src="https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/glm.png" width="272" alt="GLM Coding Plan 的配额、重置时刻和倒计时">](https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/glm.png) | [<img src="https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/minimax.png" width="272" alt="MiniMax Token Plan 的配额、重置时刻和倒计时">](https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/minimax.png) | [<img src="https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/deepseek.png" width="272" alt="DeepSeek 账户的可用余额、充值余额和赠送余额">](https://raw.githubusercontent.com/wenxingyu/quotabar/12a1ab930dd725d124ea30f47b6dac5ea467f634/docs/screenshots/deepseek.png) |

- **GLM 和 MiniMax** 的两个百分比从左到右分别表示 **5 小时剩余**和**每周剩余**。GLM 国内站用户还可以将鼠标移到卡片标题上查看余额。
- **DeepSeek** 默认在状态栏显示可用余额，在卡片中显示可用、充值和赠送金额。在 VS Code 设置中搜索 `quotabar.deepseek.showBalance` 可关闭默认显示；关闭后状态栏只显示余额状态，卡片隐藏金额。点击卡片内的眼睛可临时在状态栏和卡片中查看金额，10 秒后、窗口失焦或刷新时自动隐藏。开启默认显示时，也可点眼睛随时隐藏或重新显示金额。
- **会话统计** 来自当前工作区的 Claude Code 日志。截图中的空白窗口没有会话数据，因此这三项显示 `--`。

## 安装

需要 VS Code 1.75 或更高版本。在扩展面板搜索 `@id:wenxingyu.quotabar`，确认发布者为 **WenXingyu**，点击「安装」。也可以在终端执行以下命令。

```sh
code --install-extension wenxingyu.quotabar
```

如果已有 VSIX 文件，在扩展面板右上角选择「…」→「从 VSIX 安装…」，选择文件即可。

## 快速上手

QuotaBar 跟随 VS Code 的显示语言，支持简体中文、繁体中文和英文，其他语言默认使用英文。要切换语言，请在命令面板运行 `Configure Display Language`，按提示重启 VS Code。

如果 Claude Code 已配置下表中的服务商，通常可以直接使用。悬停状态栏可预览，单击将同一张卡片固定在状态栏上方，再次单击或按 Esc 关闭。也可以在命令面板执行 `QuotaBar: 立即刷新配额`。

QuotaBar 通过 `ANTHROPIC_BASE_URL` 识别当前服务商。它优先读取 VS Code 扩展进程的环境变量，未设置时再读取 `~/.claude/settings.json` 的 `env` 对象。Windows 默认路径为 `%USERPROFILE%\.claude\settings.json`。

| 服务商 | 支持的主机名 | 专用密钥 |
| --- | --- | --- |
| GLM | `bigmodel.cn`、`z.ai` 及其子域名 | `GLM_API_KEY` |
| MiniMax | `minimaxi.com`、`minimax.cn`、`minimax.chat`、`minimax.io` 及其子域名 | `MINIMAX_API_KEY` |
| DeepSeek | `api.deepseek.com` | `DEEPSEEK_API_KEY` |

以 DeepSeek 为例，配置文件中需要有如下字段。如果已有配置，请合并到现有的 `env` 对象中，保留其他设置。示例中的密钥仅为占位符。

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.deepseek.com/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "YOUR_DEEPSEEK_API_KEY"
  }
}
```

如果设置了 `CLAUDE_CONFIG_DIR`，QuotaBar 会从该目录读取配置和会话日志。仅在终端中传给 Claude Code 的 `--settings` 参数不会自动同步到 VS Code。

## 刷新与预警

- VS Code 启动完成后立即查询，此后每 60 秒刷新一次。点击卡片中的刷新图标可立即查询。
- 套餐按两个窗口中较低的剩余比例预警，剩余不超过 40% 时提醒，不超过 15% 时标红。人民币余额低于 ¥10 时提醒，低于 ¥1 时标红。
- 重置时间按本地时区显示。例如 `12:21 重置 (1h40m)` 表示还需等待 1 小时 40 分钟。不足一分钟显示 `(<1m)`。

## Claude Code 会话统计

QuotaBar 从当前工作区对应的 `~/.claude/projects/` 目录中读取最近修改的主会话 JSONL 文件，并合并该会话的子代理日志。打开多个工作区文件夹时，取其中最新的会话。

| 指标 | 计算方法 |
| --- | --- |
| 会话用量 | 按消息 ID 去重后，合计普通输入、输出、缓存读取和缓存写入的 token 数 |
| 缓存命中 | 缓存读取量 ÷（普通输入量 + 缓存读取量 + 缓存写入量） |
| 生成速度 | 用最近最多 5 条有效主会话样本的输出量和日志时间差估算，单位为 tok/s |

单个日志超过 32 MiB 时只读取尾部，用 `~` 标记近似用量。切换账户后，会话统计仍来自当前工作区，可能包含其他服务商的用量。它不能用于核对某个账户的账单。

## 隐私与网络请求

- **密钥**仅用于向识别出的服务商发起 HTTPS 查询。QuotaBar 优先使用上表中的专用密钥，也支持 `ANTHROPIC_AUTH_TOKEN` 和 `ANTHROPIC_API_KEY`。它不会写入 Claude Code 配置、另存密钥或在输出频道打印密钥。
- **会话日志**在运行扩展的机器上处理。QuotaBar 不上传会话内容、项目代码或用量统计，也不收集遥测数据。
- **请求地址**由下表固定。`ANTHROPIC_BASE_URL` 只用于识别服务商和站点。地址无法识别或缺少密钥时跳过查询。

| 服务商 | 查询地址 |
| --- | --- |
| GLM 国内站 | `open.bigmodel.cn/api/monitor/usage/quota/limit` 和 `bigmodel.cn/api/biz/account/query-customer-account-report` |
| Z.AI | `api.z.ai/api/monitor/usage/quota/limit` |
| MiniMax | `www.minimaxi.com/v1/token_plan/remains` 或 `www.minimax.io/v1/token_plan/remains` |
| DeepSeek | `api.deepseek.com/user/balance` |

## 常见问题

- **状态栏显示 `--`**：悬停查看原因。检查 VS Code 启动时继承的环境变量、`settings.json` 的 JSON 格式、`env` 中的地址和密钥。
- **有余额但下方三项为空**：账户查询与本地日志统计相互独立。打开运行过 Claude Code 的项目，确认最近会话含有用量记录。缺少有效时间样本时，生成速度仍会显示 `--`。
- **查看刷新记录**：打开 VS Code 的“输出”面板，在下拉列表选择 `QuotaBar`。反馈问题时请勿附上密钥或完整会话日志。

## 反馈与许可

欢迎在 [GitHub Issues](https://github.com/wenxingyu/quotabar/issues) 反馈问题。请先遮盖截图中的账户信息和密钥。

QuotaBar 采用 [MIT 许可证](https://github.com/wenxingyu/quotabar/blob/main/LICENSE)。状态栏字形来自 [Lobe Icons](https://github.com/lobehub/lobe-icons)，随包附有其 MIT 许可和图标来源说明。QuotaBar 是独立开发的扩展，各服务商品牌标识归相应权利人所有。
