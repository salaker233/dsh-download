# dsh-download

DeepSeek Harness（DSH）Web 界面插件：**下载进度可视化 + 下载任务管理器**。

模型、权重、数据集这些大文件在后台下载时，你在输入框下方、对话里的工具行、子代理任务条下面都能直接看到实时进度；侧边栏「下载」面板统一管理全部任务。除了插件自带的 `download_file` 工具，还会被动监听 Ollama、HuggingFace、pip 等外部渠道的缓存写入。

> 已在 DSH `0.3.0-rc.2`（Web profile）上实测通过。MIT 许可。

## 功能

- **实时进度**：文件名、进度条、百分比、已下/总量、速度、剩余时间（ETL/ETA）。
- **多入口展示**
  - 输入框下方：当前对话的下载任务（以及外部渠道任务）出现紧凑进度条，空闲时不占位。
  - 对话内的 `download_file` 工具行：自带进度条和管理按钮。
  - **子代理任务条**：`subagent` / `subagent_fork` 那一行下面直接挂出该子代理发起的下载（进度、暂停/继续/取消/重试/删除）。
  - 侧边栏「下载」：全部任务面板，标出归属（主会话 / 子代理名 / 外部渠道）与对话 id。
- **任务管理**：暂停、继续、重试、取消、删除单个任务、清除已结束；`download_file` 支持断点续传（`.part` + `.part.json` 校验 URL / ETag / Last-Modified），不覆盖模式下收尾原子占位、防同目标并发。
- **外部渠道监听**：Ollama blobs（`*-partial`）、HuggingFace 缓存（`*.incomplete`）、ModelScope、pip http 缓存（`.body`）与临时解包目录；显示已下字节 + 速度，停止增长或文件改名后自动完成。
- **本机优先**：任务状态存 `~/.dsh/download-tracker/tasks.json`，本机路由仅接受 loopback 请求；不开任何外网连接，只做你本来就在做的下载。

## 安装

### 方式 A：Plugins → Add plugin（推荐）

把本目录放到本机后，在 DSH Web 界面 **插件 / Plugins** 页面用「Add plugin」选择这个本地目录。

### 方式 B：手动 link 到 profile

1. 将本目录 link 进 profile 的 `node_modules`（Windows 用目录联接 junction，`ln -s` 在部分 Git Bash 下会复制目录）：

   ```powershell
   New-Item -ItemType Junction -Path "$HOME\.dsh\profiles\web\node_modules\dsh-download" -Target "<本目录>"
   ```

2. 在 `~/.dsh/profiles/web/package.json` 的 `dependencies` 加 `"dsh-download": "link:<本目录>"`，并在 `dsh.profile.bundles` 数组加入 `"dsh-download"`。
3. 刷新页面 / 重载 profile。若界面模块未更新，重开 DSH。

## 使用

### 给模型的工具

| 工具 | 说明 |
|---|---|
| `download_file` | 下载 HTTP(S) 文件到本机，界面实时显示进度。参数：`url`（必填）、`dest`、`fileName`、`overwrite`（默认 `false`）、`wait`（默认 `true`；`false` 立即返回任务 id） |
| `download_status` | `list` / `pause` / `resume` / `retry` / `cancel` / `remove` + `id`（完整或前 8 位） |

下载模型权重、数据集时优先用 `download_file`（可直接给 HuggingFace 等站点的 `/resolve/...` 直链），这样能拿到精确的百分比和 ETA。

### 外部渠道（Ollama / HuggingFace / pip）

不改变你的命令，照常 `ollama pull`、`hf download`、`pip install` 即可。插件每 1.2 秒扫描一次缓存目录，把正在增长的文件作为「外部渠道」任务显示：

- 拿不到远端总大小，所以进度条为不确定态，显示**已下载字节 + 速度**；
- 文件停止增长 6 秒或改名/消失后标「已完成」；
- 外部任务**只读**：面板里只能删除这条记录（不碰文件），暂停/取消/重试请到原命令操作；
- 外部任务不写入 `tasks.json`，插件重启后重新观察。

默认扫描目录（存在才扫）：

| 渠道 | 目录 / 文件 |
|---|---|
| Ollama | `~/.ollama/models/blobs`（`*-partial`） |
| HuggingFace | `$HF_HOME/hub`、`$HUGGINGFACE_HUB_CACHE`、`~/.cache/huggingface/hub`、`~/.hfcache/hub` |
| ModelScope | `~/.cache/modelscope/hub` |
| pip | `$PIP_CACHE_DIR/http-v2`、`%LOCALAPPDATA%/pip/cache/http-v2`、`~/.cache/pip/http-v2`、系统临时目录下的 `pip-unpack-*` / `pip-ephem-wheel-cache-*` / `pip-download-*` / `pip-build-*` |
| 其他 | `~/models` |

大小门槛默认 256 KiB（`watchMinBytes`），小于它的短下载不会出现。自定义目录见下。

## 配置

在 profile 的 `cordis.patch.yml` 里对 `dsh-download` 行加 `config`（覆盖合并）：

```yaml
- id: dsh-download
  config:
    watchStaleMs: 8000
    watchDirs:                        # 给了就替换默认监听目录
      - path: D:/models/hub
        source: HuggingFace
      - path: C:/Users/me/.ollama/models/blobs
        source: Ollama
    # extraDirs:                      # 或在默认目录之外追加
    #   - D:/hf-cache/hub
    # watchExternal: false            # 关掉外部监听
    # watchPip: false                 # 不扫 pip 临时目录
    # watchIntervalMs: 1500
    # watchMinBytes: 524288
    # defaultDir: D:/models           # download_file 默认保存目录
    # dataDir: C:/Users/me/.dsh/download-tracker
    # maxHistory: 60
    # stallTimeoutMs: 60000
    # connectTimeoutMs: 30000
    # allowRemote: false
```

## 本机 API

仅 loopback：

- `GET /api/dsh-download/tasks` — 任务快照
- `POST /api/dsh-download/{pause|resume|retry|cancel|remove}` — `{ "id": "..." }`
- `POST /api/dsh-download/clear` — `{}`

## 已知限制与取舍

- **子代理任务条样式**：为了让子代理的下载直接出现在它们任务条下面，本插件用 `tool.call.toolview` 的 `subagent` / `subagent_fork` 键、`priority: -20` 接管了渲染（覆盖了已有派发卡片 `-10`）。代价：原派发卡片（例如 `@eddyskywalker/dsh-chatgpt-subscription`）的结构化字段（路由/幂等键/边界等）不再显示，换成本插件的标题、描述、状态、可展开的任务说明与执行结果。没有下载时也保持本样式。
- **子代理匹配按名字**：下载任务按子代理短名挂到同名任务条下；不同分支的同名子代理可能共用一个条。
- **外部渠道是被动观察**：扫描间隔、最小字节数、缓存目录位置都会影响能否发现；pip 解包写入也会短暂算作外部任务；拿不到总量/剩余时间；不追踪不落盘到这些目录的下载（如 `curl -o` 到任意路径、`git clone`）。
- **外部任务不可控制**：只能删除记录。
- **不提供手动新建下载界面**；无全局并发队列与限速。
- 对话标题多数情况下取不到，面板显示对话 id 前 8 位。
- 仅面向本机 Web GUI；多用户/远程未适配。

更完整的实现说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 开发与测试

```bash
node --check index.js && node --check client.js && node --check external-watch.js
node test/host.test.mjs           # Host：下载/续传/暂停/重试/删除/归属/路由（20 项）
node test/external-watch.test.mjs # 外部监听：Ollama/HF 增长、收尾、只读语义（6 项）
npm test                          # 等同于上面两组
```

`test/live-server.mjs` 是给手工联调用的本地慢速下载源：

```bash
node test/live-server.mjs 8199 60
```

然后让模型调用 `download_file` 下载 `http://127.0.0.1:8199/live.bin` 即可在界面看到进度。

## License

[MIT](LICENSE)
