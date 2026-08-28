# Tim's DSH Plugin Collection

这是 `chenyuqing` 维护的 DeepSeek Harness（DSH）自定义插件集合。每个插件独立发布版本，并声明适配的 DSH profile、版本和运行环境。

> 当前集合仍处于早期发布阶段。安装远程控制、删除数据或子进程执行类插件前，请先阅读对应插件的 README，确认安装方式和安全边界后再使用。

## 插件目录

| 插件 | 简介 |
| --- | --- |
| [`tim-remote-web-gateway`](plugins/tim-remote-web-gateway/README.md) | 为本机 DSH Web 提供经认证的 Cloudflare Tunnel 远程访问入口，支持二维码配对和设备管理。 |
| [`tim-session-delete`](plugins/tim-session-delete/README.md) | 为 DSH Web 侧边栏增加受确认保护的「右键 → 删除会话」能力。 |
| [`tim-llm-codex`](plugins/tim-llm-codex/README.md) | 将 DSH 的 LLM 请求委托给本机 Codex CLI，以 Codex 客户端身份访问 OpenAI 兼容端点。 |
| [`tim-llm-claude`](plugins/tim-llm-claude/README.md) | 将 DSH 的 LLM 请求委托给本机 Claude Code CLI，以隔离参数运行流式委托任务，支持端点或本地登录两种鉴权。 |
| [`tim-input-history`](plugins/tim-input-history/README.md) | 为 DSH Web 对话框补上终端级输入历史：↑/↓ 召回已发送的输入，含菜单/IME/多行光标守卫。 |

各插件的安装方式、使用流程、兼容性、测试方法和安全说明都写在对应插件目录的 README 中。

## MIT许可
仓库由 `@chenyuqing` 创建和维护；仓库级文档采用 MIT。
