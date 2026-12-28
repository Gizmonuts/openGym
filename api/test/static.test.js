import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createStaticHandler } from '../static.js'
import { setSecurityHeaders } from '../security-headers.js'

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-static-'))
  const distDir = path.join(root, 'dist')
  const mediaDir = path.join(root, 'media')
  fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true })
  fs.mkdirSync(path.join(mediaDir, 'clip'), { recursive: true })
  fs.mkdirSync(path.join(mediaDir, 'still'), { recursive: true })
  fs.writeFileSync(path.join(distDir, 'index.html'), '<main>openGym</main>')
  fs.writeFileSync(path.join(distDir, 'assets', 'app-deadbeef.js'), 'export{}')
  fs.writeFileSync(path.join(mediaDir, 'clip', '0001.mp4'), 'video-content')
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside')

  const serveStatic = createStaticHandler({ distDir, mediaDir })
  const server = http.createServer(async (req, res) => {
    if (!await serveStatic(req, res, new URL(req.url, 'http://localhost').pathname)) {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(() => {
    server.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  return base
}

test('serves the SPA shell, hashed assets, and exercise animations', async t => {
  const base = await fixture(t)
  const shell = await fetch(base)
  assert.equal(shell.status, 200)
  assert.match(await shell.text(), /openGym/)

  const route = await fetch(`${base}/settings/account`)
  assert.equal(route.status, 200)
  assert.match(await route.text(), /openGym/)

  const asset = await fetch(`${base}/assets/app-deadbeef.js`)
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable')

  const media = await fetch(`${base}/exercise-media/clip/0001.mp4`)
  assert.equal(media.status, 200)
  assert.equal(media.headers.get('content-type'), 'video/mp4')
  assert.equal(media.headers.get('accept-ranges'), 'bytes')
  assert.equal(media.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.equal(media.headers.get('cache-control'), 'public, max-age=2592000, immutable')
  assert.equal(await media.text(), 'video-content')
})

test('supports byte ranges and refuses paths outside the static roots', async t => {
  const base = await fixture(t)
  const range = await fetch(`${base}/exercise-media/clip/0001.mp4`, { headers: { Range: 'bytes=1-3' } })
  assert.equal(range.status, 206)
  assert.equal(range.headers.get('content-range'), 'bytes 1-3/13')
  assert.equal(await range.text(), 'ide')

  const traversal = await fetch(`${base}/exercise-media/%2e%2e%2foutside.txt`)
  assert.equal(traversal.status, 404)

  const missingAsset = await fetch(`${base}/assets/missing.js`)
  assert.equal(missingAsset.status, 404)
})

test('security headers preserve the web server defaults', () => {
  const headers = new Map()
  setSecurityHeaders({ setHeader: (name, value) => headers.set(name, value) })
  assert.equal(headers.get('X-Frame-Options'), 'DENY')
  assert.equal(headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal(headers.get('Referrer-Policy'), 'same-origin')
  assert.match(headers.get('Content-Security-Policy'), /frame-src https:\/\/www\.youtube-nocookie\.com/)
})
