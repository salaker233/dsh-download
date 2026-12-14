/**
 * Host 半侧自测：用真实的本地 HTTP 服务测下载、续传、取消、失败、持久化、路由。
 * 运行：node test/host.test.mjs
 */
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { DownloadManager, apply } from '../index.js'

const SHA = (buf) => createHash('sha256').update(buf).digest('hex')

// 2 MB 确定性的数据
const TOTAL = 2 * 1024 * 1024
const BIG = Buffer.alloc(TOTAL)
for (let i = 0; i < TOTAL; i++) BIG[i] = (i * 31 + 7) & 0xff
const BIG_SHA = SHA(BIG)
const CHUNK = 32 * 1024
const CHUNKS = TOTAL / CHUNK
const BIG_ETAG = '"big-v1"'
const BIG_LM = 'Wed, 01 Jan 2025 00:00:00 GMT'

let scenario = 'normal' // normal | slow | unknown | early | stall
const hits = []

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  hits.push({ path: url.pathname, range: req.headers.range || null })
  if (url.pathname === '/missing') {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('nope')
    return
  }
  if (url.pathname === '/redirect') {
    res.writeHead(302, { Location: '/big/model.bin' })
    res.end()
    return
  }
  if (url.pathname === '/' && url.searchParams.has('disposition')) {
    const name = encodeURIComponent('模型 权重.bin')
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 100, 'Content-Disposition': `attachment; filename*=UTF-8''${name}` })
    res.end(Buffer.alloc(100, 1))
    return
  }
  if (url.pathname === '/unknown') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.write(Buffer.alloc(1024, 3))
    await new Promise((r) => setTimeout(r, 150))
    res.end(Buffer.alloc(2048, 4))
    return
  }
  if (url.pathname === '/early') {
    res.writeHead(200, { 'Content-Length': 100000 })
    res.write(Buffer.alloc(1000, 5))
    setTimeout(() => res.destroy(), 50)
    return
  }
  if (url.pathname === '/stall') {
    res.writeHead(200, { 'Content-Length': 100000 })
    res.write(Buffer.alloc(1000, 6))
    // 之后不写不关，等客户端超时
    return
  }
  if (url.pathname === '/big/model.bin' || url.pathname === '/big') {
    let start = 0
    const range = req.headers.range
    if (range) {
      const m = /bytes=(\d+)-/.exec(range)
      if (m) start = Number(m[1])
      if (start >= TOTAL) {
        res.writeHead(416, { 'Content-Range': `bytes */${TOTAL}` })
        res.end()
        return
      }
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': TOTAL - start,
        'Content-Range': `bytes ${start}-${TOTAL - 1}/${TOTAL}`,
        'ETag': BIG_ETAG,
        'Last-Modified': BIG_LM,
      })
    } else {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': TOTAL, 'ETag': BIG_ETAG, 'Last-Modified': BIG_LM })
    }
    let offset = start
    while (offset < TOTAL) {
      if (req.destroyed || res.destroyed) return
      const to = Math.min(TOTAL, offset + CHUNK)
      const slice = BIG.subarray(offset, to)
      offset = to
      const ok = res.write(slice)
      if (scenario === 'slow') await new Promise((r) => setTimeout(r, 40))
      else if (!ok) await new Promise((r) => res.once('drain', r))
      else await new Promise((r) => setImmediate(r))
    }
    res.end()
    return
  }
  res.writeHead(404)
  res.end()
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const base = `http://127.0.0.1:${port}`

const tmp = await mkdtemp(join(tmpdir(), 'dsh-download-test-'))
const defaultDir = join(tmp, 'dl')
const dataDir = join(tmp, 'state')
await mkdir(defaultDir, { recursive: true })

function newManager(extra = {}) {
  return new DownloadManager({ dataDir, defaultDir, stallTimeoutMs: 800, connectTimeoutMs: 2000, ...extra })
}
async function waitFor(pred, timeoutMs = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (await pred()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('waitFor 超时')
}
let passed = 0
async function test(name, fn) {
  try {
    hits.length = 0
    scenario = 'normal'
    await fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

try {
  // 1. 正常下载 + 进度可见 + 校验哈希
  await test('下载大文件：进度递增、速度/ETA 有值、完成后哈希一致', async () => {
    const m = newManager()
    await m.load()
    scenario = 'slow'
    const { task, done } = m.start({ url: `${base}/big/model.bin` })
    assert.equal(task.status, 'downloading')
    await waitFor(() => {
      const snap = m.snapshot().find((t) => t.id === task.id)
      return snap && snap.downloaded > 0 && snap.speed > 0 && snap.status === 'downloading'
    })
    const mid = m.snapshot().find((t) => t.id === task.id)
    assert.equal(mid.status, 'downloading')
    assert.equal(mid.total, TOTAL)
    assert.ok(mid.downloaded > 0 && mid.downloaded < TOTAL, `中途进度应在 0~TOTAL 之间，实际 ${mid.downloaded}`)
    assert.ok(mid.percent > 0 && mid.percent < 100)
    assert.ok(mid.speed > 0, `中途速度应 > 0，实际 ${mid.speed}`)
    assert.ok(mid.eta != null && mid.eta >= 0)
    assert.equal(mid.fileName, 'model.bin')
    assert.equal(mid.dest, join(defaultDir, 'model.bin'))
    const final = await done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.percent, 100)
    assert.equal(final.downloaded, TOTAL)
    const saved = await readFile(join(defaultDir, 'model.bin'))
    assert.equal(SHA(saved), BIG_SHA)
    // .part 已改名
    await assert.rejects(access(join(defaultDir, 'model.bin.part')))
    // 已落盘状态文件
    await m.persistNow()
    const raw = JSON.parse(await readFile(join(dataDir, 'tasks.json'), 'utf8'))
    assert.ok(raw.tasks.some((t) => t.id === task.id && t.status === 'done'))
    // 新 manager 读回历史
    const m2 = newManager()
    await m2.load()
    assert.ok(m2.snapshot().some((t) => t.id === task.id && t.status === 'done'))
    m.dispose(); m2.dispose()
  })

  // 2. 重定向
  await test('302 重定向后正常下载', async () => {
    const m = newManager()
    await m.load()
    scenario = 'slow'
    const { done } = m.start({ url: `${base}/redirect` })
    const final = await done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.fileName, 'redirect')
    assert.equal(SHA(await readFile(final.dest)), BIG_SHA)
    m.dispose()
  })

  // 3. 断点续传
  await test('断点续传：已有 .part 时发 Range，只下剩余部分，结果哈希一致', async () => {
    const m = newManager()
    await m.load()
    const dest = join(defaultDir, 'resumed.bin')
    const part = `${dest}.part`
    const have = 500000
    await writeFile(part, BIG.subarray(0, have))
    await writeFile(`${part}.json`, JSON.stringify({ url: `${base}/big/model.bin`, etag: BIG_ETAG, lastModified: BIG_LM, total: TOTAL }))
    scenario = 'slow'
    const { task, done } = m.start({ url: `${base}/big/model.bin`, fileName: 'resumed.bin' })
    const final = await done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.resumedFrom, have)
    assert.equal(final.downloaded, TOTAL)
    assert.equal(SHA(await readFile(dest)), BIG_SHA)
    const hit = hits.find((x) => x.path === '/big/model.bin')
    assert.equal(hit.range, `bytes=${have}-`)
    assert.ok(hits.some((x) => x.path === '/big/model.bin'))
    void task
    m.dispose()
  })

  // 4. 取消
  await test('取消：状态 cancelled，.part 保留', async () => {
    const m = newManager()
    await m.load()
    const dest = join(defaultDir, 'cancel.bin')
    scenario = 'slow'
    const { task, done } = m.start({ url: `${base}/big/model.bin`, fileName: 'cancel.bin' })
    await waitFor(() => m.snapshot().find((t) => t.id === task.id).downloaded > 0)
    assert.equal(m.cancel(task.id), true)
    const final = await done
    assert.equal(final.status, 'cancelled')
    const partStat = await stat(`${dest}.part`)
    assert.ok(partStat.size > 0 && partStat.size < TOTAL)
    await assert.rejects(access(dest))
    m.dispose()
  })

  // 5. 失败：404
  await test('404 报错进 failed', async () => {
    const m = newManager()
    await m.load()
    const { done } = m.start({ url: `${base}/missing` })
    const final = await done
    assert.equal(final.status, 'failed')
    assert.match(final.error, /404/)
    m.dispose()
  })

  // 6. 已存在不覆盖 / 覆盖
  await test('目标已存在：默认拒绝，overwrite=true 覆盖', async () => {
    const m = newManager()
    await m.load()
    const dest = join(defaultDir, 'exists.bin')
    await writeFile(dest, 'old-content')
    scenario = 'slow'
    const r1 = await m.start({ url: `${base}/big/model.bin`, fileName: 'exists.bin' }).done
    assert.equal(r1.status, 'failed')
    assert.match(r1.error, /已存在/)
    assert.equal(await readFile(dest, 'utf8'), 'old-content')
    const r2 = await m.start({ url: `${base}/big/model.bin`, fileName: 'exists.bin', overwrite: true }).done
    assert.equal(r2.status, 'done', r2.error || '')
    assert.equal(SHA(await readFile(dest)), BIG_SHA)
    m.dispose()
  })

  // 7. 无 Content-Length
  await test('无 Content-Length：进度可读、完成后状态 done', async () => {
    const m = newManager()
    await m.load()
    const { task, done } = m.start({ url: `${base}/unknown`, fileName: 'unknown.bin' })
    await waitFor(() => m.snapshot().find((t) => t.id === task.id).downloaded > 0)
    const mid = m.snapshot().find((t) => t.id === task.id)
    assert.equal(mid.total, null)
    assert.equal(mid.percent, null)
    assert.ok(mid.downloaded > 0)
    const final = await done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.downloaded, 3072)
    assert.equal(final.percent, 100)
    m.dispose()
  })

  // 8. Content-Disposition 文件名
  await test('URL 没文件名时用 Content-Disposition 的文件名', async () => {
    const m = newManager()
    await m.load()
    const final = await m.start({ url: `${base}/?disposition=1` }).done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.fileName, '模型 权重.bin')
    assert.equal(final.dest, join(defaultDir, '模型 权重.bin'))
    m.dispose()
  })

  // 9. 连接提前结束
  await test('连接提前结束：判 failed 并保留 .part', async () => {
    const m = newManager()
    await m.load()
    const { done } = m.start({ url: `${base}/early`, fileName: 'early.bin' })
    const final = await done
    assert.equal(final.status, 'failed')
    const partStat = await stat(join(defaultDir, 'early.bin.part'))
    assert.ok(partStat.size > 0)
    m.dispose()
  })

  // 10. 卡住超时
  await test('中途卡住：stallTimeout 触发 failed 超时', async () => {
    const m = newManager({ stallTimeoutMs: 400 })
    await m.load()
    const t0 = Date.now()
    const final = await m.start({ url: `${base}/stall`, fileName: 'stall.bin' }).done
    assert.equal(final.status, 'failed')
    assert.match(final.error, /超时/)
    assert.ok(Date.now() - t0 < 5000)
    m.dispose()
  })

  // 10.5 dest 是不存在、没带斜杠的目录，但给了 fileName：当目录处理并自动建
  await test('dest 目录不存在但给了 fileName：当目录，自动创建并存成 目录/fileName', async () => {
    const m = newManager()
    await m.load()
    const dir = join(tmp, 'not-yet', 'deep')
    const final = await m.start({ url: `${base}/?disposition=1`, dest: dir, fileName: 'nested.bin' }).done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.dest, join(dir, 'nested.bin'))
    assert.equal(final.fileName, 'nested.bin')
    assert.equal((await stat(final.dest)).size, 100)
    m.dispose()
  })

  // 10.6 没有伴随元数据的 .part 不拼，删掉重下
  await test('来历不明的 .part：不续传、删掉从头下，结果正确', async () => {
    const m = newManager()
    await m.load()
    const dest = join(defaultDir, 'orphan.bin')
    await writeFile(`${dest}.part`, Buffer.alloc(150000, 0xaa))
    const final = await m.start({ url: `${base}/big/model.bin`, fileName: 'orphan.bin' }).done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.resumedFrom, 0)
    assert.equal(SHA(await readFile(dest)), BIG_SHA)
    assert.equal(hits[0].range, null, '不应带 Range 请求')
    m.dispose()
  })

  // 10.7 远端变了（ETag 不符）：丢掉 .part 从头下
  await test('远端 ETag 变了：放弃续传、从头下，结果正确', async () => {
    const m = newManager()
    await m.load()
    const dest = join(defaultDir, 'changed.bin')
    const part = `${dest}.part`
    await writeFile(part, BIG.subarray(0, 500000))
    await writeFile(`${part}.json`, JSON.stringify({ url: `${base}/big/model.bin`, etag: '"big-v0-old"', lastModified: BIG_LM, total: TOTAL }))
    const final = await m.start({ url: `${base}/big/model.bin`, fileName: 'changed.bin' }).done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.resumedFrom, 0)
    assert.equal(final.downloaded, TOTAL)
    assert.equal(SHA(await readFile(dest)), BIG_SHA)
    assert.equal(hits[0].range, 'bytes=500000-')
    assert.ok(hits.some((h) => h.path === '/big/model.bin' && h.range === null), '应有一次不带 Range 的重下请求')
    m.dispose()
  })

  // 10.8 overwrite:false 收尾时目标被新建：不覆盖，判失败保留 .part
  await test('下载期间目标被新建：overwrite=false 不覆盖，判失败保留 .part', async () => {
    const m = newManager()
    await m.load()
    const dest = join(defaultDir, 'race.bin')
    scenario = 'slow'
    const { task, done } = m.start({ url: `${base}/big/model.bin`, fileName: 'race.bin' })
    await waitFor(() => m.snapshot().find((t) => t.id === task.id).downloaded > 0)
    await writeFile(dest, 'user-created-during-download')
    const final = await done
    assert.equal(final.status, 'failed')
    assert.match(final.error, /已存在/)
    assert.equal(await readFile(dest, 'utf8'), 'user-created-during-download')
    assert.equal((await stat(`${dest}.part`)).size, TOTAL)
    m.dispose()
  })

  // 10.9 同一目标并发：第二个被拒绝
  await test('同一目标已经在下载：第二个任务被拒绝', async () => {
    const m = newManager()
    await m.load()
    scenario = 'slow'
    const r1 = m.start({ url: `${base}/big/model.bin`, fileName: 'same.bin' })
    await waitFor(() => m.snapshot().find((t) => t.id === r1.task.id).downloaded > 0)
    const r2 = m.start({ url: `${base}/big/model.bin`, fileName: 'same.bin' })
    const f2 = await r2.done
    assert.equal(f2.status, 'failed')
    assert.match(f2.error, /已有下载在进行/)
    const f1 = await r1.done
    assert.equal(f1.status, 'done', f1.error || '')
    assert.ok(typeof f1.elapsedMs === 'number' && f1.elapsedMs > 0)
    assert.equal(SHA(await readFile(join(defaultDir, 'same.bin'))), BIG_SHA)
    m.dispose()
  })

  // 10.10 暂停 / 继续
  await test('暂停后 status=paused、.part 保留；resume 从断点续传完成', async () => {
    const m = newManager()
    await m.load()
    scenario = 'slow'
    const { task, done } = m.start({ url: `${base}/big/model.bin`, fileName: 'pause.bin' })
    await waitFor(() => m.snapshot().find((t) => t.id === task.id).downloaded > 0)
    assert.equal(m.pause(task.id), true)
    const paused = await done
    assert.equal(paused.status, 'paused')
    assert.equal(paused.error, null)
    assert.equal(paused.finishedAt, null)
    const partSize = (await stat(join(defaultDir, 'pause.bin.part'))).size
    assert.ok(partSize > 0 && partSize < TOTAL)
    await assert.rejects(stat(join(defaultDir, 'pause.bin')))
    const r2 = m.resume(task.id)
    assert.equal(r2.task.status, 'downloading')
    const final = await r2.done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.resumedFrom, partSize)
    assert.equal(final.downloaded, TOTAL)
    assert.equal(SHA(await readFile(join(defaultDir, 'pause.bin'))), BIG_SHA)
    assert.ok(hits.some((h) => h.range === `bytes=${partSize}-`), '第二次请求应带 Range 从暂停点续传')
    m.dispose()
  })

  // 10.11 取消已暂停的任务，然后重试
  await test('取消已暂停的任务 → cancelled；重试从头/断点下完', async () => {
    const m = newManager()
    await m.load()
    scenario = 'slow'
    const { task, done } = m.start({ url: `${base}/big/model.bin`, fileName: 'cp.bin' })
    await waitFor(() => m.snapshot().find((t) => t.id === task.id).downloaded > 0)
    m.pause(task.id)
    await done
    assert.equal(m.cancel(task.id), true)
    const cancelled = m.snapshot().find((t) => t.id === task.id)
    assert.equal(cancelled.status, 'cancelled')
    const r = m.resume(task.id)
    const final = await r.done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(SHA(await readFile(join(defaultDir, 'cp.bin'))), BIG_SHA)
    m.dispose()
  })

  // 10.12 删除单个任务：中止并清掉 .part
  await test('remove：中止进行中的任务、从列表消失、.part 清掉', async () => {
    const m = newManager()
    await m.load()
    scenario = 'slow'
    const { task, done } = m.start({ url: `${base}/big/model.bin`, fileName: 'rm.bin' })
    await waitFor(() => m.snapshot().find((t) => t.id === task.id).downloaded > 0)
    assert.ok((await stat(join(defaultDir, 'rm.bin.part'))).size > 0)
    const r = await m.remove(task.id)
    assert.equal(r.removed, true)
    await done
    assert.equal(m.snapshot().some((t) => t.id === task.id), false)
    await waitFor(async () => {
      try {
        await stat(join(defaultDir, 'rm.bin.part'))
        return false
      } catch {
        return true
      }
    })
    await assert.rejects(stat(join(defaultDir, 'rm.bin.part.json')))
    // 删除后再 resume 应报错
    assert.throws(() => m.resume(task.id), /没找到/)
    m.dispose()
  })

  // 10.13 归属信息落盘
  await test('任务带归属（对话 / 子代理）并落盘', async () => {
    const m = newManager()
    await m.load()
    const owner = {
      sessionId: 'child-session-1',
      rootSessionId: 'root-session-1',
      agentName: 'worker/vision',
      agentShortName: 'vision',
      parentAgentName: 'worker',
      isSubagent: true,
      conversationTitle: '测试对话',
    }
    const { task, done } = m.start({ url: `${base}/?disposition=1`, fileName: 'owned.bin', dest: join(tmp, 'dl2'), owner })
    assert.equal(task.sessionId, 'child-session-1')
    assert.equal(task.rootSessionId, 'root-session-1')
    assert.equal(task.agentName, 'worker/vision')
    assert.equal(task.agentShortName, 'vision')
    assert.equal(task.isSubagent, true)
    assert.equal(task.conversationTitle, '测试对话')
    const final = await done
    assert.equal(final.status, 'done', final.error || '')
    assert.equal(final.rootSessionId, 'root-session-1')
    await m.persistNow()
    const m2 = newManager()
    await m2.load()
    const loaded = m2.snapshot().find((t) => t.id === task.id)
    assert.equal(loaded.sessionId, 'child-session-1')
    assert.equal(loaded.isSubagent, true)
    assert.equal(loaded.agentName, 'worker/vision')
    m.dispose(); m2.dispose()
  })

  // 11. 路由 + 工具注册（apply）
  await test('apply：注册工具、路由返回快照、cancel 生效、非 loopback 拒绝', async () => {
    const tools = []
    const routes = []
    const disposers = []
    let webServerCb = null
    const fakeCtx = {
      effect(fn) {
        const d = fn()
        disposers.push(typeof d === 'function' ? d : () => {})
      },
      tools: {
        register(def) {
          tools.push(def)
          return () => {}
        },
      },
      inject(names, cb) {
        if (names.includes('webServer')) webServerCb = cb
      },
    }
    apply(fakeCtx, { dataDir: join(tmp, 'state2'), defaultDir: join(tmp, 'dl2'), watchExternal: false })
    assert.equal(tools.length, 2)
    assert.deepEqual(tools.map((x) => x.name).sort(), ['download_file', 'download_status'])
    let get
    webServerCb({ get: (n) => (n === 'webServer' ? { register: (r) => { routes.push(r); return () => {} } } : undefined) })
    assert.equal(routes.length, 1)
    const route = routes[0]
    assert.equal(route.kind, 'prefix')
    assert.equal(route.path, '/api/dsh-download')

    // 用真实 HTTP 服务器包住 handler
    const api = http.createServer((req, res) => route.handler(req, res))
    await new Promise((r) => api.listen(0, '127.0.0.1', r))
    const apiBase = `http://127.0.0.1:${api.address().port}`
    try {
      // 空列表
      let j = await (await fetch(`${apiBase}/api/dsh-download/tasks`)).json()
      assert.equal(j.ok, true)
      assert.deepEqual(j.tasks, [])
      // 用工具启动后台下载
      const dlTool = tools.find((x) => x.name === 'download_file')
      scenario = 'slow'
      const text = await dlTool.execute({ url: `${apiBase.replace(/:\d+$/, '')}:${port}/big/model.bin`, dest: join(tmp, 'dl2'), wait: false })
      assert.match(text, /已在后台开始下载/)
      const id = /任务 id：([a-f0-9-]+)/.exec(text)[1]
      await waitFor(async () => {
        const r = await (await fetch(`${apiBase}/api/dsh-download/tasks`)).json()
        const t = r.tasks.find((x) => x.id === id)
        return t && t.downloaded > 0
      })
      j = await (await fetch(`${apiBase}/api/dsh-download/tasks`)).json()
      const t = j.tasks.find((x) => x.id === id)
      assert.equal(t.status, 'downloading')
      assert.ok(t.downloaded > 0 && t.total === TOTAL)
      assert.ok(t.percent > 0 && t.percent <= 100)
      // download_status list
      const st = tools.find((x) => x.name === 'download_status')
      const ls = await st.execute({ action: 'list' })
      assert.match(ls, /model\.bin/)
      // cancel via route
      const c = await (await fetch(`${apiBase}/api/dsh-download/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })).json()
      assert.equal(c.cancelled, true)
      await waitFor(async () => {
        const r = await (await fetch(`${apiBase}/api/dsh-download/tasks`)).json()
        return r.tasks.find((x) => x.id === id).status === 'cancelled'
      })
      // clear
      const cl = await (await fetch(`${apiBase}/api/dsh-download/clear`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()
      assert.equal(cl.ok, true)
      assert.ok(cl.removed >= 1)
      // download_status cancel on missing id
      const c2 = await st.execute({ action: 'cancel', id: 'nope' })
      assert.match(c2, /没找到/)
      // 工具同步等待完成路径
      scenario = 'normal'
      const doneText = await dlTool.execute({ url: `http://127.0.0.1:${port}/big/model.bin`, dest: join(tmp, 'dl2'), fileName: 'sync.bin' })
      assert.match(doneText, /下载完成：sync\.bin/)
      // 归属：execute 第二参数带 agent 时记录
      const ownerText = await dlTool.execute(
        { url: `http://127.0.0.1:${port}/big/model.bin`, fileName: 'owned-route.bin', wait: false },
        { agent: { id: 'child-9', session: { id: 'child-9' } } },
      )
      assert.match(ownerText, /任务 id：/)
      const ownedId = /任务 id：([a-f0-9-]+)/.exec(ownerText)[1]
      await waitFor(async () => {
        const r = await (await fetch(`${apiBase}/api/dsh-download/tasks`)).json()
        return r.tasks.some((t) => t.id === ownedId && t.sessionId === 'child-9')
      })
      // 路由 pause → resume → remove
      const resumeFetch = (action) => fetch(`${apiBase}/api/dsh-download/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: ownedId }) }).then((r) => r.json())
      assert.equal((await resumeFetch('pause')).paused, true)
      await waitFor(async () => {
        const r = await (await fetch(`${apiBase}/api/dsh-download/tasks`)).json()
        return r.tasks.find((t) => t.id === ownedId).status === 'paused'
      })
      const resumed = await resumeFetch('resume')
      assert.equal(resumed.ok, true)
      await waitFor(async () => {
        const r = await (await fetch(`${apiBase}/api/dsh-download/tasks`)).json()
        const t = r.tasks.find((x) => x.id === ownedId)
        return t && t.status === 'downloading'
      })
      const removed = await resumeFetch('remove')
      assert.equal(removed.removed, true)
      const after = await (await fetch(`${apiBase}/api/dsh-download/tasks`)).json()
      assert.equal(after.tasks.some((t) => t.id === ownedId), false)
      // download_status 各动作
      const stText = await st.execute({ action: 'list' })
      assert.match(stText, /主会话|子代理/)
    } finally {
      await new Promise((r) => api.close(r))
    }
    // 非 loopback 拒绝：直接调 handler with fake req/res
    const fakeReq = { socket: { remoteAddress: '10.0.0.5' }, url: '/api/dsh-download/tasks', method: 'GET' }
    const fakeRes = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(payload) { this.payload = payload },
    }
    await route.handler(fakeReq, fakeRes)
    assert.equal(fakeRes.statusCode, 403)
    assert.match(fakeRes.payload, /只对本机开放/)
    for (const d of disposers) d()
  })
} finally {
  server.close()
  await rm(tmp, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n全部通过：${passed} 项`)
