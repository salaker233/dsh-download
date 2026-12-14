/**
 * external-watch.js —— 外部下载渠道监听器。
 *
 * 盯住模型/包缓存目录里正在变大的文件（Ollama 的 `*-partial`、HuggingFace 的 `*.incomplete`、
 * pip 的 http 缓存 `.body` / `pip-*` 临时目录等），把它们作为「外部下载任务」交给 DownloadManager
 * 显示：已下载字节 / 速度 / 进度条。拿不到远端总大小，所以进度条是不确定态，完成以文件不再增长
 * 或改名/消失为准。
 *
 * 这些任务由外部进程（ollama / hf / pip）控制，面板只能「删除」这条记录，不能暂停/取消它们。
 */
import { readdir, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'

function expandHome(p) {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

const existsDir = async (p) => {
  try {
    return (await stat(p)).isDirectory()
  } catch {
    return false
  }
}

/** 根据路径认渠道名；用中文短标签。 */
export function detectSource(filePath, hint) {
  if (hint) return hint
  const p = String(filePath || '').toLowerCase()
  if (p.includes('ollama')) return 'Ollama'
  if (p.includes('huggingface') || p.includes('hfcache') || p.includes('hf_hub') || p.includes('hub\\models--') || p.includes('hub/models--') || p.includes('/xet/')) return 'HuggingFace'
  if (p.includes('modelscope')) return 'ModelScope'
  if (p.includes('pip-') || p.includes('\\pip\\') || p.includes('/pip/') || p.includes('pip\\cache') || p.includes('pip/cache') || p.endsWith('.body')) return 'pip'
  return '外部下载'
}

/** 默认盯的目录（只返回存在的）。 */
export async function defaultWatchDirs(env = process.env) {
  const candidates = []
  const add = (p, hint) => {
    if (p) candidates.push({ path: expandHome(p), hint })
  }
  add(join(homedir(), '.ollama', 'models', 'blobs'), 'Ollama')
  if (env.HF_HOME) add(join(env.HF_HOME, 'hub'), 'HuggingFace')
  if (env.HUGGINGFACE_HUB_CACHE) add(env.HUGGINGFACE_HUB_CACHE, 'HuggingFace')
  add(join(homedir(), '.cache', 'huggingface', 'hub'), 'HuggingFace')
  add(join(homedir(), '.hfcache', 'hub'), 'HuggingFace')
  add(join(homedir(), 'models'), '模型') // 用户常见的手动下载落点
  add(join(homedir(), '.cache', 'modelscope', 'hub'), 'ModelScope')
  if (env.PIP_CACHE_DIR) add(join(env.PIP_CACHE_DIR, 'http-v2'), 'pip')
  if (env.LOCALAPPDATA) add(join(env.LOCALAPPDATA, 'pip', 'cache', 'http-v2'), 'pip')
  add(join(homedir(), '.cache', 'pip', 'http-v2'), 'pip')
  const out = []
  const seen = new Set()
  for (const c of candidates) {
    if (seen.has(c.path)) continue
    seen.add(c.path)
    if (await existsDir(c.path)) out.push(c)
  }
  return out
}

/** pip 在系统临时目录下的解包/下载临时目录，形如 pip-unpack-* / pip-ephem-wheel-cache-* / pip-download-*。 */
async function pipTempDirs() {
  const out = []
  try {
    const entries = await readdir(tmpdir(), { withFileTypes: true })
    for (const e of entries) {
      if (!e.isDirectory()) continue
      if (/^pip-(unpack|ephem-wheel-cache|download|build)/i.test(e.name)) {
        out.push({ path: join(tmpdir(), e.name), hint: 'pip' })
      }
    }
  } catch {
    /* ignore */
  }
  return out
}

/**
 * 启动监听。返回 { stop(), scanOnce() }。
 * @param manager DownloadManager（需要 addExternal / updateExternal / finishExternal / get）
 * @param options { dirs?, intervalMs?, minBytes?, staleMs?, maxDepth?, maxFiles?, watchPip?, env? }
 */
export function startExternalWatcher(manager, options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : 1200
  const minBytes = Number.isFinite(options.minBytes) ? options.minBytes : 256 * 1024
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 6000
  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : 9
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : 6000
  const watchPip = options.watchPip !== false
  const env = options.env || process.env
  const explicitDirs =
    Array.isArray(options.dirs) && options.dirs.length > 0
      ? options.dirs
          .map((d) => (typeof d === 'string' ? { path: expandHome(d), hint: undefined } : d && d.path ? { path: expandHome(d.path), hint: d.source || d.hint } : null))
          .filter(Boolean)
      : null
  const closed = { value: false }
  let timer = null
  /** path -> { id, size, lastGrowth, mtimeMs } */
  const tracked = new Map()
  /** path -> timestamp until which we ignore this path (after user removed it) */
  const ignored = new Map()

  async function walk(root, dir, depth, sourceHint, out, budget) {
    if (out.length >= budget.max || closed.value) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (out.length >= budget.max || closed.value) return
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        if (depth >= maxDepth) continue
        if (e.name === 'node_modules' || e.name === '.git' || e.name === 'snapshots') continue
        await walk(root, p, depth + 1, sourceHint, out, budget)
        continue
      }
      if (!e.isFile()) continue // 跳过符号链接（HF snapshots 里都是链接）
      // 只 stat 候选名，避免每个缓存文件都点一次；
      // 候选：临时后缀 / HF incomplete / ollama partial / pip .body / pip 临时目录里的文件
      const name = e.name
      const likely =
        /\.(incomplete|part|tmp|download|crdownload|body)$/i.test(name) ||
        /-(partial)$/i.test(name) ||
        /\bpip-/i.test(root) ||
        sourceHint === 'pip'
      if (!likely) continue
      let st
      try {
        st = await stat(p)
      } catch {
        continue
      }
      if (!st.isFile()) continue
      out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs })
    }
  }

  async function tick() {
    if (closed.value) return
    let dirs
    if (explicitDirs) dirs = explicitDirs
    else {
      dirs = await defaultWatchDirs(env)
      // 允许额外显式追加的目录也一起看
      if (Array.isArray(options.extraDirs)) {
        for (const d of options.extraDirs) if (typeof d === 'string' && d) dirs = [...dirs, { path: expandHome(d), hint: undefined }]
      }
    }
    if (watchPip) dirs = [...dirs, ...(await pipTempDirs())]

    const now = Date.now()
    const budget = { max: maxFiles }
    const found = []
    const seenDirs = new Set()
    for (const d of dirs) {
      if (closed.value) break
      if (seenDirs.has(d.path)) continue
      seenDirs.add(d.path)
      if (!(await existsDir(d.path))) continue
      await walk(d.path, d.path, 0, d.hint, found, budget)
    }

    for (const f of found) {
      if (closed.value) return
      if (tracked.has(f.path)) continue
      const until = ignored.get(f.path)
      if (until !== undefined) {
        if (until > now) continue
        ignored.delete(f.path)
      }
      if (f.size < minBytes) continue
      // 只认正在写/刚写过的文件（mtime 足够新）；否则是早就下完的历史文件
      if (now - f.mtimeMs > Math.max(intervalMs * 4, 5000)) continue
      // 跳过我们自己的 .part（旁边有 .part.json）
      if (f.path.endsWith('.part')) {
        try {
          await stat(`${f.path}.json`)
          continue
        } catch {
          /* not ours */
        }
      }
      const id = manager.addExternal({
        path: f.path,
        fileName: basename(f.path),
        source: detectSource(f.path, detectHint(dirs, f.path)),
        downloaded: f.size,
        mtimeMs: f.mtimeMs,
      })
      if (id) tracked.set(f.path, { id, size: f.size, mtimeMs: f.mtimeMs, lastGrowth: now })
    }

    for (const [path, t] of [...tracked]) {
      if (closed.value) return
      const task = manager.get(t.id)
      if (!task) {
        // 用户删掉了这条记录：暂时别再捞回来
        tracked.delete(path)
        ignored.set(path, Date.now() + 15000)
        continue
      }
      if (task.status !== 'downloading') {
        tracked.delete(path)
        continue
      }
      let st = null
      try {
        st = await stat(path)
      } catch {
        st = null
      }
      if (!st || !st.isFile()) {
        // 改了名/被移走（下载完成）或消失了
        manager.finishExternal(t.id, 'done')
        tracked.delete(path)
        ignored.set(path, Date.now() + 30000)
        continue
      }
      if (st.size !== t.size) {
        const grew = st.size > t.size
        t.size = st.size
        t.mtimeMs = st.mtimeMs
        if (grew) t.lastGrowth = Date.now()
        manager.updateExternal(t.id, st.size)
      }
      if (Date.now() - t.lastGrowth >= staleMs) {
        manager.finishExternal(t.id, 'done')
        tracked.delete(path)
        ignored.set(path, Date.now() + 30000)
      }
    }
  }

  function detectHint(dirs, filePath) {
    let best = null
    for (const d of dirs) {
      if (filePath.startsWith(d.path) && d.hint) {
        if (!best || d.path.length > best.path.length) best = d
      }
    }
    return best ? best.hint : undefined
  }

  async function scanOnce() {
    if (scanning) return
    scanning = true
    try {
      await tick()
    } catch {
      /* 监听失败不打断主流程 */
    } finally {
      scanning = false
    }
  }
  let scanning = false

  function schedule() {
    if (closed.value) return
    timer = setTimeout(async () => {
      timer = null
      await scanOnce()
      if (!closed.value) schedule()
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }
  schedule()

  return {
    scanOnce,
    stop() {
      closed.value = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}
