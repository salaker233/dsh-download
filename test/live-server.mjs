/** 给线上实测用的本地慢速下载源。node test/live-server.mjs [port] */
import http from 'node:http'
import { createHash } from 'node:crypto'

const port = Number(process.argv[2] || 8199)
const SIZE = 6 * 1024 * 1024
const CHUNK = 48 * 1024
const DELAY = Number(process.argv[3] || 60) // 每块延迟 ms
const BIG = Buffer.alloc(SIZE)
for (let i = 0; i < SIZE; i++) BIG[i] = (i * 17 + 5) & 0xff
const SHA = createHash('sha256').update(BIG).digest('hex')
const TINY = Buffer.from('hello tiny download\n'.repeat(500))

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/tiny.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': TINY.length })
    res.end(TINY)
    return
  }
  if (url.pathname === '/sha') {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end(SHA)
    return
  }
  if (url.pathname === '/live.bin') {
    let start = 0
    const range = req.headers.range
    if (range) {
      const m = /bytes=(\d+)-/.exec(range)
      if (m) start = Number(m[1])
      if (start >= SIZE) {
        res.writeHead(416, { 'Content-Range': `bytes */${SIZE}` })
        res.end()
        return
      }
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': SIZE - start,
        'Content-Range': `bytes ${start}-${SIZE - 1}/${SIZE}`,
        'Accept-Ranges': 'bytes',
      })
    } else {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': SIZE,
        'Accept-Ranges': 'bytes',
      })
    }
    let offset = start
    while (offset < SIZE) {
      if (req.destroyed || res.destroyed) return
      const to = Math.min(SIZE, offset + CHUNK)
      const chunk = BIG.subarray(offset, to)
      offset = to
      if (!res.write(chunk)) await new Promise((r) => res.once('drain', r))
      await new Promise((r) => setTimeout(r, DELAY))
    }
    res.end()
    return
  }
  res.writeHead(404)
  res.end('not found')
})
server.listen(port, '127.0.0.1', () => {
  console.log(`live-server ready http://127.0.0.1:${port} size=${SIZE} delay=${DELAY}ms sha=${SHA}`)
})
