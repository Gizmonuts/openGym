import rawFs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Firestore } from '@google-cloud/firestore'
import { Storage } from '@google-cloud/storage'

const INLINE_BYTES = 700 * 1024
const CHUNK_BYTES = 700 * 1024
const MAX_BATCH_WRITES = 400
const MAX_CHUNKS_PER_BATCH = 10

let dataRoot = null
let backend = 'local'
let files = null
let bucket = null
let firestoreClient = null
let storageClient = null
let paths = new Set()
let pending = new Map()
let flushing = null

const asBuffer = (data, options) => {
  if (typeof data === 'string') return Buffer.from(data, typeof options === 'string' ? options : options?.encoding)
  if (Buffer.isBuffer(data)) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return Buffer.from(data)
}

function dataPath(value) {
  if (typeof value !== 'string' && !(value instanceof URL)) return null
  const absolute = path.resolve(String(value))
  if (!dataRoot || (absolute !== dataRoot && !absolute.startsWith(dataRoot + path.sep))) return null
  const relative = path.relative(dataRoot, absolute).split(path.sep).join('/')
  return relative && relative !== '..' && !relative.startsWith('../') ? relative : null
}

function ignoredPath(relative) {
  return !relative || relative.endsWith('.sock') || relative.includes('/.tmp/') || relative.startsWith('.health-')
    || relative.endsWith('.tmp') || relative.includes('.tmp-')
}

function mediaPath(relative) {
  if (ignoredPath(relative) || path.posix.basename(relative).startsWith('.')) return false
  return relative.startsWith('uploads/') || relative.startsWith('shared/media/')
}

function docId(relative) {
  return Buffer.from(relative).toString('base64url')
}

function enqueue(key, work) {
  pending.set(key, work)
}

async function writeFirestore(relative, bytes) {
  const ref = files.doc(docId(relative))
  const previous = await ref.get()
  const oldGeneration = previous.exists ? previous.get('generation') : null
  const generation = crypto.randomUUID()

  if (bytes.length <= INLINE_BYTES) {
    await ref.set({
      path: relative,
      generation,
      size: bytes.length,
      inline: bytes,
      chunks: 0,
      updatedAt: Date.now()
    })
  } else {
    const chunksRef = ref.collection('versions').doc(generation).collection('chunks')
    const batchCount = Math.ceil(bytes.length / CHUNK_BYTES)
    for (let startIndex = 0; startIndex < batchCount; startIndex += MAX_CHUNKS_PER_BATCH) {
      const batch = files.firestore.batch()
      const endIndex = Math.min(startIndex + MAX_CHUNKS_PER_BATCH, batchCount)
      for (let index = startIndex; index < endIndex; index++) {
        const start = index * CHUNK_BYTES
        const chunk = bytes.subarray(start, Math.min(start + CHUNK_BYTES, bytes.length))
        batch.set(chunksRef.doc(String(index).padStart(6, '0')), { index, bytes: chunk })
      }
      await batch.commit()
    }
    await ref.set({
      path: relative,
      generation,
      size: bytes.length,
      chunks: batchCount,
      updatedAt: Date.now()
    })
  }

  paths.add(relative)
  if (oldGeneration) await deleteGeneration(ref, oldGeneration)
}

async function deleteGeneration(ref, generation) {
  const version = ref.collection('versions').doc(generation)
  const chunks = await version.collection('chunks').get()
  for (let offset = 0; offset < chunks.docs.length; offset += MAX_BATCH_WRITES) {
    const batch = files.firestore.batch()
    for (const doc of chunks.docs.slice(offset, offset + MAX_BATCH_WRITES)) batch.delete(doc.ref)
    await batch.commit()
  }
  await version.delete().catch(() => {})
}

async function deleteFirestore(relative) {
  const ref = files.doc(docId(relative))
  const snapshot = await ref.get()
  if (snapshot.exists) {
    const generation = snapshot.get('generation')
    await ref.delete()
    if (generation) await deleteGeneration(ref, generation)
  }
  paths.delete(relative)
}

async function deleteFirestorePrefix(prefix) {
  const candidates = [...paths].filter(name => name === prefix || name.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'))
  await Promise.all(candidates.map(deleteFirestore))
}

async function readFirestoreBytes(ref, data) {
  if (data.chunks === 0) return Buffer.from(data.inline || [])
  const snapshot = await ref.collection('versions').doc(data.generation).collection('chunks').orderBy('index').get()
  if (snapshot.size !== data.chunks) throw new Error(`incomplete Firestore data for ${data.path}`)
  return Buffer.concat(snapshot.docs.map(doc => Buffer.from(doc.get('bytes'))))
}

function writeLocal(relative, bytes) {
  const file = path.join(dataRoot, ...relative.split('/'))
  rawFs.mkdirSync(path.dirname(file), { recursive: true })
  rawFs.writeFileSync(file, bytes, { mode: 0o600 })
  rawFs.chmodSync(file, 0o600)
}

function queueFile(relative, absolute = path.join(dataRoot, ...relative.split('/'))) {
  if (ignoredPath(relative)) return
  if (mediaPath(relative)) {
    if (!bucket) return
    enqueue(`storage:${relative}`, async () => {
      const object = bucket.file(relative)
      if (!rawFs.existsSync(absolute)) {
        await object.delete({ ignoreNotFound: true })
        return
      }
      await bucket.upload(absolute, { destination: relative, validation: 'crc32c' })
    })
    return
  }
  if (backend !== 'firestore') return
  enqueue(`firestore:${relative}`, async () => {
    if (!rawFs.existsSync(absolute)) return deleteFirestore(relative)
    await writeFirestore(relative, rawFs.readFileSync(absolute))
  })
}

function queueDelete(relative) {
  if (ignoredPath(relative)) return
  if (mediaPath(relative)) {
    if (bucket) enqueue(`storage:${relative}`, () => bucket.file(relative).delete({ ignoreNotFound: true }).then(() => {}))
    return
  }
  if (backend !== 'firestore') return
  enqueue(`firestore:${relative}`, () => deleteFirestore(relative))
}

async function hydrateMedia() {
  if (!bucket) return
  for (const prefix of ['uploads/', 'shared/media/']) {
    const [objects] = await bucket.getFiles({ prefix })
    for (const object of objects) {
      const relative = object.name
      if (!relative.startsWith(prefix) || relative.endsWith('/') || relative.split('/').includes('..')) continue
      const [contents] = await object.download()
      writeLocal(relative, contents)
    }
  }
}

function wrapPathMethod(name, after) {
  return (...args) => {
    const result = rawFs[name](...args)
    after(args)
    return result
  }
}

const proxiedFs = new Proxy(rawFs, {
  get(target, property) {
    if (property === 'writeFileSync' || property === 'appendFileSync') {
      return (...args) => {
        const result = rawFs[property](...args)
        const relative = dataPath(args[0])
        if (relative) queueFile(relative)
        return result
      }
    }
    if (property === 'renameSync') {
      return (...args) => {
        const result = rawFs.renameSync(...args)
        const from = dataPath(args[0]), to = dataPath(args[1])
        if (from && from !== to) queueDelete(from)
        if (to) queueFile(to)
        return result
      }
    }
    if (property === 'unlinkSync') {
      return wrapPathMethod('unlinkSync', args => {
        const relative = dataPath(args[0])
        if (relative) queueDelete(relative)
      })
    }
    if (property === 'copyFileSync' || property === 'linkSync') {
      return (...args) => {
        const result = rawFs[property](...args)
        const relative = dataPath(args[1])
        if (relative) queueFile(relative)
        return result
      }
    }
    if (property === 'rmSync') {
      return (...args) => {
        const relative = dataPath(args[0])
        const result = rawFs.rmSync(...args)
        if (relative) {
          if (relative.startsWith('uploads/') || relative.startsWith('shared/media/')) {
            const prefix = relative.endsWith('/') ? relative : relative + '/'
            enqueue(`storage-prefix:${prefix}`, async () => {
              if (!bucket) return
              const [objects] = await bucket.getFiles({ prefix })
              await Promise.all(objects.map(object => object.delete({ ignoreNotFound: true })))
            })
            if (backend === 'firestore' && relative.startsWith('uploads/')) {
              const prefix = relative.replace(/^uploads\//, '')
              enqueue(`firestore-prefix:uploads/${prefix}`, () => deleteFirestorePrefix(`uploads/${prefix}`))
            }
          } else {
            enqueue(`firestore-prefix:${relative}`, () => deleteFirestorePrefix(relative))
          }
        }
        return result
      }
    }
    return Reflect.get(target, property)
  }
})

export async function initializeDataFs({ dir, store = process.env.DATA_STORE || 'local', projectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT, collection = process.env.FIRESTORE_COLLECTION || 'opengym_data', mediaBucket = process.env.MEDIA_BUCKET, firestoreClient: injectedFirestore = null, storageClient: injectedStorage = null } = {}) {
  dataRoot = path.resolve(dir || '/data')
  backend = store
  rawFs.mkdirSync(dataRoot, { recursive: true })
  pending = new Map()
  paths = new Set()
  flushing = null

  bucket = null
  files = null
  if (mediaBucket) {
    storageClient = injectedStorage || new Storage()
    bucket = storageClient.bucket(mediaBucket)
  }
  if (!['local', 'firestore'].includes(backend)) throw new Error(`unsupported DATA_STORE: ${backend}`)
  if (backend === 'local') {
    await hydrateMedia()
    return { imported: false }
  }

  firestoreClient = injectedFirestore || new Firestore(projectId ? { projectId } : {})
  files = firestoreClient.collection(collection)
  const documents = await files.get()
  const imported = documents.empty
  if (imported) {
    const importLocal = dirName => {
      for (const entry of rawFs.readdirSync(dirName, { withFileTypes: true })) {
        const absolute = path.join(dirName, entry.name)
        if (entry.isDirectory()) { importLocal(absolute); continue }
        const relative = path.relative(dataRoot, absolute).split(path.sep).join('/')
        if (ignoredPath(relative)) continue
        if (mediaPath(relative)) {
          if (bucket) {
            enqueue(`storage:${relative}`, async () => {
              const object = bucket.file(relative)
              const [exists] = await object.exists()
              if (exists) throw new Error(`Cloud Storage object already exists: ${relative}`)
              await bucket.upload(absolute, { destination: relative, validation: 'crc32c' })
            })
          }
          continue
        }
        const contents = rawFs.readFileSync(absolute)
        enqueue(`firestore:${relative}`, () => writeFirestore(relative, contents))
      }
    }
    importLocal(dataRoot)
    if (pending.size) await flushDataFs()
  }
  for (const doc of documents.docs) {
    const data = doc.data()
    if (typeof data.path !== 'string' || path.isAbsolute(data.path) || data.path.split('/').includes('..')) {
      throw new Error(`invalid Firestore data path in ${doc.id}`)
    }
    if (mediaPath(data.path)) continue
    const bytes = await readFirestoreBytes(doc.ref, data)
    if (bytes.length !== data.size) throw new Error(`corrupt Firestore data for ${data.path}`)
    writeLocal(data.path, bytes)
    paths.add(data.path)
  }
  await hydrateMedia()
  return { imported }
}

export async function closeDataFs() {
  await flushDataFs()
  await firestoreClient?.terminate()
}

export function flushDataFs() {
  if (backend !== 'firestore' && !bucket) return Promise.resolve()
  if (flushing) return flushing.then(() => pending.size ? flushDataFs() : undefined)
  flushing = drainDataFs().finally(() => { flushing = null })
  return flushing.then(() => pending.size ? flushDataFs() : undefined)
}

async function drainDataFs() {
  while (pending.size) {
    const batch = [...pending.entries()]
    pending.clear()
    const results = await Promise.allSettled(batch.map(([, work]) => work()))
    const failures = []
    for (let i = 0; i < results.length; i++) {
      const result = results[i]
      if (result.status === 'rejected') {
        const [key, work] = batch[i]
        if (!pending.has(key)) pending.set(key, work)
        failures.push(result.reason)
      }
    }
    if (failures.length) {
      const error = new AggregateError(failures, 'could not persist request data')
      console.error('persistent data write failed:', error.message)
      throw error
    }
  }
}

export default proxiedFs
