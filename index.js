/**
 * dsh-download —— Host 半侧。
 *
 * 干四件事：
 *  1. 注册 download_file 工具：下载模型/大文件时走它，带进度记录；
 *  2. 注册 download_status 工具：看任务列表 / 取消某个任务；
 *  3. 把任务状态落到本机 JSON（~/.dsh/download-tracker/tasks.json），刷新页面不丢；
 *  4. 开 /api/dsh-download/* 路由给浏览器那半侧轮询。
 *
 * 浏览器半侧在 client.js：输入框下方进度条 + 侧边栏「下载」面板。
 */
import { createWriteStream, existsSync, statSync, mkdirSync } from 'node:fs'
import { constants, copyFile, link, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { startExternalWatcher } from './external-watch.js'

/** 路由前缀；client.js 里的 API 常量必须与它一致。 */
const ROUTE_PREFIX = '/api/dsh-download'
/** 单条请求体上限。 */
const MAX_BODY = 64 * 1024
/** 连接后多久没收到新数据就判失败（毫秒）。 */
const DEFAULT_STALL_TIMEOUT_MS = 60_000
/** 等响应头的超时（毫秒）。 */
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
/** 历史保留条数（不含进行中的任务）。 */
const DEFAULT_MAX_HISTORY = 60

export const inject = ['tools']

// ------------------------------------------------------------------ 工具函数

function isLoopback(req) {
  const address = req?.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function nowIso() {
  return new Date().toISOString()
}

function expandHome(p) {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

/** 文件名只留 basename，去掉 Windows 非法字符。 */
export function sanitizeFileName(name) {
  if (typeof name !== 'string') return null
  let value = name.trim()
  if (!value) return null
  // 只取最后一段，防路径穿越。
  value = value.split(/[\\/]/).filter(Boolean).pop() ?? ''
  try {
    value = decodeURIComponent(value)
  } catch {
    /* 保留原样 */
  }
  value = value.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim()
  value = value.replace(/^\.+/, '')
  if (!value || value === '.' || value === '..') return null
  if (value.length > 180) {
    const dot = value.lastIndexOf('.')
    const ext = dot > 0 && value.length - dot <= 16 ? value.slice(dot) : ''
    value = value.slice(0, 180 - ext.length) + ext
  }
  return value
}

/** 从 URL 路径里猜文件名。 */
export function fileNameFromUrl(url) {
  try {
    const u = new URL(url)
    const last = u.pathname.split('/').filter(Boolean).pop() ?? ''
    return sanitizeFileName(last)
  } catch {
    return null
  }
}

function fileNameFromDisposition(header) {
  if (typeof header !== 'string' || !header) return null
  let match = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(header)
  if (match) {
    try {
      return sanitizeFileName(decodeURIComponent(match[1].trim().replace(/^"|"$/g, '')))
    } catch {
      return sanitizeFileName(match[1])
    }
  }
  match = /filename\s*=\s*"([^"]+)"/i.exec(header) || /filename\s*=\s*([^;]+)/i.exec(header)
  return match ? sanitizeFileName(match[1].trim()) : null
}

function humanBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n
  let unit = ''
  for (const u of units) {
    value /= 1024
    unit = u
    if (value < 1024) break
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`
}

function humanEta(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—'
  const s = Math.round(seconds)
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const rem = s % 60
  if (m < 60) return rem ? `${m} 分 ${rem} 秒` : `${m} 分`
  const h = Math.floor(m / 60)
  return `${h} 小时 ${m % 60} 分`
}

function publicTask(task) {
  return {
    id: task.id,
    url: task.url,
    fileName: task.fileName,
    dest: task.dest,
    total: task.total,
    downloaded: task.downloaded,
    speed: task.speed,
    eta: task.eta,
    percent: task.percent,
    status: task.status,
    error: task.error,
    resumedFrom: task.resumedFrom ?? 0,
    createdAt: task.createdAt,
    startedAt: task.startedAt ?? null,
    updatedAt: task.updatedAt,
    finishedAt: task.finishedAt ?? null,
    elapsedMs: task.elapsedMs ?? null,
    sessionId: task.sessionId ?? null,
    rootSessionId: task.rootSessionId ?? null,
    agentName: task.agentName ?? null,
    agentShortName: task.agentShortName ?? null,
    parentAgentName: task.parentAgentName ?? null,
    isSubagent: task.isSubagent === true,
    conversationTitle: task.conversationTitle ?? null,
    destInput: task.destInput ?? null,
    fileNameInput: task.fileNameInput ?? null,
    overwrite: task.overwrite === true,
    // 外部渠道监听（ollama / hf / pip 缓存里正在增长的文件）
    external: task.external === true,
    externalSource: task.externalSource ?? null,
    source: task.external === true ? 'external' : 'tool',
  }
}

// ------------------------------------------------------------------ 下载管理

export class DownloadManager {
  constructor(options = {}) {
    this.dataDir = options.dataDir || join(homedir(), '.dsh', 'download-tracker')
    this.defaultDir = options.defaultDir || join(homedir(), 'Downloads')
    this.maxHistory = Number.isFinite(options.maxHistory) && options.maxHistory > 0 ? options.maxHistory : DEFAULT_MAX_HISTORY
    this.stallTimeoutMs = Number.isFinite(options.stallTimeoutMs) ? options.stallTimeoutMs : DEFAULT_STALL_TIMEOUT_MS
    this.connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) ? options.connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl || globalThis.fetch
    this.file = join(this.dataDir, 'tasks.json')
    /** @type {Array<any>} */
    this.tasks = []
    /** @type {Map<string, any>} */
    this.runtime = new Map()
    /** 正在写入的目标文件（防两个任务写同一个 .part） */
    this.activeTargets = new Set()
    /** 外部任务的速度估计：id -> {lastT,lastBytes,ema} */
    this._extSpeed = new Map()
    this.persistChain = Promise.resolve()
    this.persistTimer = null
    this.persistDirty = false
    this.loaded = false
  }

  // ---------------------------------------------------------- 持久化

  async load() {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tasks) ? parsed.tasks : []
      const changed = []
      for (const item of list) {
        if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue
        // 外部监听任务是瞬时观察，不跨进程恢复
        if (item.external === true) continue
        const task = { ...item }
        // 上次进程没收尾的任务，重启后标成失败（.part 还在，可续传）。
        if (task.status === 'downloading') {
          task.status = 'failed'
          task.error = '插件重启，下载被中断（.part 已保留，重新调用 download_file 可续传）'
          task.speed = 0
          task.eta = null
          task.finishedAt = task.finishedAt || nowIso()
          changed.push(task)
        }
        this.tasks.push(task)
      }
      this.prune()
      if (changed.length) await this.persistNow()
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        // 状态文件坏了就当空的，不拦下载。
      }
    }
  }

  prune() {
    const active = this.tasks.filter((t) => t.status === 'downloading' || t.status === 'paused')
    const finished = this.tasks
      .filter((t) => t.status !== 'downloading')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, this.maxHistory)
    const keep = new Set([...active, ...finished].map((t) => t.id))
    this.tasks = this.tasks.filter((t) => keep.has(t.id))
  }

  schedulePersist() {
    this.persistDirty = true
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistNow().catch(() => {})
    }, 1000)
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref()
  }

  persistNow() {
    this.persistDirty = false
    const run = async () => {
      try {
        await mkdir(this.dataDir, { recursive: true })
        this.prune()
        const payload = JSON.stringify({ version: 1, tasks: this.tasks.filter((t) => t.external !== true).map(publicTask) }, null, 2)
        const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
        await writeFile(tmp, payload, 'utf8')
        await rename(tmp, this.file)
      } catch {
        /* 状态写盘失败不该打断下载 */
      }
    }
    this.persistChain = this.persistChain.then(run, run)
    return this.persistChain
  }

  dispose() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    // 插件卸载时取消所有活动下载。
    for (const [, rt] of this.runtime) {
      try {
        rt.cancelRequested = true
        rt.controller.abort()
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------------------------------------------------- 查询 / 控制

  snapshot() {
    return this.tasks
      .slice()
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(publicTask)
  }

  get(id) {
    return this.tasks.find((t) => t.id === id) || null
  }

  /** 支持完整 id 或短前缀（列表里显示的是前 8 位）。 */
  find(idOrPrefix) {
    const key = typeof idOrPrefix === 'string' ? idOrPrefix.trim() : ''
    if (!key) return null
    return this.get(key) || this.tasks.find((t) => t.id.startsWith(key)) || null
  }

  _makeRuntime() {
    return {
      controller: new AbortController(),
      cancelRequested: false,
      pauseRequested: false,
      removed: false,
      final: false,
      samples: [],
      measuredSpeed: 0,
      stallTimer: null,
      connectTimer: null,
    }
  }

  /** 暂停：中止网络流，保留 .part 与伴随元数据，稍后可从断点继续。 */
  pause(id) {
    const rt = this.runtime.get(id)
    if (!rt || rt.final) return false
    if (rt.cancelRequested || rt.pauseRequested) return false
    rt.pauseRequested = true
    try {
      rt.controller.abort()
    } catch {
      /* ignore */
    }
    return true
  }

  /** 取消：正在下载或已暂停的任务都可取消；保留 .part 可供重试。 */
  cancel(id) {
    const rt = this.runtime.get(id)
    if (rt && !rt.final) {
      rt.cancelRequested = true
      rt.pauseRequested = false
      try {
        rt.controller.abort()
      } catch {
        /* ignore */
      }
      return true
    }
    const task = this.get(id)
    if (task && task.status === 'paused') {
      task.status = 'cancelled'
      task.error = '已取消（.part 已保留，可续传）'
      task.speed = 0
      task.eta = null
      task.updatedAt = nowIso()
      task.finishedAt = task.updatedAt
      this.persistNow().catch(() => {})
      return true
    }
    return false
  }

  // ---------------------------------------------------------- 外部渠道任务（只观察，不控制）

  addExternal({ path, fileName, source, downloaded }) {
    let key = ''
    for (let i = 0; i < path.length; i++) key += path[i]
    const id = `ext-${createHash('sha1').update(key).digest('hex').slice(0, 12)}`
    const existing = this.get(id)
    if (existing) return id
    const now = nowIso()
    const task = {
      id,
      url: null,
      fileName: fileName || 'download',
      dest: path,
      total: null,
      downloaded: typeof downloaded === 'number' ? downloaded : 0,
      speed: 0,
      eta: null,
      percent: null,
      status: 'downloading',
      error: null,
      resumedFrom: 0,
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      external: true,
      externalSource: source || '外部下载',
      sessionId: null,
      rootSessionId: null,
      agentName: null,
      agentShortName: null,
      parentAgentName: null,
      isSubagent: false,
      conversationTitle: null,
    }
    this.tasks.push(task)
    this.prune()
    this._extSpeed.set(id, { lastT: Date.now(), lastBytes: task.downloaded, ema: 0 })
    return id
  }

  updateExternal(id, downloaded) {
    const task = this.get(id)
    if (!task || task.external !== true || task.status !== 'downloading') return
    const now = Date.now()
    let sp = this._extSpeed.get(id)
    if (!sp) {
      sp = { lastT: now, lastBytes: downloaded, ema: 0 }
      this._extSpeed.set(id, sp)
    }
    const dt = (now - sp.lastT) / 1000
    if (downloaded < sp.lastBytes) {
      // 文件被重写变小：重置速度
      sp.ema = 0
      sp.lastT = now
      sp.lastBytes = downloaded
    } else if (dt >= 0.25) {
      const inst = (downloaded - sp.lastBytes) / dt
      sp.ema = sp.ema > 0 ? sp.ema * 0.6 + inst * 0.4 : inst
      sp.lastT = now
      sp.lastBytes = downloaded
    }
    task.downloaded = downloaded
    task.speed = Math.max(0, Math.round(sp.ema))
    task.updatedAt = nowIso()
  }

  finishExternal(id, status = 'done') {
    const task = this.get(id)
    if (!task || task.external !== true) return
    if (task.status !== 'downloading') return
    task.status = status === 'failed' ? 'failed' : 'done'
    task.speed = 0
    task.eta = null
    task.error = null
    task.finishedAt = nowIso()
    task.updatedAt = task.finishedAt
    this._extSpeed.delete(id)
  }

  /** 继续 / 重试：暂停、失败、已取消的任务都从断点（.part）接着下。 */
  resume(id) {
    const task = this.get(id)
    if (!task) throw new Error(`没找到这个任务：${id}`)
    if (task.external === true) throw new Error('外部下载由原命令控制（ollama / hf / pip 等），面板里只能删除这条记录')
    if (task.status === 'downloading') throw new Error('这个任务正在下载中')
    if (task.status === 'done') throw new Error('这个任务已经下载完成了，不需要重试')
    task.status = 'downloading'
    task.error = null
    task.speed = 0
    task.eta = null
    task.finishedAt = null
    task.updatedAt = nowIso()
    const input = {
      url: task.url,
      exactFile: task.dest ?? undefined,
      dest: task.destInput ?? undefined,
      fileName: task.fileNameInput ?? undefined,
      overwrite: task.overwrite === true,
    }
    this.schedulePersist()
    return this._begin(task, this._makeRuntime(), input)
  }

  /** 删除单个任务：正在下载的会先中止；连同它的 .part 和伴随元数据一起清掉。 */
  async remove(id) {
    const task = this.get(id)
    if (!task) return { removed: false, error: `没找到这个任务：${id}` }
    if (task.external === true) {
      // 只移除观察记录，绝不碰外部进程正在写的文件
      this.tasks = this.tasks.filter((t) => t.id !== id)
      this._extSpeed.delete(id)
      await this.persistNow().catch(() => {})
      return { removed: true, id: task.id, fileName: task.fileName }
    }
    const rt = this.runtime.get(id)
    this.tasks = this.tasks.filter((t) => t.id !== id)
    if (rt && !rt.final) {
      rt.removed = true
      rt.cancelRequested = true
      rt.pauseRequested = false
      try {
        rt.controller.abort()
      } catch {
        /* ignore */
      }
    }
    const partPath = task.dest ? `${task.dest}.part` : null
    if (rt && !rt.final && rt.done) {
      rt.done.then(
        () => this._removePartFiles(partPath).catch(() => {}),
        () => this._removePartFiles(partPath).catch(() => {}),
      )
    } else {
      await this._removePartFiles(partPath).catch(() => {})
    }
    await this.persistNow().catch(() => {})
    return { removed: true, id: task.id, fileName: task.fileName }
  }

  clearFinished() {
    const before = this.tasks.length
    this.tasks = this.tasks.filter((t) => t.status === 'downloading' || t.status === 'paused')
    const removed = before - this.tasks.length
    if (removed > 0) this.persistNow().catch(() => {})
    return removed
  }

  // ---------------------------------------------------------- 启动下载

  start(input = {}) {
    const url = String(input.url ?? '').trim()
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new Error(`URL 不合法：${url || '（空）'}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('只支持 http/https 链接')
    }
    const now = nowIso()
    const nameHint = sanitizeFileName(input.fileName) || fileNameFromUrl(url)
    const owner = input.owner && typeof input.owner === 'object' ? input.owner : {}
    const task = {
      id: randomUUID(),
      url: parsed.toString(),
      fileName: nameHint || 'download.bin',
      dest: null,
      total: null,
      downloaded: 0,
      speed: 0,
      eta: null,
      percent: null,
      status: 'downloading',
      error: null,
      resumedFrom: 0,
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      // 归属：哪个对话（子代理的话挂到根对话下，并记住子代理名字）
      sessionId: owner.sessionId ?? null,
      rootSessionId: owner.rootSessionId ?? owner.sessionId ?? null,
      agentName: owner.agentName ?? null,
      agentShortName: owner.agentShortName ?? owner.agentName ?? null,
      parentAgentName: owner.parentAgentName ?? null,
      isSubagent: owner.isSubagent === true,
      conversationTitle: owner.conversationTitle ?? null,
      // 原始参数（重试/继续时要用）
      destInput: typeof input.dest === 'string' ? input.dest : null,
      fileNameInput: typeof input.fileName === 'string' ? input.fileName : null,
      overwrite: input.overwrite === true,
    }
    this.tasks.push(task)
    this.prune()
    this.schedulePersist()
    return this._begin(task, this._makeRuntime(), input)
  }

  _begin(task, rt, input) {
    let resolveDone
    const done = new Promise((resolve) => {
      resolveDone = resolve
    })
    rt.resolveDone = resolveDone
    rt.done = done
    this.runtime.set(task.id, rt)
    this._run(task, rt, input).then(
      () => this._finishRuntime(task, rt),
      (error) => {
        // _run 自己应该处理掉所有错误；兜底避免未处理拒绝。
        if (!rt.final) {
          this.fail(task, rt, error instanceof Error ? error.message : String(error))
          this._finishRuntime(task, rt)
        }
      },
    )
    return { task: publicTask(task), done, id: task.id }
  }

  _finishRuntime(task, rt) {
    if (rt.final) return
    rt.final = true
    if (rt.stallTimer) clearTimeout(rt.stallTimer)
    if (rt.connectTimer) clearTimeout(rt.connectTimer)
    rt.stallTimer = null
    rt.connectTimer = null
    this.runtime.delete(task.id)
    this.persistNow().catch(() => {})
    rt.resolveDone(publicTask(task))
  }

  fail(task, rt, message) {
    if (rt.cancelRequested) {
      task.status = 'cancelled'
      task.error = '已取消（.part 已保留，可续传）'
      task.speed = 0
      task.eta = null
      task.updatedAt = nowIso()
      task.finishedAt = task.updatedAt
    } else if (rt.pauseRequested) {
      task.status = 'paused'
      task.error = null
      task.speed = 0
      task.eta = null
      task.updatedAt = nowIso()
      task.finishedAt = null
    } else {
      task.status = 'failed'
      task.error = message || '下载失败'
      task.speed = 0
      task.eta = null
      task.updatedAt = nowIso()
      task.finishedAt = task.updatedAt
    }
  }

  _resolveTargets(destInput, name, asDir = false) {
    let dest = typeof destInput === 'string' ? destInput.trim() : ''
    const explicitFile =
      !asDir &&
      Boolean(dest) &&
      !/[\\/]$/.test(dest) &&
      !(existsSync(expandHome(dest)) && statSync(expandHome(dest)).isDirectory())
    if (!dest) {
      dest = this.defaultDir
    } else {
      dest = expandHome(dest)
      if (!isAbsolute(dest)) dest = resolve(this.defaultDir, dest)
    }
    if (explicitFile) {
      // dest 当成完整文件路径
      return { filePath: dest, dir: dirname(dest), fileName: basename(dest) }
    }
    // dest 是目录
    return { filePath: join(dest, name), dir: dest, fileName: name }
  }

  async _readPartMeta(partPath) {
    try {
      return JSON.parse(await readFile(`${partPath}.json`, 'utf8'))
    } catch {
      return null
    }
  }

  async _writePartMeta(partPath, meta) {
    try {
      await writeFile(`${partPath}.json`, JSON.stringify(meta), 'utf8')
    } catch {
      /* 元数据写失败不影响本次下载，只是下次不能续传 */
    }
  }

  async _removePartFiles(partPath) {
    if (!partPath) return
    await rm(partPath, { force: true }).catch(() => {})
    await rm(`${partPath}.json`, { force: true }).catch(() => {})
  }

  /** 正常收尾：overwrite=false 时用硬链接「不覆盖地」占住目标名；冲突就失败保留 .part。 */
  async _finalize(partPath, targetPath, overwrite) {
    const conflictMessage = `目标文件已存在：${targetPath}（下载期间被创建，未覆盖；.part 已保留，可续传）`
    if (overwrite === true) {
      await rm(targetPath, { force: true })
      await rename(partPath, targetPath)
    } else {
      try {
        await link(partPath, targetPath)
      } catch (error) {
        if (error && error.code === 'EEXIST') {
          throw new Error(conflictMessage)
        }
        // 某些文件系统不支持硬链接：退回独占复制兜底
        try {
          await copyFile(partPath, targetPath, constants.COPYFILE_EXCL)
        } catch (copyError) {
          if (copyError && copyError.code === 'EEXIST') throw new Error(conflictMessage)
          throw copyError
        }
      }
      await rm(partPath, { force: true })
    }
    await rm(`${partPath}.json`, { force: true }).catch(() => {})
  }

  async _run(task, rt, input) {
    const signal = rt.controller.signal
    let partPath = null
    let fileStream = null
    let reservedKey = null
    const releaseTarget = () => {
      if (reservedKey) {
        this.activeTargets.delete(reservedKey)
        reservedKey = null
      }
    }
    const reserveTarget = (filePath) => {
      if (reservedKey) this.activeTargets.delete(reservedKey)
      const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath
      if (this.activeTargets.has(key)) {
        reservedKey = null
        throw new Error(`同一个目标文件已有下载在进行：${filePath}`)
      }
      this.activeTargets.add(key)
      reservedKey = key
    }
    const cancelBody = async (response) => {
      try {
        await response.body?.cancel()
      } catch {
        /* ignore */
      }
    }
    try {
      const startTime = Date.now()
      mkdirSync(this.defaultDir, { recursive: true })
      const explicitFileName = sanitizeFileName(input.fileName)
      const explicitName = explicitFileName || fileNameFromUrl(task.url)
      // 继续/重试时直接给出最终文件路径（exactFile），不再按目录重新解析。
      const exactFile = typeof input.exactFile === 'string' && input.exactFile.trim() ? input.exactFile.trim() : null
      // 同时给了 fileName：把 dest 当作目录（哪怕目录还不存在、末尾没带斜杠）。
      let target = exactFile
        ? { filePath: exactFile, dir: dirname(exactFile), fileName: basename(exactFile) }
        : this._resolveTargets(input.dest, explicitName || 'download.bin', Boolean(explicitFileName))
      const targetFixed = Boolean(explicitName) || Boolean(exactFile)
      if (!exactFile && !explicitName && input.dest && !/[\\/]$/.test(String(input.dest).trim())) {
        // dest 明确给了文件名，但实际文件名要等响应头
        const abs = expandHome(String(input.dest).trim())
        const filePath = isAbsolute(abs) ? abs : resolve(this.defaultDir, abs)
        target = { filePath, dir: dirname(filePath), fileName: basename(filePath) }
      }
      if (input.overwrite !== true && existsSync(target.filePath) && statSync(target.filePath).isFile()) {
        throw new Error(`目标文件已存在：${target.filePath}（要覆盖请传 overwrite: true）`)
      }
      await mkdir(target.dir, { recursive: true })
      if (targetFixed) reserveTarget(target.filePath)

      // 判断是否存在「属于这个 URL」的可续传 .part（需要伴随元数据文件）
      let start = 0
      let rangeRequested = false
      let resumeMeta = null
      if (targetFixed) {
        partPath = `${target.filePath}.part`
        try {
          const st = await stat(partPath)
          if (st.isFile() && st.size > 0) {
            const meta = await this._readPartMeta(partPath)
            if (meta && meta.url === task.url) {
              start = st.size
              rangeRequested = true
              resumeMeta = meta
            } else {
              // 无主/别的 URL 留下的 .part：不能拿来拼，删掉重下
              await this._removePartFiles(partPath)
            }
          }
        } catch {
          /* 没有旧 part */
        }
      }

      const baseHeaders = { 'Accept-Encoding': 'identity', 'User-Agent': 'dsh-download/1.0' }
      const fetchOnce = async (withRange, bytes) => {
        const h = { ...baseHeaders }
        if (withRange) h.Range = `bytes=${bytes}-`
        return this.fetchImpl(task.url, { method: 'GET', headers: h, redirect: 'follow', signal })
      }

      // 等响应头超时（只作用在第一次请求）
      let connectTimedOut = false
      rt.connectTimedOut = false
      rt.connectTimer = setTimeout(() => {
        connectTimedOut = true
        rt.connectTimedOut = true
        try {
          rt.controller.abort()
        } catch {
          /* ignore */
        }
      }, this.connectTimeoutMs)

      let response
      try {
        response = await fetchOnce(rangeRequested, start)
      } catch (error) {
        if (connectTimedOut) throw new Error(`连接超时：${this.connectTimeoutMs / 1000} 秒内没等到响应`)
        throw error
      }
      clearTimeout(rt.connectTimer)
      rt.connectTimer = null

      let total = null
      let valid = false
      let targetCommitted = targetFixed
      const restartFresh = async () => {
        await cancelBody(response)
        await this._removePartFiles(partPath)
        start = 0
        rangeRequested = false
        resumeMeta = null
        response = await fetchOnce(false)
      }

      for (let attempt = 0; attempt < 5; attempt++) {
        // 416：.part 已经对不上（比如比远端还长），删掉重下
        if (response.status === 416 && rangeRequested) {
          await restartFresh()
          continue
        }
        if (!response.ok) {
          let detail = ''
          try {
            detail = (await response.text()).slice(0, 200).replace(/\s+/g, ' ').trim()
          } catch {
            /* ignore */
          }
          throw new Error(`服务器返回 ${response.status} ${response.statusText || ''}${detail ? `：${detail}` : ''}`.trim())
        }
        // 响应头到手后再确定最终文件名（URL 里没名字、也没显式 fileName 时）
        if (!targetCommitted) {
          const fromDisposition = fileNameFromDisposition(response.headers.get('content-disposition'))
          const fromFinalUrl = fileNameFromUrl(response.url || task.url)
          const chosen = sanitizeFileName(input.fileName) || fromDisposition || fromFinalUrl || 'download.bin'
          if (input.dest && !/[\\/]$/.test(String(input.dest).trim())) {
            const abs = expandHome(String(input.dest).trim())
            const filePath = isAbsolute(abs) ? abs : resolve(this.defaultDir, abs)
            target = { filePath, dir: dirname(filePath), fileName: basename(filePath) }
          } else {
            target = this._resolveTargets(input.dest, chosen)
          }
          if (input.overwrite !== true && existsSync(target.filePath) && statSync(target.filePath).isFile()) {
            await cancelBody(response)
            throw new Error(`目标文件已存在：${target.filePath}（要覆盖请传 overwrite: true）`)
          }
          await mkdir(target.dir, { recursive: true })
          reserveTarget(target.filePath)
          partPath = `${target.filePath}.part`
          targetCommitted = true
          start = 0
        }

        const status = response.status
        const cl = response.headers.get('content-length')
        if (status === 206) {
          const cr = response.headers.get('content-range')
          const m = cr ? /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(cr) : null
          const respEtag = response.headers.get('etag')
          const respLm = response.headers.get('last-modified')
          const validatorsMatch = (meta) => {
            if (!meta) return false
            if (meta.etag != null || meta.lastModified != null) {
              if (meta.etag != null && respEtag !== meta.etag) return false
              if (meta.lastModified != null && respLm !== meta.lastModified) return false
              return true
            }
            // 没有任何校验器时，只能靠总大小兜底（弱一些，但比盲拼好）
            return meta.total != null
          }
          const crTotal = m && m[3] !== '*' ? Number(m[3]) : null
          let mismatch = !rangeRequested || !m || Number(m[1]) !== start || !validatorsMatch(resumeMeta)
          if (!mismatch && resumeMeta && resumeMeta.total != null && crTotal != null && resumeMeta.total !== crTotal) mismatch = true
          if (mismatch) {
            // 远端内容可能变了 / .part 来历不明：不能拼，删掉从头下
            await restartFresh()
            continue
          }
          const rangeStart = Number(m[1])
          if (crTotal != null) total = crTotal
          else if (cl && /^\d+$/.test(cl.trim())) total = rangeStart + Number(cl)
          else total = null
        } else {
          start = 0
          total = cl != null && /^\d+$/.test(cl.trim()) ? Number(cl) : null
        }
        if (total != null && (!Number.isFinite(total) || total < 0)) total = null
        valid = true
        break
      }
      if (!valid) throw new Error('下载失败：服务器反复返回异常的响应')

      task.fileName = target.fileName
      task.dest = target.filePath
      task.total = total
      task.downloaded = start
      task.resumedFrom = start
      task.percent = total ? Math.min(100, (start / total) * 100) : null
      task.updatedAt = nowIso()
      rt.samples = [{ t: Date.now(), bytes: start }]

      if (!response.body) throw new Error('服务器没有返回响应体')

      // 写伴随元数据：以后续传要核对它属于这个 URL、远端没变
      await this._writePartMeta(partPath, {
        url: task.url,
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
        total: total ?? null,
        updatedAt: nowIso(),
      })

      fileStream = createWriteStream(partPath, { flags: start > 0 ? 'a' : 'w' })
      let received = 0
      const self = this
      const progress = new Transform({
        transform(chunk, _encoding, callback) {
          if (signal.aborted) {
            callback(new Error('aborted'))
            return
          }
          received += chunk.length
          const downloaded = start + received
          task.downloaded = downloaded
          self._updateSpeed(task, rt, downloaded)
          self._armStall(task, rt)
          self.schedulePersist()
          callback(null, chunk)
        },
      })

      this._armStall(task, rt)
      await pipeline(Readable.fromWeb(response.body), progress, fileStream)
      if (rt.stallTimer) {
        clearTimeout(rt.stallTimer)
        rt.stallTimer = null
      }

      if (signal.aborted) {
        throw new Error('aborted')
      }
      if (task.total != null && task.downloaded < task.total) {
        throw new Error(`连接提前结束：已下载 ${humanBytes(task.downloaded)} / ${humanBytes(task.total)}（.part 已保留，可续传）`)
      }

      // 落成最终文件（不覆盖模式在收尾时再原子占位，防下载期间目标被新建）
      await this._finalize(partPath, target.filePath, input.overwrite === true)

      task.status = 'done'
      task.percent = 100
      task.speed = 0
      task.eta = null
      task.error = null
      task.total = task.total ?? task.downloaded
      task.updatedAt = nowIso()
      task.finishedAt = task.updatedAt
      task.elapsedMs = Date.now() - startTime
    } catch (error) {
      if (rt.stallTimer) {
        clearTimeout(rt.stallTimer)
        rt.stallTimer = null
      }
      if (rt.connectTimer) {
        clearTimeout(rt.connectTimer)
        rt.connectTimer = null
      }
      let message = error instanceof Error ? error.message : String(error)
      if (error && error.name === 'AbortError') {
        if (rt.cancelRequested) message = '已取消'
        else if (rt.stalled) message = `下载超时：${this.stallTimeoutMs / 1000} 秒没收到新数据（.part 已保留，可续传）`
        else message = '下载被中断'
      }
      if (rt.stalled && !rt.cancelRequested) {
        message = `下载超时：${this.stallTimeoutMs / 1000} 秒没收到新数据（.part 已保留，可续传）`
      }
      if (rt.connectTimedOut && !rt.cancelRequested) {
        message = `连接超时：${this.connectTimeoutMs / 1000} 秒内没等到响应`
      }
      this.fail(task, rt, message)
    } finally {
      releaseTarget()
    }
  }

  _armStall(task, rt) {
    if (rt.stallTimer) clearTimeout(rt.stallTimer)
    rt.stallTimer = setTimeout(() => {
      rt.stalled = true
      try {
        rt.controller.abort()
      } catch {
        /* ignore */
      }
    }, this.stallTimeoutMs)
    if (typeof rt.stallTimer.unref === 'function') rt.stallTimer.unref()
  }

  _updateSpeed(task, rt, downloaded) {
    const t = Date.now()
    const samples = rt.samples
    samples.push({ t, bytes: downloaded })
    while (samples.length > 2 && t - samples[0].t > 2500) samples.shift()
    if (samples.length >= 2) {
      const dt = (t - samples[0].t) / 1000
      if (dt >= 0.2) {
        const speed = (downloaded - samples[0].bytes) / dt
        if (Number.isFinite(speed) && speed >= 0) rt.measuredSpeed = speed
      }
    }
    task.speed = Math.round(rt.measuredSpeed)
    if (task.total != null) {
      task.percent = Math.min(100, (downloaded / task.total) * 100)
      task.eta = task.speed > 0 ? Math.max(0, Math.ceil((task.total - downloaded) / task.speed)) : null
    } else {
      task.percent = null
      task.eta = null
    }
    task.updatedAt = new Date(t).toISOString()
  }
}

// ------------------------------------------------------------------ 插件入口

function pickSessionTitle(session) {
  try {
    const candidates = [session?.title, session?.meta?.title, typeof session?.getTitle === 'function' ? session.getTitle() : undefined]
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) return c.trim()
    }
  } catch {
    /* ignore */
  }
  return null
}

/** 从工具执行上下文里认出调用者：哪个会话、是不是子代理、子代理叫什么。 */
export function resolveOwner(ctx, execution) {
  const agent = execution?.agent
  const session = agent?.session
  const sessionId = session?.id ? String(session.id) : agent?.id ? String(agent.id) : null
  let rootSessionId = sessionId
  let agentName = 'lead'
  let parentAgentName = null
  let isSubagent = false
  let rootTitle = null
  const conversationTitle = pickSessionTitle(session)
  try {
    const subs = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
    if (subs && agent) {
      if (typeof subs.namesOf === 'function') {
        try {
          const names = subs.namesOf(agent)
          if (names && typeof names.self === 'string') {
            agentName = names.self
            parentAgentName = typeof names.parent === 'string' ? names.parent : null
            if (names.parent !== undefined) isSubagent = true
          }
        } catch {
          /* ignore */
        }
      }
      if (typeof subs.rootOf === 'function') {
        try {
          const root = subs.rootOf(agent)
          const rid = root?.session?.id ? String(root.session.id) : root?.id ? String(root.id) : null
          if (rid) {
            rootSessionId = rid
            if (rid !== sessionId) isSubagent = true
            rootTitle = pickSessionTitle(root?.session)
          }
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
  const agentShortName =
    typeof agentName === 'string' && agentName.includes('/') ? agentName.split('/').filter(Boolean).pop() : agentName
  return {
    sessionId,
    rootSessionId,
    agentName,
    agentShortName: agentShortName || null,
    parentAgentName,
    isSubagent,
    conversationTitle: rootTitle || conversationTitle || null,
  }
}

export function apply(ctx, config = {}) {
  const manager = new DownloadManager({
    dataDir: typeof config.dataDir === 'string' && config.dataDir ? config.dataDir : undefined,
    defaultDir: typeof config.defaultDir === 'string' && config.defaultDir ? config.defaultDir : undefined,
    maxHistory: config.maxHistory,
    stallTimeoutMs: config.stallTimeoutMs,
    connectTimeoutMs: config.connectTimeoutMs,
  })
  const allowRemote = config.allowRemote === true

  ctx.effect(() => () => manager.dispose(), 'dsh-download: manager')
  manager.load().catch(() => {})

  // 外部下载渠道监听（Ollama / HuggingFace / pip 缓存里正在增长的文件）
  const watcher =
    config.watchExternal === false
      ? null
      : startExternalWatcher(manager, {
          dirs: Array.isArray(config.watchDirs) ? config.watchDirs : undefined,
          extraDirs: Array.isArray(config.extraDirs) ? config.extraDirs : undefined,
          intervalMs: config.watchIntervalMs,
          minBytes: config.watchMinBytes,
          staleMs: config.watchStaleMs,
          watchPip: config.watchPip,
        })
  ctx.effect(() => () => {
    if (watcher) watcher.stop()
  }, 'dsh-download: external watcher')

  // ------------------------------------------------------------ 工具：download_file
  ctx.effect(() =>
    ctx.tools.register({
      name: 'download_file',
      description:
        '带进度条的下载：把 HTTP(S) 文件（模型权重、安装包、数据集等）流式下载到本机，DSH Web 界面的下载进度条 /「下载任务」面板会实时显示进度。下载模型、权重、数据集等大文件时优先使用本工具，而不是用 curl/wget 直接下载。支持断点续传（暂停、失败或取消后可重新调用，或用 download_status 的 resume/retry 从 .part 接着下）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要下载的 http/https 链接。' },
          dest: {
            type: 'string',
            description: '保存位置：一个目录（以 / 或 \\ 结尾、已存在的目录、或同时传了 fileName 时），或完整文件路径；不填默认下到 ~/Downloads。相对路径相对 ~/Downloads。',
          },
          fileName: { type: 'string', description: '保存的文件名；不填就从 URL / Content-Disposition 推断。' },
          overwrite: { type: 'boolean', description: '目标文件已存在时是否覆盖，默认 false（直接报错，不覆盖）。' },
          wait: { type: 'boolean', description: '是否等下载完成才返回，默认 true；传 false 立即返回任务 id（后台继续下）。' },
        },
        required: ['url'],
      },
      output: {
        schema: { type: 'string' },
        render(_args, value) {
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args = {}, execution = {}) {
        const owner = resolveOwner(ctx, execution)
        const { task, done } = manager.start({ ...args, owner })
        if (args.wait === false) {
          return `已在后台开始下载：${task.fileName}\n任务 id：${task.id}\n进度看 Web 界面的下载条或「下载」面板。`
        }
        const final = await done
        if (final.status === 'done') {
          const seconds = final.elapsedMs ? Math.round(final.elapsedMs / 1000) : null
          return `下载完成：${final.fileName}\n保存位置：${final.dest}\n大小：${humanBytes(final.downloaded)}（${final.downloaded} 字节）${seconds != null ? `\n用时：${humanEta(seconds)}` : ''}`
        }
        if (final.status === 'cancelled') {
          return `下载已取消：${final.fileName}\n${final.error ?? ''}`
        }
        if (final.status === 'paused') {
          return `下载已暂停：${final.fileName}（已下 ${humanBytes(final.downloaded)}${final.total != null ? ` / ${humanBytes(final.total)}` : ''}）\n继续用 download_status action=resume，任务 id：${final.id}`
        }
        return `下载失败：${final.fileName}\n原因：${final.error ?? '未知错误'}\n目标：${final.dest ?? '（未确定）'}`
      },
    }),
  )

  // ------------------------------------------------------------ 工具：download_status
  ctx.effect(() =>
    ctx.tools.register({
      name: 'download_status',
      description:
        '下载任务管理器：查看任务列表（进度/状态/速度/属于哪个对话或子代理），或管理某个任务：pause 暂停、resume 继续、retry 重试、cancel 取消、remove 删除。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'pause', 'resume', 'retry', 'cancel', 'remove'],
            description: 'list 看列表（默认）；pause 暂停；resume 继续（暂停的）/ retry 重试（失败或取消的）；cancel 取消；remove 删除任务并清掉 .part。',
          },
          id: { type: 'string', description: 'pause/resume/retry/cancel/remove 时必填：任务 id（完整 id 或前 8 位）。' },
          wait: { type: 'boolean', description: 'resume/retry 时是否等下载完成才返回，默认 true；false 则立即返回。' },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'string' },
        render(_args, value) {
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args = {}) {
        const action = String(args.action ?? 'list')
        if (action === 'list') {
          const tasks = manager.snapshot()
          if (tasks.length === 0) return '现在没有下载任务。'
          const stateText = { downloading: '下载中', paused: '已暂停', done: '已完成', cancelled: '已取消', failed: '失败' }
          const lines = tasks.map((t) => {
            const state = stateText[t.status] || t.status
            const pct = t.percent != null ? ` ${t.percent.toFixed(1)}%` : ''
            const size = `${humanBytes(t.downloaded)}${t.total != null ? ` / ${humanBytes(t.total)}` : ''}`
            const speed = t.status === 'downloading' && t.speed ? ` ${humanBytes(t.speed)}/s` : ''
            const eta = t.status === 'downloading' && t.eta != null ? ` 剩余${humanEta(t.eta)}` : ''
            const owner = t.external ? `外部渠道 ${t.externalSource || ''}`.trim() : t.isSubagent ? `子代理 ${t.agentName || '?'}` : '主会话'
            const conv = t.external ? '' : t.conversationTitle || (t.rootSessionId ? `对话 ${String(t.rootSessionId).slice(0, 12)}` : '对话未知')
            return `- [${t.id.slice(0, 8)}] ${state} ${t.fileName}${pct}（${size}${speed}${eta}）· ${owner}${conv ? ` · ${conv}` : ''}${t.error ? ` — ${t.error}` : ''}`
          })
          return `下载任务 ${tasks.length} 个：\n${lines.join('\n')}`
        }
        const id = String(args.id ?? '')
        if (!id) throw new Error(`${action} 任务要带 id`)
        const task = manager.find(id)
        if (!task) return `没找到这个任务：${id}`
        if (action === 'pause') {
          const ok = manager.pause(task.id)
          return ok ? `已暂停：${task.fileName}（.part 已保留，可继续）` : `这个任务不在下载中：${task.fileName}`
        }
        if (action === 'cancel') {
          const ok = manager.cancel(task.id)
          return ok ? `已取消：${task.fileName}` : `这个任务不能取消（状态：${task.status}）：${task.fileName}`
        }
        if (action === 'remove') {
          const r = await manager.remove(task.id)
          return r.removed ? `已删除任务和它的临时文件：${task.fileName}` : `没找到这个任务：${id}`
        }
        if (action === 'resume' || action === 'retry') {
          let started
          try {
            started = manager.resume(task.id)
          } catch (error) {
            return `没能${action === 'resume' ? '继续' : '重试'}：${error instanceof Error ? error.message : String(error)}`
          }
          if (args.wait === false) return `已在后台继续下载：${started.task.fileName}\n任务 id：${started.task.id}`
          const final = await started.done
          if (final.status === 'done') return `下载完成：${final.fileName}\n保存位置：${final.dest}\n大小：${humanBytes(final.downloaded)}`
          if (final.status === 'paused') return `下载已暂停：${final.fileName}`
          if (final.status === 'cancelled') return `下载已取消：${final.fileName}`
          return `下载失败：${final.fileName}\n原因：${final.error ?? '未知错误'}`
        }
        throw new Error(`不认识的动作：${action}`)
      },
    }),
  )

  // ------------------------------------------------------------ 路由
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.get('webServer')
    if (!webServer) return
    ctx.effect(() =>
      webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        async handler(req, res) {
          const send = (status, body) => {
            const payload = JSON.stringify(body)
            res.statusCode = status
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.setHeader('Cache-Control', 'no-store')
            res.end(payload)
          }
          try {
            if (!allowRemote && !isLoopback(req)) {
              send(403, { ok: false, error: '下载任务只对本机开放' })
              return
            }
            const url = new URL(req.url ?? '/', 'http://localhost')
            const path = url.pathname
            const method = (req.method ?? 'GET').toUpperCase()
            if (path === `${ROUTE_PREFIX}/tasks` && method === 'GET') {
              send(200, { ok: true, tasks: manager.snapshot() })
              return
            }
            const POSTS = ['cancel', 'pause', 'resume', 'retry', 'remove', 'clear']
            const actionName = path.startsWith(`${ROUTE_PREFIX}/`) ? path.slice(ROUTE_PREFIX.length + 1) : ''
            if (method === 'POST' && POSTS.includes(actionName)) {
              let size = 0
              const chunks = []
              for await (const chunk of req) {
                size += chunk.length
                if (size > MAX_BODY) {
                  send(413, { ok: false, error: '请求体太大' })
                  return
                }
                chunks.push(chunk)
              }
              let body = {}
              const text = Buffer.concat(chunks).toString('utf8').trim()
              if (text) {
                try {
                  body = JSON.parse(text)
                } catch {
                  send(400, { ok: false, error: '请求体不是合法 JSON' })
                  return
                }
              }
              if (actionName === 'clear') {
                send(200, { ok: true, removed: manager.clearFinished() })
                return
              }
              const id = String(body.id ?? '')
              const task = manager.find(id)
              if (!task) {
                send(404, { ok: false, error: `没找到这个任务：${id}` })
                return
              }
              if (actionName === 'cancel') {
                send(200, { ok: true, cancelled: manager.cancel(task.id), id: task.id })
                return
              }
              if (actionName === 'pause') {
                send(200, { ok: true, paused: manager.pause(task.id), id: task.id })
                return
              }
              if (actionName === 'remove') {
                const r = await manager.remove(task.id)
                send(200, { ok: true, ...r })
                return
              }
              try {
                const started = manager.resume(task.id)
                send(200, { ok: true, id: started.id, task: started.task })
              } catch (error) {
                send(409, { ok: false, error: error instanceof Error ? error.message : String(error) })
              }
              return
            }
            send(404, { ok: false, error: '没有这个地址' })
          } catch (error) {
            send(400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
    )
  })
}
