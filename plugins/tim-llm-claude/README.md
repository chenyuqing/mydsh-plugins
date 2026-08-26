# tim-llm-claude

`tim-llm-claude` 把 DeepSeek Harness（DSH）的 LLM 请求委托给本机 Claude Code CLI。DSH 负责维护 provider、端点、credential 引用、模型目录和推理档位配置；适配器会以隔离参数启动 `claude -p --output-format stream-json --verbose`（默认附加 `--setting-sources ''`、`--strict-mcp-config`、`--no-session-persistence`、`--tools ''`），不依赖任何 Claude 用户配置文档。

这个包的 Cordis 插件 ID 和设置命名空间仍是 `llm-claude`，这样能直接接入 DSH Models 页面的 Claude 配置体验；对外安装名使用 `tim-llm-claude`，避免与官方作用域包混淆。

## 兼容性

| 项目 | 值 |
| --- | --- |
| 插件包名 | `tim-llm-claude` |
| 当前版本 | `0.1.0` |
| DSH profile | `headless`, `web` |
| 最低 DSH 版本 | `0.1.1-rc.2` |
| 已验证 DSH 版本 | `0.1.1-rc.2` |
| Node.js | `^22.19.0 || >=24.0.0` |
| 已验证平台 | macOS Apple Silicon（测试套件与类型检查验证） |
| 源码兼容目标 | macOS x64/Apple Silicon, Linux x64/arm64, Windows x64 |

机器可读版本位于 [`package.json`](package.json) 的 `dsh.compatibility` 字段；集合级目录见仓库根部的 `plugin-collection.json`。

## 前置条件

- 安装本机 Claude Code CLI；插件默认调用 `PATH` 中的 `claude`。
- 两种鉴权方式二选一：
  - **端点模式**：provider 配置 Anthropic 兼容 `baseURL`，并把 API key 存入 DSH Credentials，在配置里用 `apiKeyEnv` 引用。key 只以 `ANTHROPIC_AUTH_TOKEN`、端点只以 `ANTHROPIC_BASE_URL` 注入受管子进程环境变量，不会出现在命令行参数或 settings 中。
  - **本地登录模式**：`baseURL` 与 `apiKeyEnv` 都省略时，由 CLI 自身的登录态鉴权；此时通常把 `isolateUserConfig` 设为 `false`，让用户自己的 Claude 设置生效。

## 安装

从 GitHub 安装当前主线：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-llm-claude'
```

也可以装到 headless profile：

```bash
dsh plugin --profile headless add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-llm-claude'
```

固定到 `v0.1.0`：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#tim-llm-claude-v0.1.0&path:plugins/tim-llm-claude'
```

npm 发布后可使用：

```bash
dsh plugin --profile web add tim-llm-claude
```

安装或更新后必须重启对应 Profile。

## 冲突处理

同一个 DSH Profile 只能挂载一份 Claude LLM 适配器。如果你曾把早期的 `llm-claude` 直接集成进 `@deepseek-ai/dsh-base`，先在 Profile 的 `cordis.patch.yml` 中禁用旧行，或改用已移除该内置行的 DSH 构建：

```yaml
- id: llm-claude
  disabled: true
```

## 使用方式

### Web Models 页面

1. 重启 DSH Web。
2. 进入 **Models / 模型设置**。
3. 选择或新增 Claude provider。
4. 填写 Anthropic 兼容 `baseURL`、模型目录和 reasoning efforts；需要鉴权时保存 credential 引用。
5. 在会话模型选择器中切换到该 Claude provider/model。

`reasoningEfforts` 的默认全集是 `low`, `medium`, `high`, `xhigh`, `max`；新建模型的默认档位是 `high`。档位字符串只按配置目录校验，端点不支持的级别会在派发时报 CLI 自己的参数错误。

### settings.yaml 示例

```yaml
llm-claude:
  providers:
    my-relay:
      displayName: My Relay
      apiKeyEnv: MY_RELAY_API_KEY
      baseURL: https://gateway.example.com
      models:
        - id: claude-sonnet-4-5
          contextWindow: 200000
          reasoningEfforts: [low, medium, high, xhigh, max]
          defaultReasoningEffort: high
        - id: my-wide-model
          contextWindow: 1000000
          context1m: true
```

每个 provider 会注册为一个独立路由；删除某个 provider 后其动态路由撤销，但默认 `claude` 目录项仍保留给 UI 新建 provider 使用。settings.yaml 支持热重载，改动无需重启。

`betas` 字段以一个 `--betas` 列表透传给 CLI，是部分端点对超出标准窗口请求要求的 opt-in。id 以 `claude` 开头的模型自动携带 1M 上下文 beta（`context-1m-2025-08-07`）；其他 id 可通过模型行的 `context1m` 开关（即 Models 页面的「1M 上下文」开关）强制开启。

## 行为与安全边界

- 请求不是由插件直接发 HTTP（模型发现探测除外）；插件启动受管理的 Claude Code CLI 子进程树。
- 会话被投影为 stdin 上的一条委托任务（`[system]`、`[conversation context]`、`[current task]`）；历史推理不进入提示词，工具调用与结果渲染为纯文本上下文行。
- CLI 自己完成一轮对话后，thinking 与最终回答作为推理/文本块流回会话日志；API 失败以 `<synthetic>` 助手消息到达，适配器将其转换为终止错误而非回答。
- token 用量从终端 result 事件映射到 harness 的独占缓存约定。
- 默认隔离参数下，子进程不读取用户 Claude profile、MCP 配置，也不持久化会话。
- `toolsMode: 'default'` 会放行 CLI 内建工具，但委托契约仍要求一条最终回答；CLI 在自己回合内的工具使用不会成为 DSH 工具调用。
- 模型声明为纯文本输入：附件图片在派发前被共享运行时策略投影为文本占位行。
- 模型发现探测 `GET {baseURL}/v1/models`，同时以 `x-api-key` 和 Bearer 头发送 key 并附带固定的 `anthropic-version`；在其他路径列出模型的网关需要手工维护模型目录。
- 空闲超时默认 5 分钟；进程终止宽限默认 3 秒。调用方取消或空闲超时会终止整棵子进程树。

常用 provider 字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `binary` | `claude` | 可执行文件名或绝对路径。 |
| `cwd` | 当前进程工作目录 | CLI 子进程工作区。 |
| `baseURL` | 无 | Anthropic 兼容端点；与 `apiKeyEnv` 都省略时进入本地登录模式。 |
| `apiKeyEnv` | 无 | DSH Credentials 引用，注入为 `ANTHROPIC_AUTH_TOKEN`。 |
| `isolateUserConfig` | `true` | 不读取用户 Claude 设置文档。 |
| `toolsMode` | `none` | 是否放行 CLI 内建工具（`none` / `default`）。 |
| `allowedTools` / `disallowedTools` | 无 | 内建工具的允许/拒绝清单。 |
| `permissionMode` | 无 | CLI 的 `--permission-mode`。 |
| `betas` | 无 | 以 `--betas` 透传的 beta 列表。 |
| `includeReasoning` | `true` | 是否回流 thinking 内容块。 |
| `streamIdleTimeoutMs` | `300000` | 无 stream-json 事件的失败时限。 |
| `disposeGraceMs` | `3000` | 终止子进程前的优雅等待。 |

## 开发与测试

```bash
pnpm install
pnpm test
pnpm run verify
```

测试覆盖 dormant/configurable route 注册、effort 目录校验、Claude argv 构造（含隔离参数、`--betas` 与 1M 上下文 beta）、credential 注入边界、本地登录模式、流式事件投影和取消路径。
