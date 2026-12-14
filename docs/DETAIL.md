# dsh-download — 下载进度可视化与任务管理器

DeepSeek Harness（DSH）Web 界面插件：下载模型或大文件时实时显示进度，按任务管理下载，并被动监听 Ollama / HuggingFace / pip 等外部渠道的缓存写入。

## 界面

- **输入框下方**：当前对话的 `download_file` 任务（以及外部渠道任务）在跑或刚结束时出现紧凑进度条：文件名、进度、百分比、已下/总量、速度、剩余时间；暂停的任务可在此直接继续。
- **`download_file` 工具行**：对话里该工具调用下方显示同款下载条和暂停/取消按钮。
- **子代理任务条**：`subagent` / `subagent_fork` 行下方直接挂出该子代理发起的下载（进度、已下/总量、速度、剩余时间）以及暂停/继续/取消/重试/删除按钮；展开任务条可见任务说明与执行结果。
- **侧边栏「下载」**：全部任务面板：状态（下载中 / 已暂停 / 已完成 / 失败 / 已取消）、归属（主会话或子代理名 + 对话 id）、外部渠道标识、保存路径，以及各状态对应的管理按钮。

进度轮询：有任务时 0.4 秒，空闲 1.5 秒；任务状态存本机 `~/.dsh/download-tracker/tasks.json`，刷新页面不丢。

## 任务管理

| 状态 | 可用按钮 |
|---|---|
| 下载中 | 暂停、取消 |
| 已暂停 | 继续、取消、删除 |
| 失败 / 已取消 | 重试、删除 |
| 已完成 | 删除 |
| 外部渠道（正在增长的文件） | 删除（只删记录，不碰文件） |

- **暂停**：中止网络流，`文件名.part` 与 `.part.json` 保留；**继续**带 `Range` 从断点续传。
- **取消**：立即中止或取消已暂停任务；`.part` 保留，可**重试**。
- **重试**：失败/已取消的任务从断点（无 `.part` 则从头）重新下载。
- **删除**：去掉记录并清掉该任务的 `.part` 和 `.part.json`；进行中的任务先中止。外部任务删除只移除观察记录。
- **清除已结束**：清掉已完成/失败/已取消的记录（不删文件），保留进行中与已暂停任务。

## 工具

### `download_file`

| 参数 | 说明 |
|---|---|
| `url` | 要下载的 http/https 链接（必填） |
| `dest` | 完整文件路径，或目录（以 `/` 或 `\` 结尾、已存在目录、或同时给了 `fileName`；目录不存在会自动创建）；默认 `~/Downloads`；相对路径相对 `~/Downloads` |
| `fileName` | 保存文件名；不填从 URL 路径、`Content-Disposition` 推断 |
| `overwrite` | 目标已存在时是否覆盖，默认 `false` |
| `wait` | 是否等下载完成才返回，默认 `true`；`false` 立即返回任务 id |

行为要点：
- HTTP 流式下载，支持 302 重定向、无 `Content-Length` 的响应。
- 写盘先写 `.part`，完整收完才落成最终文件。
- **续传校验**：`.part.json` 记录 URL、ETag、Last-Modified、总大小；元数据匹配且服务器校验器/总大小一致才续传，否则丢弃旧 `.part` 从头下。
- **不覆盖保护**：`overwrite:false` 收尾用硬链接（不支持时退回独占复制）原子占住目标名；下载期间目标被新建则判失败并保留 `.part`。同一目标同时只允许一个任务。
- 60 秒无新数据、30 秒等不到响应头判失败。
- 记录归属：`sessionId`、`rootSessionId`、`agentName` / `agentShortName`、`parentAgentName`、`isSubagent`、`conversationTitle`（能取到时）。

### `download_status`

| action | 作用 |
|---|---|
| `list` | 任务列表（进度、状态、速度、剩余时间、归属/渠道） |
| `pause` / `resume` / `retry` / `cancel` / `remove` | 配合 `id`（完整或前 8 位）管理任务 |

`resume` / `retry` 支持 `wait:false` 立即返回。外部渠道任务只能 `remove`。

## 外部渠道监听

`external-watch.js` 定期扫描下载缓存目录里**正在增长的文件**，作为「外部渠道」任务显示在面板与输入框下载条里（无法跨对话归属，不挂到子代理下）。

默认扫描（存在才扫）：
- **Ollama**：`~/.ollama/models/blobs`（`*-partial`）
- **HuggingFace**：`$HF_HOME/hub`、`$HUGGINGFACE_HUB_CACHE`、`~/.cache/huggingface/hub`、`~/.hfcache/hub`
- **ModelScope**：`~/.cache/modelscope/hub`
- **pip**：`$PIP_CACHE_DIR/http-v2`、`%LOCALAPPDATA%/pip/cache/http-v2`、`~/.cache/pip/http-v2` 以及系统临时目录下的 `pip-unpack-*` / `pip-ephem-wheel-cache-*` / `pip-download-*` / `pip-build-*`
- `~/models`

识别规则：候选文件名含 `.incomplete` / `-partial` / `.part` / `.tmp` / `.download` / `.crdownload` / `.body`，或位于 pip 临时/缓存目录内；文件大小 ≥ `watchMinBytes`（默认 256 KiB）且最近被写入。跳过自己的 `.part`（有 `.part.json` 伴随时）与符号链接。

状态口径：外部进程管着下载，这里只能被动观察——总大小通常拿不到，进度条为不确定态，显示**已下字节 + 速度**；文件不再增长 `watchStaleMs`（默认 6 秒）或改名/消失后自动标「已完成」。外部任务只存在内存中，不写入 `tasks.json`，重启后重新观察。

## 配置（`cordis.patch.yml` 中的插件行 `config`）

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `~/.dsh/download-tracker` | 任务状态目录 |
| `defaultDir` | `~/Downloads` | `download_file` 默认保存目录 |
| `maxHistory` | `60` | 历史任务保留条数 |
| `stallTimeoutMs` | `60000` | 无新数据超时 |
| `connectTimeoutMs` | `30000` | 等响应头超时 |
| `allowRemote` | `false` | 是否允许非 loopback 访问本机路由（不建议） |
| `watchExternal` | `true` | 是否启用外部渠道监听 |
| `watchDirs` | 自动 | 自定义监听目录：字符串或 `{ path, source }`；给定时**替换**默认目录 |
| `extraDirs` | 无 | 在默认目录之外追加的目录 |
| `watchIntervalMs` | `1200` | 扫描间隔 |
| `watchMinBytes` | `262144` | 认定下载文件的最小字节数 |
| `watchStaleMs` | `6000` | 文件停止增长多久算完成 |
| `watchPip` | `true` | 是否扫描 pip 临时目录 |

示例：

```yaml
- id: dsh-download
  config:
    watchDirs:
      - path: D:/models/hub
        source: HuggingFace
      - path: C:/Users/me/.ollama/models/blobs
        source: Ollama
    watchStaleMs: 8000
```

## 本机路由

- `GET /api/dsh-download/tasks` — 任务快照（仅 loopback）
- `POST /api/dsh-download/{pause|resume|retry|cancel|remove}` — `{ "id": "..." }`
- `POST /api/dsh-download/clear` — `{}`

## 归属与界面接入方式

- 主会话（根代理）发起的 `download_file`：`isSubagent=false`，显示在当前对话输入框下载条与面板。
- 子代理发起的：`isSubagent=true`，记录子代理名；面板标「子代理 <名字>」，界面按子代理名挂在根对话对应子代理任务条下面（依赖 `ctx.subagents.namesOf/rootOf` 与工具执行上下文 `agent`；拿不到时退化为只记 `sessionId`）。同名分支可能都挂到同一个名字下。
- 子代理任务条用 `tool.call.toolview` 的 `subagent` / `subagent_fork`，`priority: -20` 接管（覆盖了既有派发卡片 `-10` 的渲染）。取舍：派发卡片里原插件的结构化字段（路由/幂等键/边界等）不再显示，替换为本插件的标题、描述、状态与可展开的任务说明/执行结果；没有下载时也使用本样式。
- `download_file` 工具行注册在 `tool.call.toolview` 的 `download_file` 键。

## 已知限制

- 外部渠道是被动观察，不是系统级拦截：拿不到总量/剩余时间；扫描间隔与最小字节数以下的文件可能漏掉；pip 解包写入也可能被短暂显示为外部任务。
- 外部任务不能暂停/取消/重试（请到原命令操作），面板只允许删除记录。
- 不提供手动新建下载的界面；无全局并发队列/限速。
- 对话标题多数情况下取不到，面板显示对话 id 前 8 位。
- 仅服务本机 Web 界面（默认 loopback）。
- 已在 DSH `0.3.0-rc.2` 上验证。

## 开发

```bash
node --check index.js && node --check client.js && node --check external-watch.js
node test/host.test.mjs          # 20 项
node test/external-watch.test.mjs # 6 项
```

## 许可

[MIT](../LICENSE)
