import { closeDataFs, initializeDataFs } from './data-fs.js'

if ((process.env.DATA_STORE || '') !== 'firestore') {
  throw new Error('set DATA_STORE=firestore before importing local data')
}

const result = await initializeDataFs({ dir: process.env.DATA_DIR || '/data' })
if (!result.imported) {
  await closeDataFs()
  throw new Error('the Firestore collection is not empty; refusing to merge local data into it')
}

await closeDataFs()
console.log('Local data imported into Firestore.')
