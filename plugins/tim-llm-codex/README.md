# tim-llm-codex

`tim-llm-codex` 把 DeepSeek Harness（DSH）的 LLM 请求委托给本机 Codex CLI。DSH 负责维护 provider、模型和推理档位配置；适配器会启动 `codex exec --json`，让请求以 Codex CLI 的客户端身份访问你配置的 OpenAI 兼容端点。

这个包的 Cordis 插件 ID 和设置命名空间仍是 `llm-codex`，这样能直接接入 DSH Models 页面的现有 Codex 配置体验；对外安装名使用 `tim-llm-codex`，避免与官方作用域包混淆。

## 兼容性

| 项目 | 值 |
| --- | --- |
| 插件包名 | `tim-llm-codex` |
| 当前版本 | `0.3.0` |
| DSH profile | `headless`, `web` |
| 最低 DSH 版本 | `0.1.1-rc.2` |
| 已验证 DSH 版本 | `0.1.1-rc.2` |
| Node.js | `^22.19.0 || >=24.0.0` |
| 已验证平台 | macOS Apple Silicon（隔离 Profile 启动验证） |
| 源码兼容目标 | macOS x64/Apple Silicon, Linux x64/arm64, Windows x64 |

机器可读版本位于 [`package.json`](package.json) 的 `dsh.compatibility` 字段；集合级目录见仓库根部的 `plugin-collection.json`。

## 前置条件

- 安装并登录/授权本机 Codex CLI；插件默认调用 `PATH` 中的 `codex`。
- 如果 provider 使用 API key，请把它保存到 DSH Credentials，并在 provider 配置里用 `apiKeyEnv` 引用。
- API key 只会注入 Codex 子进程环境变量，不会出现在命令行参数或 settings 中。

## 安装

从 GitHub 安装当前主线：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-llm-codex'
```

也可以装到 headless profile：

```bash
dsh plugin --profile headless add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-llm-codex'
```

固定到 `v0.3.0`：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#tim-llm-codex-v0.3.0&path:plugins/tim-llm-codex'
```

npm 发布后可使用：

```bash
dsh plugin --profile web add tim-llm-codex
```

安装或更新后必须重启对应 Profile。

## 冲突处理

同一个 DSH Profile 只能挂载一份 Codex LLM 适配器。如果你曾把早期的 `llm-codex` 直接集成进 `@deepseek-ai/dsh-base`，先在 Profile 的 `cordis.patch.yml` 中禁用旧行，或改用已移除该内置行的 DSH 构建：

```yaml
- id: llm-codex
  disabled: true
```

官方 `subagent-codex` 是另一类能力：它注册子代理委托后端，不是本插件的 LLM provider；两者不冲突。

## 使用方式

### Web Models 页面

1. 重启 DSH Web。
2. 进入 **Models / 模型设置**。
3. 选择或新增 Codex provider。
4. 填写 OpenAI 兼容 `baseURL`、模型、上下文长度和 reasoning efforts。
5. 需要鉴权时保存 credential 引用。
6. 在会话模型选择器中切换到该 Codex provider/model。

`reasoningEfforts` 的默认全集是 `none`, `low`, `medium`, `high`, `xhigh`, `max`；新建模型的默认档位是 `high`。provider 可以按模型收窄列表，但默认档位必须在列表中。

模型行的 `context1m` 开关（即 Models 页面的「1M 上下文」开关）声明该端点接受按更大窗口计的请求：勾选后适配器会以 `-c model_context_window=1000000` 启动 Codex，让 Codex 自身的上限处理与端点的 opt-in 保持一致；未勾选时不声明任何窗口覆盖。

**网关兼容性（0.3.0 起）**：Codex CLI 0.147+ 默认会在请求里携带两个非 `function` 类型的工具——多代理 `namespace` 工具和原生 `web_search` 工具。只接受纯 function 工具的严格 OpenAI 兼容中转（报错形如 `tools[5] must be a function tool`）会直接拒绝请求。因此插件默认以 `features.multi_agent=false` 和 `web_search="disabled"` 启动 Codex；如果你的端点是官方 OpenAI 或支持原生 Responses 工具的网关，把 provider 的 `webSearch: true` / `multiAgent: true` 打开即可恢复。

### settings.yaml 示例

```yaml
llm-codex:
  providers:
    my-relay:
      displayName: My Relay
      apiKeyEnv: MY_RELAY_API_KEY
      baseURL: https://gateway.example.com/v1
      wireApi: responses
      models:
        - id: your-model-id
          contextWindow: 400000
          reasoningEfforts: [none, low, medium, high, xhigh, max]
          defaultReasoningEffort: high
        - id: wide-context-model
          contextWindow: 1000000
          context1m: true
          reasoningEfforts: [medium, high, xhigh]
          defaultReasoningEffort: high
```

每个 provider 会注册为一个独立路由；清空对应 settings 区块后，动态路由会撤销，但默认 `codex` 目录项仍保留给 UI 新建 provider 使用。

## 行为与安全边界

- 请求不是由插件直接发 HTTP；插件启动受管理的 `codex exec --json` 子进程。
- Codex 子进程在自己的工作区内可以执行它自己的工具循环，权限由 `approval` 和 `sandbox` 配置约束。
- 默认 `approval: approve-for-me`、`sandbox: workspace-write`、`ignoreUserConfig: true`、`ephemeral: true`。
- 不要把 `full-access` 用于不信任的任务或工作区。
- 空闲超时默认 5 分钟；进程终止宽限默认 3 秒。
- 调用方取消或空闲超时会终止整棵子进程树。

常用 provider 字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `binary` | `codex` | 可执行文件名或绝对路径。 |
| `cwd` | 当前进程工作目录 | Codex 子进程工作区。 |
| `approval` | `approve-for-me` | Codex 审批模式。 |
| `sandbox` | `workspace-write` | Codex 沙箱模式。 |
| `ignoreUserConfig` | `true` | 不读取用户 Codex profile。 |
| `webSearch` | `false` | 是否放行 Responses 原生 `web_search` 工具。 |
| `multiAgent` | `false` | 是否放行 Codex 多代理 `namespace` 工具。 |
| `streamIdleTimeoutMs` | `300000` | 无 JSONL 事件的失败时限。 |
| `disposeGraceMs` | `3000` | 终止子进程前的优雅等待。 |

## 开发与测试

```bash
pnpm install
pnpm test
pnpm run verify
```

测试覆盖 dormant/configurable route 注册、reasoning effort 解析、Codex argv 构造（含按模型声明 1M 上下文窗口与非 function 工具开关）、credential 注入边界、图片暂存清理和无附件服务时的拒绝路径。

设计过程另见公众号文章[《我给 DeepSeek Harness 接了个 Codex CLI 适配器，踩了一晚上的坑》](https://mp.weixin.qq.com/s/E96afSuasBKn9Zxba7ez4w)。
