# tim-session-delete

`tim-session-delete` 为 DeepSeek Harness（DSH）Web 侧边栏增加受确认保护的「右键 → 删除会话」能力。删除会话会同时移除内存中的运行态和本地持久化日志；操作不可撤销。

这个插件的设计与排障过程记录在公众号文章[《删除一个会话，为什么这么难？》](https://mp.weixin.qq.com/s/fgUB1bUSKTX0Dv2FTFvWyg)中。

## 兼容性

| 项目 | 值 |
| --- | --- |
| 插件包名 | `tim-session-delete` |
| 当前版本 | `0.3.0` |
| DSH profile | `web` |
| 最低 DSH 版本 | `0.1.1-rc.2` |
| 已验证 DSH 版本 | `0.1.1-rc.2` |
| Node.js | `^22.19.0 || >=24.0.0` |
| 已验证平台 | macOS Apple Silicon |
| 源码兼容目标 | macOS x64/Apple Silicon, Linux x64/arm64, Windows x64 |

机器可读版本位于 [`package.json`](package.json) 的 `dsh.compatibility` 字段；集合级目录见仓库根部的 `plugin-collection.json`。

## 安装

如果之前安装过开发版 `dsh-plugin-session-delete`，先移除它，避免两个包注册同类入口：

```bash
dsh plugin --profile web remove dsh-plugin-session-delete
```

从 GitHub 安装当前主线：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-session-delete'
```

固定到 `v0.3.0`：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#tim-session-delete-v0.3.0&path:plugins/tim-session-delete'
```

如果包已发布到 npm，也可以使用：

```bash
dsh plugin --profile web add tim-session-delete
```

安装或更新后必须重启 DSH Web。插件集合和浏览器模块都在启动时加载。

## 使用方式

1. 重启后进入 DSH Web。
2. 在左侧栏右键一个可识别的会话行。
3. 选择「删除会话」，并在危险操作对话框中再次确认。
4. 删除成功后侧边栏会刷新；如果删除的是当前会话，当前选中项会被清空。

侧边栏行没有稳定的 session id 属性，因此插件会把行标题和当前会话列表快照匹配；重复标题解析为最近更新的候选。无法可靠识别的行不会拦截浏览器原生菜单。

## 删除语义

- 普通会话：确认后立即删除。活跃会话先走三层拆除——生命周期 effect、公开成员手动拆除、强制注销——每层之后都会重新检查内存状态。
- 正在生成回复的普通会话：生成会被取消，排队或插话内容会丢弃，随后删除持久化日志。
- 子代理会话：拒绝删除，因为其日志支撑父会话的委托历史。
- 内存中但没有磁盘工件的空白会话：仅驱逐内存运行态并返回成功。
- JSONL 工件删除后会做一次复活复查，避免写后落盘竞态重建文件。
- 删除是永久的；没有回收站。

若部署启用了 `session-query-sqlite` 内容搜索，已删除会话可能残留在旧索引结果中，直到索引重建。

## 开发与测试

```bash
npm test
npm run verify
```

测试覆盖主机端 HTTP 分支、活跃会话拆除、工件清理，以及客户端 bundle 的加载器、路由和依赖声明。
