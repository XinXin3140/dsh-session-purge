# 实现方式

这份文档讲的是"为什么这样写"，不是"怎么用"（用法见 `说明文档.md`）。所有行号对应 `source/` 里的文件。

---

## 0. 一句话架构

**Host 侧** `index.js`（Node ESM）注册三个 HTTP 路由，负责判断、卸载、删文件；**浏览器侧** `client.js`（DSH 客户端模块加载器格式）只做 UI：菜单项、两个弹窗、一个工具栏按钮。两边通过 `fetch` 同一个鉴权体系通信，客户端永远只发会话 id，不发路径。

没有构建步骤：没有 TS、没有 bundler。改 `client.js` 刷新页面生效；改 `index.js` 用 `plugin_manager` 的 `set_plugin` 关再开一次（entry id `include:session-purge`）热重载。

---

## 1. Host 侧：四个路由

| 常量 | 路径 | 处理器 | 行号 |
| --- | --- | --- | --- |
| `PURGE_PATH` | `/dsh-session-purge/delete` | `handleDelete` | 常量 `index.js:23`，处理器 `index.js:350` |
| `PURGE_MANY_PATH` | `/dsh-session-purge/delete-many` | `handleDeleteMany` | `index.js:25` / `index.js:380` |
| `LIST_PATH` | `/dsh-session-purge/list` | `handleList` | `index.js:27` / `index.js:281` |
| `CLIENT_LOG_PATH` | `/dsh-session-purge/client-log` | `handleClientLog` | `index.js:29` / `index.js:310` |

注册在 `apply` 里（`index.js:427-449`），每个都用 `ctx.effect(() => ctx.webServer.register({...}))` 挂在插件自己的 context 上——插件卸载时路由自动消失，不需要手动清理。

注入的服务是 `['webServer','connection','workspaceRegistry']`（`index.js:35`）；`sessions` 不用注入，用 `ctx.get('sessions')` 可选读取，这样在没有会话服务的 profile 里插件也不会启动失败。

### 鉴权

四个处理器开头都是同一段：

```js
const rejection = ctx.connection.requestRejection(req)
if (rejection !== undefined) { res.statusCode = rejection; res.end(); return }
```

`requestRejection` 就是 `/api` 那套：返回 `401/403` 或 `undefined`。所以浏览器同源请求带 cookie 就能通过，脚本裸调会拿到 401（这也是"路由活着"的最快验证方式，见交付包 README）。

### 请求体

`readJsonBody`（`index.js:58`）强制 `content-type: application/json`，边读边累加，超过 64KB（`MAX_BODY_BYTES`，`index.js:38`）直接抛 `body too large` → 400。批量接口的上限另算：200 条（`MAX_BATCH`，`index.js:39`），超了 400。

### id 校验

`SESSION_ID_PATTERN = /^session-[A-Za-z0-9][A-Za-z0-9._-]{0,152}$/`（`index.js:35`）。客户端只能传 id，**路径全部由 Host 从 `dataHome()` 推导**（`index.js:41`，读 `DSH_HOME`，缺省 `~/.dsh`）。这是安全边界的核心：即使有人伪造请求，也只能影响"看起来像会话 id"的东西，不能指定任意路径。

---

### 客户端插槽：为什么只 `inject` 一次

`apply` 里对 `shell.overlay` 只调用**一次** `ctx.slots.inject('shell.overlay', ...)`，在同一个工厂函数里注册两个弹窗（`session-purge.confirm` order 80、`session-purge.bulk` order 81）。

原因是踩过：0.4.0 对同一插槽调了两次 `inject`，结果是第二个（批量弹窗）**从未挂载**，点 🗑 只改了内存状态、屏幕上什么也不会发生，也不报错。这种"静默不渲染"没法靠读代码确定，只能靠运行时证据——所以加了第四个路由 `/dsh-session-purge/client-log`，客户端在关键节点 POST 一行日志到 `~/.dsh/storages/session-purge-client.log`。真实日志里出现 `toolbar.click → openBulk.enter → bulk.render → openBulk.loaded` 才算证明弹窗真的渲染了。

同理，工具栏按钮的点击优先走 `globalThis.__dshSessionPurgeOpenBulk` 这个桥，而不是按钮自己闭包里的函数：页面重载后 React 可能留着旧按钮节点，旧闭包改的是已经废弃的状态对象。

---

## 2. 删除一条会话：顺序是有原因的

`purgeSession`（`index.js:140`）按固定顺序做六件事，每一件都对应一个曾经踩过的坑：

```
① 问 workspace/session-activity 瀑布 → 有活动就 409
② entry.detach() 卸载内存里的活会话
③ workspace.detachSession(sessionId) 改工作区清单（内存 + 磁盘）
④ if (卸载过) 等 150ms
⑤ removeSessionFiles() 删磁盘
⑥ if (卸载过) 再等 150ms，再扫一遍补刀
```

**① 为什么用 activity 瀑布，而不是"是否常驻内存"**

DSH 切走一个对话**不会**把它从内存卸载。如果用"在不在 `ctx.sessions.store` 里"判断"是否在跑"，那么所有打开过的会话都会被误判成运行中，整个功能直接废掉。`workspace/session-activity` 是 DSH 自己的瀑布事件，归档前问的就是它，答案就是"有没有真在跑的东西（轮次 / 后台任务 / 定时唤醒 / 活着的子智能体）"。返回非空就 409，并把 `kind` 拼进提示语。

**② 为什么要先卸载**

侧栏的会话列表 = 磁盘上的会话 ∪ Host 内存里的会话。只删文件不卸载，那个会话还在内存里，列表仍然列它，于是它被挤进"未分组"——这正是本插件 0.1/0.2 版本真实出现过的问题（用户反馈就是"删了以后跑到未分组里去了"）。

`detachLiveSession`（`index.js:112`）拿 `ctx.sessions.store`（一个 Map）里的 entry，优先调 `entry.detach()`，退而求其次 `sessions.detachEntered(entry)`，两者都没有就返回 false。`detach()` 会触发正常的 `session/disposed` 收尾，所有客户端据此把这一行移除。

**③ 为什么工作区清单要单独 detach**

`workspaceRegistry.list()` 返回的 workspace 实体有内存副本，后续任何一次变更都会**从内存重写清单文件**。所以只删文件、不改清单的话，下一次别的变更会把这个"死行"写回去，重启后又冒出来。`workspace.detachSession(sessionId)` 同时改内存和磁盘。

**④⑥ 两次 150ms 等待**

卸载会触发收尾事件，收尾可能还要写一次盘。先 150ms 让这些写落盘，再删文件，这样"最后一次写"发生在删除之前；删完再等 150ms 重扫一遍，把收尾期间新出现的文件补删掉。这两次等待是"删完复活"问题的直接修复。

**⑤ removeSessionFiles（`index.js:70`）删什么**

1. `~/.dsh/sessions/<任意分组目录>/<sessionId>/` —— 遍历 `sessions/` 下所有分组目录逐个试，命中就 `rm -rf`；不存在就静默跳过（会话可能属于别的分组）。
2. `~/.dsh/storages/session_projcache/sessions/<sessionId>.json` —— 投影缓存，不存在也静默跳过（从没打开过的会话没有缓存）。

返回实际删掉的路径数组，用于回执与"是否真的删到了东西"的判断。

**404 的判定**：`removed.length === 0 && !unloaded` → 404「这条会话已经不在磁盘上了」。注意条件里有 `!unloaded`：如果它其实在内存里被卸载了，那就算磁盘早没文件，也算成功。

---

## 3. 批量删除

`handleDeleteMany`（`index.js:328`）：去重 → 校验 → 上限 200 → 逐条 `purgeSession` → 汇总。

关键取舍：**这个路由永远返回 200**，单条的成败在 `results[]` 里逐条给出（`{ id, ok, status, error }`）。理由：一批里有一条在运行（409）不该让整批 HTTP 失败，客户端需要拿到"哪几条成功了、哪几条为什么没成"。`ok: failed.length === 0` 是给客户端判断"要不要整体刷新"的便捷字段。

---

## 4. 会话清单（批量弹窗的数据源）

`collectSessions`（`index.js:243`）取三个来源的并集，再补元数据：

1. **磁盘**：`diskSessionIds`（`index.js:213`）扫 `sessions/*/session-*` 目录。
2. **内存**：`ctx.sessions.store` 的 keys（用于 `live` 标记）。
3. **清单**：`workspaceRegistry.list()` 里每个 workspace 的 `sessionIds`（用于分组名）。

元数据来自投影缓存 `readCacheMetadata`（`index.js:198`）：

- 标题：`record.rows.title.val`（是字符串才用，否则 null）
- 空白会话：`record.rows.sessionListMetadata.val.blank`
- 最近活动时间：同上的 `lastPromptAt`（用于排序）
- 路径：`record.identity.cwd`

排序：`at` 倒序，同时间按 id 字典序（`index.js:274`），保证列表稳定。上限 500 条（`MAX_LISTED`）。

这些读取都包在 try/catch 里，任何一条缓存坏了只影响它自己的字段，不会让整个列表 500。

---

## 5. 客户端：模块加载器格式

`client.js` 整个是一个 `window.__ModuleLoader__.load({ id, factory(require) {...} })` 调用，factory 返回 `{ inject: ['slots'], apply(ctx) {...} }`。

**不能 `require` 任何 `@deepseek-ai/dsh-client-*` 包**（DSH 的明确规范：这些包会变且变化无通知，抛错会把整个插槽条目打成空白）。所以所有控件（按钮、复选框、弹窗）都是手写的 `h()` 调用 + 内联样式，颜色只引用主题令牌 `--dsw-alias-*`，这样明暗主题切换自动跟着变。

插槽注册（`client.js:557-571`）：

| 插槽 | id | order | 渲染 |
| --- | --- | --- | --- |
| `sidebar.workspaces.session.menu.item` | `session-purge` | 550 | 「彻底删除…」菜单项（在"归档" 600 之前） |
| `shell.overlay` | `session-purge.confirm` | 80 | 单条确认弹窗 |
| `shell.overlay` | `session-purge.bulk` | 81 | 批量选择弹窗 |

菜单项用 `role="menuitem"`，点击后通过 `useMenuOpenState()` 拿到的 setter 把菜单关掉，再打开自己的确认弹窗——和宿主菜单项的行为一致。

---

## 6. 工具栏按钮：一次有意的规范绕过

**需求**：把批量删除按钮放到「工作区」标题右边、搜索图标左边。

**问题**：那个标题栏是宿主硬编码的 React 结构，**没有对应的插槽**。`sidebar.workspaces` 只提供行/菜单级插槽。

**做法**（`client.js:502-550`）：找到 `[data-sidebar-workspace-header]` 容器，在"工作区"文字节点后面 `insertBefore` 一个 `<button>`；class 直接抄容器里已有的图标按钮，视觉上和原生图标是一家人；内联样式只覆盖必要的尺寸/颜色，hover 用宿主令牌。

**代价**：React 重渲染会把按钮冲掉，所以 `apply` 里起了一个 700ms 的 `setInterval` 检查并补挂（`client.js:577-586`），定时器挂在 `ctx.effect` 上，插件卸载时自动清掉。

**这与 DSH 的 UI 插件规范冲突**（规范要求"不要把 DOM 写到组件外"）。这是一次有意的取舍，理由与替代方案：

- 替代方案 A：不加工具栏按钮，只能在每个会话行上点右键删除（批量就退化成单条×N）。用户明确要这个位置，不接受。
- 替代方案 B：等官方给该标题栏开插槽。不可控。
- 因此选 A 的实现 + 明确的失败模式：找不到容器就安静跳过，不影响其它功能；容器换了新的 `data-sidebar-workspace-header` 属性名，按钮消失（可被 700ms 轮询发现，但找不到容器时它不会报错，只会不出现）。

README 里已经写明这一点，使用者知道自己在用什么。

---

## 7. 刷新策略

`reloadShell()` 就是整页重载。什么时候刷新：

| 场景 | 刷新 | 原因 |
| --- | --- | --- |
| 单条删除成功（200） | 是 | 宿主推的列表快照里还有这行 |
| 单条删除 404 | 是 | 幽灵行（磁盘早没了，客户端还显示）必须刷新掉 |
| 批量全部成功 | 是 | 同上 |
| 批量部分失败 | 关弹窗时刷新 | 先让用户看清哪几条没成、为什么 |
| 批量删除进行中 | 否（`working` 期间按钮禁用） | 防重复提交 |

为什么不用更"优雅"的局部更新：侧栏列表由 Host 通过会话投影推给客户端，插件拿不到那份快照的写入接口。前端强行隐藏 DOM 节点是自欺欺人——下次推送就回来了。刷新是唯一能保证一致的做法，代价是一次整页重载，对一个"删完就走"的操作可以接受。

---

## 8. 代码地图

```
index.js
 23  PURGE_PATH / 25 PURGE_MANY_PATH / 27 LIST_PATH / 29 CLIENT_LOG_PATH   路由常量
 35  inject = ['webServer','connection','workspaceRegistry']
 37  SESSION_ID_PATTERN / 38 MAX_BODY_BYTES / 39 MAX_BATCH / 40 MAX_LISTED
 43  dataHome()             DSH_HOME 或 ~/.dsh
 49  sendJson()             统一 JSON 响应 + no-store
 58  readJsonBody()         content-type 校验 + 64KB 上限
 72  removeSessionFiles()   删 sessions/<group>/<id>/ 与投影缓存
114  detachLiveSession()    卸载内存里的会话
131  isResident()           是否常驻内存（只用于 live 标记，不用于判活）
142  purgeSession()         删除主流程
200  readCacheMetadata()    标题/空白/时间/cwd
215  diskSessionIds()       扫磁盘会话 id
245  collectSessions()      三源并集 + 元数据 + 排序
281  handleList()           清单路由
300  appendClientLog()      诊断日志落盘（256KB 上限）
310  handleClientLog()      诊断日志路由
350  handleDelete()         单条路由
380  handleDeleteMany()     批量路由
427  apply()                注册四个路由

client.js
  25  LOG_ENDPOINT / 26 TOOLBAR_ATTR / 28 CONFIRM_WORD
  37  report()               把一步状态发给宿主（诊断用）
  56  bulk 状态（含 ungroupedOnly / confirmText / nudge）
 110  ask() / 114 cancel() / 119 confirmDelete()  单条删除
 146  visibleSessions()      「只看未分组」筛选后的行
 153  openBulk()             拉清单开弹窗（重置筛选与确认词）
 185  closeBulk()            关弹窗（有变更才刷新）
 193  toggleOne()            单行勾选
 200  toggleAll()            全选/取消全选（只作用于筛出来的行）
 210  setUngroupedOnly()     切筛选并清掉被隐藏的勾选
 216  confirmBulk()          确认词校验 + 批量提交 + 部分失败展示
 274  PurgeMenuItem          「彻底删除…」菜单项
 338  PurgeDialog            单条确认弹窗
 376  rowLabel()             标题兜底（空白会话 / id 前 8 位）
 399  BulkDialog             批量选择弹窗（筛选 + 确认词输入）
 551  mountToolbarButton()   往工作区标题插按钮
 613  return { inject, apply } 一次 inject 注册两个弹窗 + 工具栏轮询
```

---

## 9. 已知限制

1. **单条删除后整页刷新**——见第 7 节，一致性换来的代价。
2. **工具栏按钮依赖 DOM 挂载点**——宿主改了标题栏结构就会失效，届时需要换选择器。
3. **运行中的会话不能删**——这是刻意的，删了会丢正在生成的内容。
4. **不删工作区本身**——只删会话；工作区（分组）请用宿主自己的功能。
5. **不进回收站**——`rm -rf` 语义，删了就没了；插件不备份。
6. **批量上限 200 / 清单上限 500**——防止一次请求把 Host 拖住。

---

## 10. 测试

`tests/smoke.mjs` 不依赖任何测试框架，用假的 ctx / webServer / res 把插件跑起来，覆盖 50 项断言（含筛选、二次确认与诊断日志）：

- 四个路由的鉴权（无 auth → 401）、方法限制（GET → 405）、content-type、body 上限、id 校验
- 正常删除：文件、缓存、清单归属三处都清掉，回执 `removed` 正确
- 活动瀑布返回非空 → 409 且提示里带 `kind`
- 幽灵会话（磁盘无、内存无）→ 404
- 内存里有条目 → 先 detach 再删文件，且桩里的 `detach` 必须自己从 store 移除（否则 404 判定的 `unloaded` 分支不成立，这一条专门用来锁住顺序）
- 清单接口的字段、排序、分组名、live 标记
- 批量接口的混合结果（1 成功 + 1 运行中 + 1 不存在）、去重、超限
- 客户端：菜单项文案与 order、工具栏按钮插入到正确位置且有 aria、批量弹窗的勾选/计数/全成功刷新/部分失败保留弹窗并列出原因
- 「只看未分组」筛选：只剩未分组行、全选按钮改文案、切换筛选时清掉被隐藏的勾选
- 二次确认词：未输入/输错时按钮 aria-disabled、点击给出提示且不发请求，输对才解锁；失败后清空需重输

运行：

```
node "E:\file\deepseek harness\extension\deepseek harness delete\tests\smoke.mjs"
```

最后一行输出 `smoke ok` 即全过。
