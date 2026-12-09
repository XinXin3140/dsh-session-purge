# dsh-session-purge

给 DeepSeek Harness 的会话列表加**彻底删除**能力（官方只有"归档"）：单条删除 + 批量删除。

## 两个入口

1. **单条**：侧栏任意会话的 `⋯` 菜单 → **彻底删除…** → 二次确认。
   菜单项在"归档"下面（order 550），红色，名称带省略号，因为它会先弹确认。
2. **批量**：侧栏「工作区」标题右边、搜索图标左边多一个 🗑 按钮（位置由脚本挂载，因为官方没给那个位置留插槽）→ 勾选（可开「只看未分组会话」筛选）→ 输入确认词 删除 → 彻底删除。

删除成功后页面会**自动刷新**一次。原因见下一节：侧栏列表是 Host 推的快照，刷新是唯一能保证被删的行彻底消失、不会停在"未分组"里的做法。

## 删除什么

确认后一次性清掉四处：

1. **内存里的活会话**：`ctx.sessions` 的 store 里 `entry.detach()`，也就是正常卸载（触发 `session/disposed` 收尾）。只删文件不卸载的话，这个会话还在 Host 内存里，DSH 的会话清单 = 磁盘 ∪ 内存，于是它会被挤到"未分组"里继续显示，直到重启应用。
2. 会话数据目录 `~/.dsh/sessions/<工作区>/session-<id>/`
3. 投影缓存 `~/.dsh/storages/session_projcache/sessions/session-<id>.json`
4. 工作区清单里这条归属（走 `workspaceRegistry` 的 `detachSession`，内存和磁盘一起改）

因为先卸载、再等一拍收尾写入落盘、再扫文件，所以不会出现"删完又冒出来"的复活。

## 拒绝删除的情况

- **会话还在运行**（有正在跑的轮次、后台任务、定时唤醒或活着的子智能体）：返回 409，带上是哪一类，提示等它停下来。批量删除会跳过它并单独报告，不影响其它条。
- 注意：**"打开着/切换过"不算运行**。DSH 切走对话不会把会话从内存卸载，用"是否常驻内存"判活会把所有开过的会话都误判成在运行，所以这里问的是 `workspace/session-activity` 这个瀑布，也就是归档前会问的同一个东西。
- 磁盘上已经没有、内存里也没有：404。单条删除把 404 也当成功并刷新（那条行本来就不该在），批量删除里记一条失败。

## 接口

三个路由，都先过 `ctx.connection.requestRejection` 鉴权（和 `/api` 同一套），body 上限 64KB：

| 路由 | 入参 | 返回 |
| --- | --- | --- |
| `POST /dsh-session-purge/list` | `{}` | `{ sessions: [{ id, title, cwd, workspace, live, blank, at }] }` |
| `POST /dsh-session-purge/delete` | `{ sessionId }` | `{ ok, removed[], unloaded }` |
| `POST /dsh-session-purge/delete-many` | `{ sessionIds: [...] }`（≤200） | `{ ok, deleted, results: [{ id, ok, status?, error? }] }` |

批量接口永远返回 200：单条的成败在 `results` 里逐条给出，调用方按 `ok` 汇总。

标题来自投影缓存里的 `record.rows.title.val`，没有标题的空白会话显示"（空白会话）"，再没有就显示 id 前 8 位。

## 安全边界

- 客户端只发 id，路径全部由 Host 侧从 `$DSH_HOME`（缺省 `~/.dsh`）推导，客户端无法指定任意路径。
- id 必须匹配 `^session-[A-Za-z0-9][A-Za-z0-9._-]*$`。
- 批量有上限（200 条/次）和去重；弹窗里必须先输入确认词 删除，按钮才可用，避免顺手点掉。

## 卸载

```bash
# 在 DSH 里
plugin_manager: remove_bundle, target: "dsh-session-purge"
```

或直接编辑 `~/.dsh/profiles/desktop/package.json`，从 `dsh.profile.bundles` 里去掉 `dsh-session-purge`，并删掉同目录 `node_modules/dsh-session-purge`（是个 junction/链接，删链接即可）。

卸载只影响入口，已经删掉的会话当然不会回来。

## 开发

无构建步骤：`index.js` 是 Host 侧 ESM，`client.js` 由 `dsh-client-modules` 直接当模块加载器格式读取，所以改完 `client.js` 刷一下页面就生效（`pnpm run dev:web` 不是必需的，因为这里没有 TS 编译产物）。

改完 `index.js` 要热重载 Host 侧：`plugin_manager` 的 `set_plugin`（entry id 是 `include:session-purge`）先 `enabled:false` 再 `enabled:true`。

`?rev=` 缓存键来自包内容哈希，改文件后 `dsh-client-modules` 会重新算，浏览器不会拿到旧缓存。

工具按钮挂载点：`[data-sidebar-workspace-header]`（工作区段标题所在容器）。该容器是 React 渲染的，重新渲染可能把它换掉，所以客户端每 700ms 检查一次、没了就重新插。

冒烟测试：交付包里的 `tests/smoke.mjs`（无框架，直接用 node 跑），覆盖四个路由 + 工具栏挂载 + 批量弹窗（含筛选与确认词），50 项断言（末尾打印 `smoke ok`）。


## 排查

删除相关的判断都发生在 Host 侧，客户端只负责界面。界面出问题时有一条诊断日志：客户端在关键节点（`apply.start`、`toolbar.mount`、`overlay.registered`、`toolbar.click`、`openBulk.enter`、`bulk.render`、`openBulk.loaded`、`window.error`）POST 到 `/dsh-session-purge/client-log`，Host 追加写到 `~/.dsh/storages/session-purge-client.log`（超过 256KB 会先清空）。

- 没有 `toolbar.click`：按钮没挂上，或点到了别的元素
- 有 `toolbar.click` 没有 `openBulk.enter`：按钮闭包指向了已废弃的状态（页面重载后残留的旧节点）
- 有 `openBulk.enter` 没有 `bulk.render`：弹窗组件没有渲染

2026-12-09 那次"点 🗑 什么都不发生"就是第三种：`apply` 里对 `shell.overlay` 调了两次 `ctx.slots.inject`，第二个（批量弹窗）没挂载。修复方式是对同一插槽只 inject 一次、在同一个工厂里注册两个弹窗。