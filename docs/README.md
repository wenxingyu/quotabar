# QuotaBar 实机截图与开发说明

上排是 VS Code 状态栏，下排是悬浮卡片。点击卡片可查看大图。截图来自空白窗口，未读取会话日志，因此三项会话统计均显示 `--`。

| GLM / Z.AI | MiniMax | DeepSeek |
| :---: | :---: | :---: |
| <img src="screenshots/glm-status.png" width="112" alt="GLM 状态栏，5 小时剩余 93%，每周剩余 57%"> | <img src="screenshots/minimax-status.png" width="112" alt="MiniMax 状态栏，5 小时剩余 97%，每周剩余 91%"> | <img src="screenshots/deepseek-status.png" width="112" alt="DeepSeek 状态栏，显示可用余额"> |
| [<img src="screenshots/glm.png" width="272" alt="GLM Coding Plan 的配额、重置时刻和倒计时">](screenshots/glm.png) | [<img src="screenshots/minimax.png" width="272" alt="MiniMax Token Plan 的配额、重置时刻和倒计时">](screenshots/minimax.png) | [<img src="screenshots/deepseek.png" width="272" alt="DeepSeek 账户的可用余额、充值余额和赠送余额">](screenshots/deepseek.png) |

## 本地开发

在项目根目录运行以下命令。扩展只使用 VS Code API 和 Node.js 内置模块，离线测试使用模拟数据，无需真实密钥。

```sh
npm test
code --new-window --extensionDevelopmentPath=. .
```

[extension.js](../extension.js) 包含配置读取、接口解析、会话统计和界面渲染。[extension.test.js](../extension.test.js) 包含离线测试。

## 生成安装包

使用 Node.js 24 和 npm，在项目根目录执行 `npm run package`。脚本先运行测试，再调用固定版本的 `@vscode/vsce` 生成 `quotabar-<版本号>.vsix`。首次运行可能需要联网下载打包工具。此命令不会上传扩展。

根目录的 [README](../README.md) 同时用于市场详情页。截图链接指向公开仓库的固定提交。更新截图时请同步更新 README 中的链接，并检查图片可以匿名访问。
