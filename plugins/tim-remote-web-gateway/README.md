# tim-remote-web-gateway

`tim-remote-web-gateway` 是一个 DSH Web Profile 插件，用于给本机 DeepSeek Harness Web UI 提供受认证的 Cloudflare Tunnel 远程访问入口。它支持二维码配对、手动配对码、设备管理、可选 GitHub 登录、手机端移动布局和工作区浏览。

这是维护者 `chenyuqing` 的 `tim-*` 插件系列的一部分。

## 兼容性

| 项目 | 值 |
| --- | --- |
| 插件包名 | `tim-remote-web-gateway` |
| 当前版本 | `0.3.0` |
| DSH profile | `web` |
| 最低 DSH 版本 | `0.1.1-rc.2` |
| 已验证 DSH 版本 | `0.1.1-rc.2` |
| Node.js | `^22.19.0 || >=24.0.0` |
| 已验证平台 | macOS Apple Silicon |
| 源码兼容目标 | macOS x64/Apple Silicon, Linux x64/arm64, Windows x64 |

机器可读版本位于 [`package.json`](package.json) 的 `dsh.compatibility` 字段；集合级目录见仓库根部的 `plugin-collection.json`。

## 安装

先移除原插件，避免两个网关注册同一个 Web 设置区域：

```bash
dsh plugin --profile web remove dsh-remote-web-gateway
```

从 GitHub 安装当前主线：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-remote-web-gateway'
```

固定到 `v0.3.0`：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#tim-remote-web-gateway-v0.3.0&path:plugins/tim-remote-web-gateway'
```

如果包已发布到 npm，也可以使用：

```bash
dsh plugin --profile web add tim-remote-web-gateway
```

## 使用方式

1. 安装或更新后重启 DSH Web。
2. 进入 DSH 设置页的远程控制卡片。
3. 配置公网主机名和 Cloudflare Tunnel Token，并确认 Cloudflare Public Hostname 的 Service 指向插件网关端口。
4. 保存后开启远程访问，新设备通过二维码或手动配对码完成配对。
5. 不使用时在设置页关闭远程访问；需要时可在设备管理中撤销已配对设备。

配置要求：

- `publicHostname`：例如 `dsh.example.com`；
- `tunnelToken`：Cloudflare Named Tunnel 的 Connector Token；
- Cloudflare Public Hostname 的 Service 必须指向插件网关端口；
- 不要把 DSH 本体的 `3080` 端口直接暴露到公网。

Quick Tunnel 仅适合临时验证；长期使用建议使用你自己的 Cloudflare Named Tunnel。

## 安全模型

- DSH 本体继续监听本机回环地址。
- 公网请求先进 Cloudflare，再进入插件认证网关，而不是直连 DSH。
- 新设备必须持有一次性配对票据或完成配对流程。
- 设备 Token 保存在浏览器 Cookie 中；服务端只保存哈希。
- 管理面只允许本机访问。
- 可随时撤销设备并停止远程访问。

请勿分享二维码、配对码、Tunnel Token 或已配对浏览器的 Cookie。

## 开发与测试

```bash
pnpm install
pnpm run build
pnpm test
pnpm run verify
```

构建产物提交在 `lib/` 和 `vendor/` 下，这样普通用户通过 Git 安装时不需要开启 pnpm build scripts，也不需要在本地准备完整 DSH 开发树。

## 许可证与归属

`tim-remote-web-gateway` 派生自 summer1238 的 MIT 项目 [`dsh-remote-web-gateway`](https://github.com/summer1238/dsh-remote-web-gateway)，原始版权和适配范围保留在插件目录内的 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE) 中。
