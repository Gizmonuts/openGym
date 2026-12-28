import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import dataFs, { closeDataFs, flushDataFs, initializeDataFs } from '../data-fs.js'

class FakeFirestore {
  constructor() { this.docs = new Map(); this.maxBatchWrites = 0 }
  collection(name) { return new FakeCollection(this, name) }
  batch() {
    const database = this
    const writes = []
    return {
      set(ref, data) { writes.push(() => database.docs.set(ref.path, structuredClone(data))) },
      delete(ref) { writes.push(() => database.docs.delete(ref.path)) },
      async commit() { database.maxBatchWrites = Math.max(database.maxBatchWrites, writes.length); for (const write of writes) write() }
    }
  }
  async terminate() {}
}

class FakeCollection {
  constructor(db, prefix) { this.firestore = db; this.db = db; this.prefix = prefix }
  doc(id) { return new FakeDoc(this.db, `${this.prefix}/${id}`) }
  orderBy() { return this }
  async get() {
    const prefix = this.prefix + '/'
    const docs = [...this.db.docs.entries()]
      .filter(([name]) => name.startsWith(prefix) && !name.slice(prefix.length).includes('/'))
      .map(([name, data]) => new FakeDoc(this.db, name).snapshot(data))
      .sort((a, b) => (a.get('index') ?? 0) - (b.get('index') ?? 0))
    return { docs, size: docs.length, empty: docs.length === 0 }
  }
}

class FakeDoc {
  constructor(db, path) { this.db = db; this.path = path; this.id = path.split('/').at(-1) }
  collection(name) { return new FakeCollection(this.db, `${this.path}/${name}`) }
  snapshot(data) {
    return {
      id: this.id,
      ref: this,
      data: () => structuredClone(data),
      get: key => data[key]
    }
  }
  async get() {
    const data = this.db.docs.get(this.path)
    return { exists: !!data, data: () => data && structuredClone(data), get: key => data?.[key] }
  }
  async set(data) { this.db.docs.set(this.path, structuredClone(data)) }
  async delete() { this.db.docs.delete(this.path) }
}

class FakeStorage {
  constructor() { this.objects = new Map() }
  bucket() { return this }
  file(name) {
    return {
      name,
      async delete() { this.storage.objects.delete(name) },
      async download() { return [Buffer.from(this.storage.objects.get(name))] },
      storage: this
    }
  }
  async upload(source, { destination }) {
    this.objects.set(destination, fs.readFileSync(source))
  }
  async getFiles({ prefix }) {
    return [[...this.objects.keys()].filter(name => name.startsWith(prefix)).map(name => this.file(name))]
  }
}

test('Firestore data files import once, hydrate on restart, chunk large files, and delete', async () => {
  const firstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-firestore-a-'))
  const secondDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-firestore-b-'))
  const db = new FakeFirestore()
  try {
    fs.writeFileSync(path.join(firstDir, 'db.json'), '{"users":[]}')
    const first = await initializeDataFs({ dir: firstDir, store: 'firestore', firestoreClient: db })
    assert.equal(first.imported, true)
    assert.equal(db.docs.size, 1)

    dataFs.writeFileSync(path.join(firstDir, 'state-user.json'), Buffer.alloc(800000, 'a'))
    await flushDataFs()
    const largeDoc = [...db.docs.entries()].find(([, doc]) => doc.path === 'state-user.json')
    assert.ok(largeDoc)
    assert.equal(largeDoc[1].chunks, 2)

    dataFs.writeFileSync(path.join(firstDir, 'large-state.json'), Buffer.alloc(9 * 1024 * 1024, 'b'))
    await flushDataFs()
    assert.ok(db.maxBatchWrites <= 10, 'Firestore chunk batches stay below its request-size limit')

    const second = await initializeDataFs({ dir: secondDir, store: 'firestore', firestoreClient: db })
    assert.equal(second.imported, false)
    assert.equal(fs.readFileSync(path.join(secondDir, 'db.json'), 'utf8'), '{"users":[]}')
    assert.equal(fs.statSync(path.join(secondDir, 'db.json')).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.join(secondDir, 'state-user.json')).size, 800000)

    dataFs.unlinkSync(path.join(secondDir, 'db.json'))
    await flushDataFs()
    assert.equal([...db.docs.values()].some(doc => doc.path === 'db.json'), false)
  } finally {
    await closeDataFs()
    fs.rmSync(firstDir, { recursive: true, force: true })
    fs.rmSync(secondDir, { recursive: true, force: true })
  }
})

test('uploaded media synchronizes to Cloud Storage and hydrates on restart', async () => {
  const firstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-storage-a-'))
  const secondDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-storage-b-'))
  const storage = new FakeStorage()
  try {
    await initializeDataFs({ dir: firstDir, store: 'local', mediaBucket: 'media', storageClient: storage })
    const mediaFile = path.join(firstDir, 'uploads', 'user-1', 'clip.mp4')
    fs.mkdirSync(path.dirname(mediaFile), { recursive: true })
    dataFs.writeFileSync(mediaFile, 'uploaded-video')
    await flushDataFs()
    assert.equal(storage.objects.get('uploads/user-1/clip.mp4').toString(), 'uploaded-video')

    await initializeDataFs({ dir: secondDir, store: 'local', mediaBucket: 'media', storageClient: storage })
    const hydratedFile = path.join(secondDir, 'uploads', 'user-1', 'clip.mp4')
    assert.equal(fs.readFileSync(hydratedFile, 'utf8'), 'uploaded-video')
    assert.equal(fs.statSync(hydratedFile).mode & 0o777, 0o600)

    dataFs.unlinkSync(hydratedFile)
    await flushDataFs()
    assert.equal(storage.objects.has('uploads/user-1/clip.mp4'), false)
  } finally {
    await closeDataFs()
    fs.rmSync(firstDir, { recursive: true, force: true })
    fs.rmSync(secondDir, { recursive: true, force: true })
  }
})
