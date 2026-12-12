import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

/**
 * `import.meta.url` を基準にリポジトリ内のファイルを読み込む。
 *
 * @param {string} relativePath このテストファイルからの相対パス
 * @returns {string} ファイルの内容
 */
const read = (relativePath) =>
  readFileSync(new URL(relativePath, import.meta.url), 'utf8')

for (const project of ['downloader', 'viewer']) {
  test(`${project}: pnpm image tag in Dockerfile matches packageManager`, () => {
    const pkg = JSON.parse(read(`../../${project}/package.json`))
    const expected = /^pnpm@(\d+\.\d+\.\d+)/.exec(pkg.packageManager)?.[1]
    assert.ok(
      expected,
      `packageManager must be pnpm@<version>: ${pkg.packageManager}`,
    )

    const dockerfile = read(`../../${project}/Dockerfile`)
    const tags = dockerfile
      .matchAll(/ghcr\.io\/pnpm\/pnpm:([^\s]+)-alpine/g)
      .map((m) => m[1])
      .toArray()
    assert.ok(
      tags.length > 0,
      `no ghcr.io/pnpm/pnpm image found in ${project}/Dockerfile`,
    )
    for (const tag of tags) {
      assert.equal(
        tag,
        expected,
        `${project}/Dockerfile pnpm tag must equal packageManager`,
      )
    }
  })
}
