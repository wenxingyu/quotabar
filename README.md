# GLM Quota

在 VS Code 右下角查看 GLM、MiniMax 套餐余量或 DeepSeek 账户余额。鼠标悬停可查看明细和当前工作区最近一次 Claude Code 会话的用量。

[下载 v0.2.4 安装包](https://github.com/wenxingyu/vscode-glm-statusbar/releases/download/v0.2.4/glm-quota-statusbar-0.2.4.vsix) · [查看所有版本](https://github.com/wenxingyu/vscode-glm-statusbar/releases)

| 服务商 | 状态栏示例 | 悬浮卡片 |
| --- | --- | --- |
| GLM / Z.AI | `GLM 47% · 59%` | 5 小时、每周剩余比例和重置时间。国内站余额可在齿轮菜单查看 |
| MiniMax | `MM 82% · 65%` | 5 小时、每周剩余比例和重置时间 |
| DeepSeek | `DS ¥128.56` | 可用余额、充值余额和赠送余额 |

两项百分比从左到右依次是 **5 小时剩余**和**每周剩余**。缺少数据时显示 `--`，实际用完的额度显示 `0%`。

## 安装

需要 VS Code 1.75 或更高版本。安装 VSIX 无需单独安装 Node.js 或 npm。

1. 从上方链接下载 `glm-quota-statusbar-0.2.4.vsix`。私有仓库需要先登录有访问权限的 GitHub 账号。
2. 在 VS Code 打开扩展面板，点击右上角的 **…**，选择 **从 VSIX 安装…**（Install from VSIX…），选中下载的文件。
3. 如果 VS Code 提示重启扩展，点击 **Restart Extensions**。右下角出现配额或余额即表示查询成功。

也可以在安装包所在目录执行以下命令。

```sh
code --install-extension ./glm-quota-statusbar-0.2.4.vsix
```

## 配置与使用

已在 Claude Code 中配置下列服务商的用户，通常只需点击状态栏刷新。插件默认读取用户主目录下的 `~/.claude/settings.json`，Windows 上对应 `%USERPROFILE%\.claude\settings.json`。

以 DeepSeek 为例，配置文件中需要有如下字段。如果已有配置，请合并到现有的 `env` 对象中，保留其他设置。示例中的密钥仅为占位符。

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.deepseek.com/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "YOUR_DEEPSEEK_API_KEY"
  }
}
```

**只想查看另一家的额度？** 在 `~/.claude/` 下按下表保存独立配置，结构与上例相同。点击悬浮卡片右上角的齿轮，选择要查看的服务商。仅需准备实际使用的文件。

| 菜单选项 | 文件名 | 基础地址的主机名示例 | 优先读取的密钥字段 |
| --- | --- | --- | --- |
| 自动识别 Claude Code 当前服务商 | `settings.json` | 由 `env.ANTHROPIC_BASE_URL` 决定 | 按服务商选择 |
| GLM | `settings.json.glm` | `open.bigmodel.cn`、`api.z.ai` | `GLM_API_KEY` |
| MiniMax | `settings.minimax` | `api.minimax.cn`、`api.minimax.io` | `MINIMAX_API_KEY` |
| DeepSeek | `settings.json.deepseek` | `api.deepseek.com` | `DEEPSEEK_API_KEY` |

插件会记住当前工作区的选择。切换视图只改变插件查询的账户，不会改写 Claude Code 配置或切换模型。选择“自动识别 Claude Code 当前服务商”即可恢复默认行为。

- **刷新**：单击状态栏或卡片上的刷新图标，也可以在命令面板执行 `GLM: 立即刷新配额`。
- **切换**：在命令面板执行 `GLM: 切换配额视图`，与点击齿轮效果相同。
- **预警**：套餐按剩余较少的窗口判断，≤ 40% 提醒，≤ 15% 标红。人民币余额低于 ¥10 提醒，低于 ¥1 标红。

## 工作原理

### 账户数据

VS Code 启动完成后，插件立即查询一次，此后每 60 秒刷新。每轮只读取选中配置的 `env`。优先使用表中的专用密钥，其次依次尝试 `ANTHROPIC_AUTH_TOKEN` 和 `ANTHROPIC_API_KEY`。无法识别主机名或文件与所选服务商不匹配时，插件会停止本次网络查询。

基础地址用于识别服务商和站点。插件通过 HTTPS 请求代码中指定的查询接口，单次请求超时设置为 8 秒。

| 服务商 | 接口 | 处理方式 |
| --- | --- | --- |
| GLM / Z.AI | `/api/monitor/usage/quota/limit` | 用 100% 减去已用比例，按窗口分类。国内站另查 `bigmodel.cn` 的账户余额 |
| MiniMax | `/v1/token_plan/remains` | 优先选择 `general`，读取接口提供的剩余百分比 |
| DeepSeek | `/user/balance` | 读取总余额、充值和赠送金额，保留两位小数 |

### 会话统计

插件在本地查找当前工作区对应的 `~/.claude/projects/` 目录，选择最近修改的主会话 JSONL 文件，并合并该会话的子代理日志。多个工作区文件夹共用一张卡片，取其中最新的会话。日志内容不会随额度查询上传。

| 指标 | 计算方法 |
| --- | --- |
| 会话用量 | 按消息 ID 去重后，合计普通输入、输出、缓存读取和缓存写入的 token 数 |
| 缓存命中 | 缓存读取量 ÷（普通输入量 + 缓存读取量 + 缓存写入量） |
| 生成速度 | 用最近最多 5 条有效主会话样本的输出量和日志时间差估算，单位为 tok/s |

单个日志超过 32 MiB 时只读取尾部，用 `~` 标记近似用量。切换账户后，会话统计仍来自当前工作区，可能包含其他服务商的用量。它不能用于核对某个账户的账单。

## 常见问题

- **状态栏显示 `--`**：悬停查看原因。检查文件名、JSON 格式、`env` 中的地址和密钥。MiniMax 独立文件名是 `settings.minimax`。
- **有余额但下方三项为空**：账户查询与本地日志统计相互独立。打开运行过 Claude Code 的项目，确认最近会话含有用量记录。缺少有效时间样本时，生成速度仍会显示 `--`。
- **查看刷新记录**：打开 VS Code 的“输出”面板，在下拉列表选择 `GLM Quota`。反馈问题时请勿附上密钥或完整会话日志。

## 本地开发

安装 Node.js 18 或更高版本后，在项目根目录运行以下命令。扩展使用 VS Code API 和 Node.js 内置模块，无需安装第三方运行依赖。

```sh
node --test extension.test.js
code --new-window --extensionDevelopmentPath=. .
```

[extension.js](./extension.js) 包含配置读取、接口解析、会话统计和界面渲染。[extension.test.js](./extension.test.js) 使用模拟数据进行离线测试，无需真实密钥。
