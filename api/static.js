import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.gif', 'image/gif'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mp4', 'video/mp4'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json'],
  ['.webp', 'image/webp'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2']
])

function resolveFile(root, pathname) {
  let decoded
  try { decoded = decodeURIComponent(pathname) } catch { return null }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const file = path.resolve(root, `.${decoded}`)
  return file.startsWith(root + path.sep) ? file : null
}

function rangeOf(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value || '')
  if (!match || (!match[1] && !match[2])) return null
  let start, end
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!suffix) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Number(match[2]) : size - 1
  }
  return start <= end && start < size ? { start, end: Math.min(end, size - 1) } : null
}

export function createStaticHandler({ distDir, mediaDir } = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const dist = path.resolve(distDir || path.join(here, '../frontend/dist'))
  const media = path.resolve(mediaDir || path.join(here, '../catalogue/media'))

  return async function serveStatic(req, res, pathname) {
    if (!['GET', 'HEAD'].includes(req.method)) return false
    if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/mcp' || pathname.startsWith('/mcp/')) return false
    if (pathname === '/.well-known' || pathname.startsWith('/.well-known/')) return false

    let root = dist, file
    if (pathname.startsWith('/exercise-media/')) {
      const relative = pathname.slice('/exercise-media/'.length)
      if (!/^(still\/\d{4,5}\.webp|clip\/\d{4,5}\.mp4)$/.test(relative)) {
        res.writeHead(404, { 'Cache-Control': 'no-store' })
        res.end()
        return true
      }
      root = media
      file = resolveFile(root, '/' + relative)
    } else {
      file = resolveFile(root, pathname === '/' ? '/index.html' : pathname)
      if (!file) return false
      try {
        if (!fs.statSync(file).isFile()) file = null
      } catch { file = null }
      if (!file && !path.extname(pathname)) file = path.join(dist, 'index.html')
    }

    if (!file) {
      res.writeHead(404, { 'Cache-Control': 'no-store' })
      res.end()
      return true
    }

    let stat
    try { stat = fs.statSync(file) } catch {
      res.writeHead(404, { 'Cache-Control': 'no-store' })
      res.end()
      return true
    }
    if (!stat.isFile()) {
      res.writeHead(404, { 'Cache-Control': 'no-store' })
      res.end()
      return true
    }

    const type = TYPES.get(path.extname(file).toLowerCase()) || 'application/octet-stream'
    const headers = {
      'Content-Type': type,
      'Content-Length': stat.size,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': path.basename(file).includes('-') && path.dirname(file).endsWith('/assets')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache'
    }
    if (type.startsWith('video/') || type.startsWith('audio/')) headers['Accept-Ranges'] = 'bytes'
    if (root === media) {
      headers['Cache-Control'] = 'public, max-age=2592000, immutable'
      headers['Cross-Origin-Resource-Policy'] = 'same-origin'
    }

    if (req.headers.range && (type.startsWith('video/') || type.startsWith('audio/'))) {
      const range = rangeOf(req.headers.range, stat.size)
      if (!range) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'Cache-Control': 'no-store' })
        res.end()
        return true
      }
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`
      headers['Content-Length'] = range.end - range.start + 1
      res.writeHead(206, headers)
      if (req.method === 'HEAD') res.end()
      else {
        try { await pipeline(fs.createReadStream(file, range), res) }
        catch (e) { if (!res.destroyed) throw e }
      }
      return true
    }

    res.writeHead(200, headers)
    if (req.method === 'HEAD') res.end()
    else {
      try { await pipeline(fs.createReadStream(file), res) }
      catch (e) { if (!res.destroyed) throw e }
    }
    return true
  }
}
