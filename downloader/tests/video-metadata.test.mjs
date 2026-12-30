import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('fetches metadata of the audio-only format, not the default video+audio format', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-metadata-'))
  try {
    const argsFile = path.join(dir, 'args.txt')
    fs.writeFileSync(
      path.join(dir, 'yt-dlp'),
      String.raw`#!/bin/sh
printf '%s\n' "$@" > "${argsFile}"
prev=""
for arg in "$@"; do
  if [ "$prev" = "-f" ] && [ "$arg" = "ba" ]; then
    echo "199;3213680"
    exit 0
  fi
  prev="$arg"
done
echo "199;3213692"
`,
      { mode: 0o755 },
    )
    const script = `
      require('ts-node/register')
      const constants = require('./src/constants')
      constants.DOWNLOAD_TEMP_DIR = process.argv[1]
      const { getVideoMetadata } = require('./src/lib')
      getVideoMetadata('abcdefghijk').then((result) =>
        process.stdout.write(JSON.stringify(result)),
      )
    `
    const child = spawnSync(process.execPath, ['-e', script, dir], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      },
      encoding: 'utf8',
    })
    assert.equal(child.status, 0, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout), {
      duration: 199,
      filesizeApprox: 3_213_680,
    })
    const args = fs.readFileSync(argsFile, 'utf8').split('\n')
    assert.equal(args[args.indexOf('-f') + 1], 'ba')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const load = createRequire(import.meta.url)
load('ts-node/register')

/**
 * 保存値と取得値を与えて一次フィルタを実行し、ダウンロード対象になった動画 ID を返す
 */
async function runFilter(previous, fetched) {
  const lib = load('../src/lib')
  const configuration = load('../src/configuration')
  const { ParallelFetchVideoMetadata } = load('../src/main')
  const vid = 'abcdefghijk'
  const methods = [
    mock.method(lib, 'getVideoMetadataStore', () => ({ [vid]: previous })),
    mock.method(lib, 'getVideoMetadata', async () => fetched),
    mock.method(lib, 'getTrack', async () => ({ vid })),
    mock.method(configuration, 'getConfig', () => ({})),
    mock.method(lib, 'getFilename', () => 'track.mp3'),
    mock.method(lib, 'updateTrackTags', () => {}),
    mock.method(fs, 'existsSync', () => true),
  ]
  try {
    const result = await new ParallelFetchVideoMetadata([vid]).runAll(1)
    return result.idsToProcess
  } finally {
    for (const method of methods) method.mock.restore()
  }
}

const base = { duration: 199, filesizeApprox: 3_213_680 }

test('skips a video whose audio metadata is unchanged', async () => {
  assert.deepEqual(await runFilter(base, { ...base }), [])
})

test('processes a video whose duration changed', async () => {
  assert.deepEqual(await runFilter(base, { ...base, duration: 200 }), [
    'abcdefghijk',
  ])
})

test('processes a video whose audio filesize changed', async () => {
  assert.deepEqual(
    await runFilter(base, { ...base, filesizeApprox: 3_213_692 }),
    ['abcdefghijk'],
  )
})

/**
 * 偽の yt-dlp を指定の stderr で失敗させ、getVideoMetadata の警告に渡した Sentry 向けの指定を返す
 */
function warnMetaForStderr(message) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-metadata-'))
  try {
    fs.writeFileSync(
      path.join(dir, 'yt-dlp'),
      `#!/bin/sh\necho "${message}" >&2\nexit 1\n`,
      { mode: 0o755 },
    )
    const script = `
      require('ts-node/register')
      require('./src/constants').DOWNLOAD_TEMP_DIR = process.argv[1]
      const { Logger } = require('@book000/node-utils')
      let meta = null
      Logger.prototype.warn = (_message, _error, value) => { meta = value ?? null }
      require('./src/lib').getVideoMetadata('abcdefghijk').then(() =>
        process.stdout.write(JSON.stringify(meta)),
      )
    `
    const child = spawnSync(process.execPath, ['-e', script, dir], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      },
      encoding: 'utf8',
    })
    assert.equal(child.status, 0, child.stderr)
    return JSON.parse(child.stdout)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('groups YouTube bot check failures under one fingerprint', () => {
  assert.deepEqual(
    warnMetaForStderr(
      'ERROR: [youtube] abcdefghijk: Sign in to confirm you’re not a bot.',
    ),
    {
      fingerprint: ['youtube-metadata-fail-open'],
      tags: { videoId: 'abcdefghijk' },
    },
  )
})

test('keeps other metadata failures separate', () => {
  assert.equal(
    warnMetaForStderr(
      'ERROR: [youtube] abcdefghijk: Sign in to confirm your age',
    ),
    null,
  )
})

test('groups fail-open warnings under one fingerprint', async () => {
  const { Logger } = load('@book000/node-utils')
  const warn = mock.method(Logger.prototype, 'warn', () => {})
  try {
    await runFilter(base, null)
    assert.deepEqual(warn.mock.calls[0].arguments[2], {
      fingerprint: ['youtube-metadata-fail-open'],
      tags: { videoId: 'abcdefghijk' },
    })
  } finally {
    warn.mock.restore()
  }
})
