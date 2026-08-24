# Tim's DSH Plugin Collection

这是 `chenyuqing` 维护的 DeepSeek Harness（DSH）自定义插件集合。每个插件独立发布版本，并声明适配的 DSH profile、版本和运行环境。

> 当前集合仍处于早期发布阶段。安装远程控制或删除数据类插件前，请先阅读对应安全说明，确认理解风险后再开启或使用。

## 插件目录

| 插件 | 版本 | 状态 | DSH Profile | 已验证 DSH | Node.js |
| --- | ---: | --- | --- | --- | --- |
| [`tim-remote-web-gateway`](plugins/tim-remote-web-gateway) | 0.3.0 | 可用 | `web` | `0.1.1-rc.2` | `^22.19.0 || >=24.0.0` |
| [`tim-session-delete`](plugins/tim-session-delete) | 0.3.0 | 可用 | `web` | `0.1.1-rc.2` | `^22.19.0 || >=24.0.0` |

已验证环境：macOS Apple Silicon + DSH `0.1.1-rc.2`。Linux 和 Windows 属于源码兼容目标，尚未由维护者在正式 CI 环境中完成端到端验证。

## 安装 tim-remote-web-gateway

### 方式一：直接从 GitHub 安装

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-remote-web-gateway'
```

如果你希望固定到当前版本，使用：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#tim-remote-web-gateway-v0.3.0&path:plugins/tim-remote-web-gateway'
```

安装前需要先移除原作者插件，避免两个网关同时占用同一类 Web 设置位：

```bash
dsh plugin --profile web remove dsh-remote-web-gateway
```

### 方式二：从 npm 安装

发布 npm 包后，可以使用最短的官方命令：

```bash
dsh plugin --profile web add tim-remote-web-gateway
```

npm 发布由 GitHub Actions 完成。仓库管理员需要先配置 `NPM_TOKEN` secret，然后推送形如 `tim-remote-web-gateway-v0.3.0` 的 tag。未发布前，请使用上面的 GitHub 安装方式。

## 安装 tim-session-delete

如果之前安装过开发版 `dsh-plugin-session-delete`，先移除它：

```bash
dsh plugin --profile web remove dsh-plugin-session-delete
```

从 GitHub 安装当前主线：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-session-delete'
```

固定到当前版本：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#tim-session-delete-v0.3.0&path=plugins/tim-session-delete'
```

npm 发布后可使用 `dsh plugin --profile web add tim-session-delete`。安装或更新后必须重启 DSH Web。

删除操作不可撤销；使用前请阅读[插件安全说明](plugins/tim-session-delete/README.md#使用方式)。设计过程另见公众号文章[《删除一个会话，为什么这么难？》](https://mp.weixin.qq.com/s/fgUB1bUSKTX0Dv2FTFvWyg)。

### tim-remote-web-gateway

`tim-remote-web-gateway` 只应作为 DSH Web 的受认证入口使用：

## 使用与安全边界

`tim-remote-web-gateway` 只应作为 DSH Web 的受认证入口使用：

- DSH 本体继续只监听 `127.0.0.1`；
- 插件网关默认监听本机回环端口；
- 新设备必须通过二维码或一次性配对码配对；
- Cloudflare Tunnel Token 只保存在本机配置中；
- 不用时应在设置页关闭远程访问。

不要把 DSH 直接绑定到 `0.0.0.0`，也不要把包含 Tunnel Token、配对码或设备 Cookie 的截图分享给别人。

### tim-session-delete

`tim-session-delete` 是破坏性数据处理插件：

- 确认后会永久删除普通会话的本地持久化日志和内存运行态；
- 正在生成回复时确认删除，会取消生成并丢弃排队或插话内容；
- 子代理会话会被拒绝，以保护父会话的委托历史；

删除前请确认目标标题；标题重复时会优先匹配最近更新的候选。

## 开发

```bash
node scripts/check-plugins.mjs
pnpm --dir plugins/tim-remote-web-gateway install
pnpm --dir plugins/tim-remote-web-gateway run build
pnpm --dir plugins/tim-remote-web-gateway test
pnpm --dir plugins/tim-session-delete test
```

新增插件时，必须在 `plugin-collection.json` 登记名称、路径、支持 profile、最低/已验证 DSH 版本、Node 版本和平台验证状态；同时在该插件自己的 `package.json` 的 `dsh.compatibility` 字段里保持一致。

## 许可证与归属

仓库由 `chenyuqing` 创建和维护；仓库级文档采用 MIT。`tim-remote-web-gateway` 派生自 summer1238 的 MIT 项目 [`dsh-remote-web-gateway`](https://github.com/summer1238/dsh-remote-web-gateway)，原始版权和适配范围保留在插件目录内的 [`LICENSE`](plugins/tim-remote-web-gateway/LICENSE) 与 [`NOTICE`](plugins/tim-remote-web-gateway/NOTICE) 中。

`tim-session-delete` 是维护者的原创插件，采用 MIT 许可证；版权声明见插件目录内的 [`LICENSE`](plugins/tim-session-delete/LICENSE)。
