import crypto from 'node:crypto'
import fs from './data-fs.js'
import path from 'node:path'

export function getSessionSecret(dataDir) {
  const configured = process.env.SESSION_SECRET
  if (configured != null && configured !== '') {
    if (Buffer.byteLength(configured) < 32) throw new Error('SESSION_SECRET must be at least 32 bytes')
    return configured
  }

  const file = path.join(dataDir, 'secret')
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 })
  return fs.readFileSync(file, 'utf8').trim()
}
