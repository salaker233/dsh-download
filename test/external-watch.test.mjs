/**
 * 外部渠道监听器自测：模拟 Ollama/HF/pip 缓存目录里正在增长的文件。
 * 运行：node test/external-watch.test.mjs
 */
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { DownloadManager } from '../index.js'
import { startExternalWatcher, detectSource } from '../external-watch.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, timeoutMs = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (await pred()) return
    await sleep(30)
  }
  throw new Error('waitFor timeout')
}

const tmp = await mkdtemp(join(tmpdir(), 'dsh-download-ext-'))
const blobs = join(tmp, 'ollama', 'models', 'blobs')
const hf = join(tmp, 'huggingface', 'hub', 'models--org--model', 'blobs')
const pipTmp = join(tmp, 'tmp-pip-unpack-xyz')
await mkdir(blobs, { recursive: true })
await mkdir(hf, { recursive: true })
await mkdir(pipTmp, { recursive: true })
const dataDir = join(tmp, 'state')

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log('PASS ' + name)
  } catch (e) {
    console.error('FAIL ' + name)
    throw e
  }
}

const m = new DownloadManager({ dataDir, defaultDir: join(tmp, 'dl') })
await m.load()
const watcher = startExternalWatcher(m, {
  dirs: [
    { path: blobs, source: 'Ollama' },
    { path: hf, source: 'HuggingFace' },
  ],
  intervalMs: 50,
  minBytes: 100,
  staleMs: 350,
  watchPip: false,
})

try {
  await test('detectSource 认渠道', async () => {
    assert.equal(detectSource('C:/Users/x/.ollama/models/blobs/sha256-abc-partial'), 'Ollama')
    assert.equal(detectSource('F:/x/hfcache/hub/models--a--b/blobs/abc.incomplete'), 'HuggingFace')
    assert.equal(detectSource('C:/Users/x/AppData/Local/pip/cache/http-v2/ab/abcd.body'), 'pip')
    assert.equal(detectSource('C:/x/random.bin', '自定义'), '自定义')
  })

  await test('Ollama *-partial：出现外部任务、进度增长、停止增长后自动完成', async () => {
    const part = join(blobs, 'sha256-deadbeef-partial')
    await writeFile(part, Buffer.alloc(200, 1))
    // 持续写让 mtime 新鲜、文件增长
    let size = 200
    for (let i = 0; i < 7; i++) {
      await sleep(70)
      await appendFile(part, Buffer.alloc(8192, i))
      size += 8192
      await watcher.scanOnce()
    }
    const found = m.snapshot().find((t) => t.dest === part)
    assert.ok(found, '应发现 Ollama 外部下载任务')
    assert.equal(found.external, true)
    assert.equal(found.source, 'external')
    assert.equal(found.externalSource, 'Ollama')
    assert.equal(found.status, 'downloading')
    assert.ok(found.downloaded >= 200 && found.downloaded > 0)
    assert.ok(found.total === null && found.percent === null, '外部任务没有总量')
    assert.equal(found.isSubagent, false)
    // 外部任务不可控制
    assert.throws(() => m.resume(found.id), /外部下载/)
    assert.equal(m.pause(found.id), false)
    assert.equal(m.cancel(found.id), false)
    // 停止增长 → staleMs 后自动 done
    await waitFor(async () => {
      await watcher.scanOnce()
      const t = m.get(found.id)
      return t && t.status === 'done'
    }, 5000)
    const done = m.get(found.id)
    assert.equal(done.status, 'done')
    assert.ok(done.finishedAt)
    assert.equal(done.speed, 0)
  })

  await test('速度估计 > 0（增长期间）', async () => {
    const part = join(hf, 'abcdef0123456789.incomplete')
    await writeFile(part, Buffer.alloc(4096, 2))
    for (let i = 0; i < 8; i++) {
      await sleep(80)
      await appendFile(part, Buffer.alloc(32768, i))
      await watcher.scanOnce()
    }
    const t = m.snapshot().find((x) => x.dest === part)
    assert.ok(t, '应发现 HuggingFace 的 .incomplete')
    assert.equal(t.externalSource, 'HuggingFace')
    assert.ok(t.downloaded >= 4096 + 32768 * 4)
    // 至少一次 update 的 dt >= 0.25s，速度应 > 0
    await waitFor(async () => {
      await sleep(80)
      await appendFile(part, Buffer.alloc(32768, 9))
      await watcher.scanOnce()
      return m.get(t.id).speed > 0
    }, 4000).catch(() => {})
    assert.ok(m.get(t.id).speed > 0, `速度应 > 0，实际 ${m.get(t.id).speed}`)
  })

  await test('文件被改名（下载完成）→ 自动 done；删除任务只删记录不删文件', async () => {
    const part = join(blobs, 'sha256-cafebabe-partial')
    await writeFile(part, Buffer.alloc(8192, 3))
    await watcher.scanOnce()
    await sleep(60)
    await watcher.scanOnce()
    const t = m.snapshot().find((x) => x.dest === part)
    assert.ok(t, '应发现第二个 Ollama 任务')
    const finalPath = join(blobs, 'sha256-cafebabe')
    await rename(part, finalPath)
    await watcher.scanOnce()
    await sleep(60)
    await watcher.scanOnce()
    assert.equal(m.get(t.id).status, 'done')
    assert.equal((await stat(finalPath)).size, 8192)

    // remove 外部任务：只删记录，文件留在盘上，且监听器不会立刻把它再捞回来
    const before = m.snapshot().length
    const r = await m.remove(t.id)
    assert.equal(r.removed, true)
    assert.equal(m.snapshot().some((x) => x.id === t.id), false)
    assert.equal((await stat(finalPath)).size, 8192)
    const r2 = m.snapshot().find((x) => x.dest === finalPath)
    assert.equal(r2, undefined)
    assert.ok(before >= 1)
  })

  await test('不再增长后 done；清除已结束可清掉外部记录', async () => {
    // 等前面还在增长的那个 HF 任务也停稳并自动收尾
    await waitFor(async () => {
      await watcher.scanOnce()
      return m.snapshot().filter((t) => t.external && t.status === 'downloading').length === 0
    }, 5000)
    const cleared = m.clearFinished()
    assert.ok(cleared >= 1, `应清掉已结束的外部任务，实际 ${cleared}`)
    assert.equal(m.snapshot().filter((t) => t.external).length, 0)
  })

  await test('外部任务不写进 tasks.json，load 也不会恢复', async () => {
    const part = join(blobs, 'sha256-temp-ext-partial')
    // 先删掉可能残留的旧记录再新建
    await writeFile(part, Buffer.alloc(16384, 4))
    // mtime 设置成现在
    await sleep(40)
    await watcher.scanOnce()
    const t = m.snapshot().find((x) => x.dest === part)
    assert.ok(t, '应发现新任务')
    await m.persistNow()
    const raw = JSON.parse(await readFile(join(dataDir, 'tasks.json'), 'utf8'))
    assert.equal(raw.tasks.some((x) => x.external === true || x.source === 'external'), false)
    const m2 = new DownloadManager({ dataDir, defaultDir: join(tmp, 'dl') })
    await m2.load()
    assert.equal(m2.snapshot().some((x) => x.external === true), false)
    m2.dispose()
  })
} finally {
  watcher.stop()
  m.dispose()
  await sleep(80)
  await rm(tmp, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n外部监听全部通过：${passed} 项`)
