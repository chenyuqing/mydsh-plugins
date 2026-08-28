# tim-input-history

`tim-input-history` 为 DeepSeek Harness（DSH）Web 对话框补上终端级的输入历史肌肉记忆：在输入框里按 ↑ 调出上一条已发送的输入，连按继续往更老的翻；↓ 往回走，翻过最新一条时恢复进历史前正在编辑的内容；任何其他按键退出召回，跟 shell 手感一致。

## 兼容性

| 项目 | 值 |
| --- | --- |
| 插件包名 | `tim-input-history` |
| 当前版本 | `0.1.0` |
| DSH profile | `web` |
| 最低 DSH 版本 | `0.1.1-rc.2` |
| 已验证 DSH 版本 | `0.1.1-rc.2` |
| Node.js | `^22.19.0 || >=24.0.0` |
| 已验证平台 | macOS Apple Silicon |
| 源码兼容目标 | macOS x64/Apple Silicon, Linux x64/arm64, Windows x64 |

机器可读版本位于 [`package.json`](package.json) 的 `dsh.compatibility` 字段；集合级目录见仓库根部的 `plugin-collection.json`。

## 安装

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#path:plugins/tim-input-history'
```

固定到 `v0.1.0`：

```bash
dsh plugin --profile web add \
  'github:chenyuqing/mydsh-plugins#tim-input-history-v0.1.0&path:plugins/tim-input-history'
```

如果包已发布到 npm，也可以使用：

```bash
dsh plugin --profile web add tim-input-history
```

安装或更新后必须重启 DSH Web。插件集合和浏览器模块都在启动时加载。

## 使用方式

1. 重启后进入 DSH Web，打开任意会话。
2. 在输入框按 ↑：调出最近一条已发送的输入；连按 ↑ 继续翻更老的。
3. 按 ↓ 往回走；翻过最新一条时恢复你进历史前正在编辑的草稿。
4. 任何其他按键（输入、Enter、Backspace、Esc……）退出召回模式，召回出来的内容随即按新草稿编辑。

## 行为边界（守卫清单）

- 只作用于 composer 输入框（`[data-composer-card]` 内的 textarea），设置页等其他输入不受影响；
- 斜杠命令 / `@` 引用菜单打开时（`role="listbox"`）方向键归菜单，插件让路；
- IME 组词中不拦截；
- 多行草稿里光标不在首行时，↑ 保持原生光标上移；已进入召回后 ↑↓ 持续翻页；
- 历史只包含**已发送**的用户消息文本，与终端语义一致；每个会话独立，切换会话重置召回游标；
- 草稿写回走公开的 `inputActions.setDraft` 路径，输入状态机仍是唯一写者，卸载插件即恢复原状。

## 实现要点

插件在 `conversation.composer.dock` 槽位注册一个返回 `null` 的"幽灵组件"：不渲染任何 UI，只在 capture 阶段监听 `keydown`；历史取自会话快照里 `kind === 'user'` 节点的文字块。纯增量挂载，不修改任何官方代码。
