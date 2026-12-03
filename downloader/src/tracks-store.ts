import { writeJsonAtomicSync } from '@book000/node-utils'
import fs from 'node:fs'

/** 共有ファイルの更新を直列化し、読み手には完全な JSON のみを公開する。 */
export function updateTracks<T>(file: string, update: (tracks: T) => void): T {
  const lock = `${file}.lock`
  const deadline = Date.now() + 10_000
  const wait = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
        Date.now() >= deadline
      ) {
        throw error
      }
      Atomics.wait(wait, 0, 0, 25)
    }
  }
  try {
    const tracks = (
      fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
    ) as T
    update(tracks)
    writeJsonAtomicSync(file, tracks)
    return tracks
  } finally {
    fs.rmdirSync(lock)
  }
}
