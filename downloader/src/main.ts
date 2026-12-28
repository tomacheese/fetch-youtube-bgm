import fs, { promises as fsPromises } from 'node:fs'
import path from 'node:path'
import { getConfig } from './configuration'
import { sendDiscordMessage } from './discord'
import {
  addId3Tag,
  addTrack,
  METADATA_FAIL_OPEN_FINGERPRINT,
  recreateDirectories,
  downloadVideo,
  DownloadResult,
  getClippedArtwork,
  getEchoPrint,
  getFilename,
  getHumanReadableSize,
  getId3TagFileUrl,
  getPlaylistVideoIds,
  getTrack,
  getDefinedTracks,
  getVideoInformation,
  getVideoMetadata,
  getVideoMetadataStore,
  normalizeVolume,
  updateArtwork,
  trimAndAddSilence,
  isSetArtwork,
  getArtworkData,
  updateVideoMetadata,
  updateTrackTags,
  pruneVideoMetadataStore,
  VideoMetadata,
} from './lib'
import { Logger } from '@book000/node-utils'
import { DOWNLOAD_TEMP_DIR } from './constants'

const MAX_DOWNLOAD_RETRIES = 3

class ParallelDownloadVideo {
  private readonly ids: string[]
  private readonly videoCount: number
  private readonly successfulIds: string[] = []

  constructor(ids: string[]) {
    this.ids = [...ids]
    this.videoCount = ids.length
  }

  /**
   * すべての動画をダウンロードする
   *
   * @param runnerCount 並列実行数 (デフォルト: 3)
   * @returns 成功したダウンロードの動画 ID 配列
   */
  public async runAll(runnerCount = 3): Promise<string[]> {
    const runners = []
    for (let i = 0; i < runnerCount; i++) {
      runners.push(this.runner(i))
    }

    await Promise.all(runners)
    return this.successfulIds
  }

  private async runner(runnerId: number) {
    const logger = Logger.configure(
      `ParallelDownloadVideo.runner#${runnerId.toString()}`,
    )
    logger.info(`Starting download runner #${runnerId}`)
    while (this.ids.length > 0) {
      const id = this.ids.pop()
      if (!id) {
        break
      }
      const videoIndex = this.videoCount - this.ids.length
      logger.info(`📥 Downloading ${id} (${videoIndex} / ${this.videoCount})`)
      const success = await this.runDownloadVideo(id)
      if (success) {
        this.successfulIds.push(id)
      }
    }
  }

  /**
   * 動画をダウンロードする
   *
   * @param id 動画 ID
   * @returns ダウンロードに成功した場合は true、失敗した場合は false
   */
  async runDownloadVideo(id: string): Promise<boolean> {
    const logger = Logger.configure(
      `ParallelDownloadVideo.runDownloadVideo#${id}`,
    )
    const filePath = path.join(DOWNLOAD_TEMP_DIR, `${id}.mp3`)

    let lastResult: DownloadResult | null = null
    let lastAttempt = 0

    for (let i = 0; i < MAX_DOWNLOAD_RETRIES; i++) {
      lastAttempt = i + 1
      lastResult = downloadVideo(id)
      if (lastResult.success) {
        try {
          const stats = await fsPromises.stat(filePath)
          const humanFileSize = getHumanReadableSize(stats.size)
          logger.info(`✅ Successfully downloaded ${id} (${humanFileSize})`)
          return true
        } catch (error) {
          logger.warn(`⚠️ Failed to get file stats for ${id}:`, error as Error)
          // ファイル情報の取得に失敗してもリトライを継続する
        }
      }
      logger.info(`❌ Failed to download ${id}. Retry after 3 seconds...`)
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }

    try {
      await fsPromises.access(filePath)
    } catch {
      const detail = [
        `videoId=${id}`,
        `attempt=${lastAttempt.toString()}/${MAX_DOWNLOAD_RETRIES.toString()}`,
        `exitCode=${lastResult?.exitCode ?? 'unknown'}`,
        lastResult?.stderr ? `stderr=${lastResult.stderr}` : undefined,
      ]
        .filter(Boolean)
        .join(' ')
      logger.warn(
        `⚠️ Skipping ${id} due to download failure after ${MAX_DOWNLOAD_RETRIES} retries`,
        new Error(detail),
      )
      return false
    }
    return true
  }
}

export class ParallelFetchVideoMetadata {
  private readonly ids: string[]
  private readonly videoCount: number
  private readonly store: Record<string, VideoMetadata | undefined>
  private readonly metadataByVideoId = new Map<string, VideoMetadata>()
  private readonly idsToProcess: string[] = []

  constructor(ids: string[]) {
    this.ids = [...ids]
    this.videoCount = ids.length
    this.store = getVideoMetadataStore()
  }

  /**
   * すべての動画についてメタデータ一次フィルタを実行する
   *
   * @param runnerCount 並列実行数 (デフォルト: 5)
   * @returns 処理が必要な動画 ID と、そのうち新規に取得できたメタデータ
   */
  public async runAll(runnerCount = 5): Promise<{
    idsToProcess: string[]
    metadataByVideoId: Map<string, VideoMetadata>
  }> {
    const runners = []
    for (let i = 0; i < runnerCount; i++) {
      runners.push(this.runner(i))
    }

    await Promise.all(runners)
    return {
      idsToProcess: this.idsToProcess,
      metadataByVideoId: this.metadataByVideoId,
    }
  }

  private async runner(runnerId: number) {
    const logger = Logger.configure(
      `ParallelFetchVideoMetadata.runner#${runnerId.toString()}`,
    )
    logger.info(`Starting metadata check runner #${runnerId}`)
    while (this.ids.length > 0) {
      const id = this.ids.pop()
      if (!id) {
        break
      }
      const videoIndex = this.videoCount - this.ids.length
      logger.info(
        `📊 Checking metadata for ${id} (${videoIndex} / ${this.videoCount})`,
      )
      await this.checkVideo(id)
    }
  }

  /**
   * 動画のメタデータを取得し、前回値と比較して処理が必要かどうかを判定する
   *
   * @param id 動画 ID
   */
  private async checkVideo(id: string) {
    const logger = Logger.configure(
      `ParallelFetchVideoMetadata.checkVideo#${id}`,
    )
    const metadata = await getVideoMetadata(id)
    if (!metadata) {
      logger.warn(
        `⚠️ Failed to get metadata for ${id}, treating as changed`,
        undefined,
        { fingerprint: METADATA_FAIL_OPEN_FINGERPRINT, tags: { videoId: id } },
      )
      this.idsToProcess.push(id)
      return
    }

    const previous = this.store[id]
    // 1 つ目の条件が false なら previous は存在するため、
    // 2 つ目の条件では previous を non-null として扱ってよい(TS の型絞り込みによる)
    const changed =
      previous?.duration !== metadata.duration ||
      previous.filesizeApprox !== metadata.filesizeApprox

    if (!changed && (await this.hasExistingTrackFile(id))) {
      logger.info(`⏭️ Skipping ${id} because metadata is unchanged`)
      return
    }

    this.metadataByVideoId.set(id, metadata)
    this.idsToProcess.push(id)
  }

  /**
   * 前回処理時に生成されたはずの mp3 ファイルが、現在もディスク上に存在するかを確認する
   *
   * メタデータに変更がなくても、出力先ファイルが外部要因(手動削除・破損等)で
   * 失われている場合は再処理が必要なため、スキップ判定の前提としてこのチェックを行う
   *
   * トラック情報を取得できなかった場合は、ファイル名を決められないため false を返す (再処理扱い)
   *
   * @param id 動画 ID
   * @returns ファイルが存在すれば true
   */
  private async hasExistingTrackFile(id: string): Promise<boolean> {
    const config = getConfig()
    let track
    try {
      track = await getTrack(id)
    } catch (error) {
      Logger.configure(
        `ParallelFetchVideoMetadata.hasExistingTrackFile#${id}`,
      ).warn(
        `⚠️ Failed to get track information for ${id}, treating as changed: ${(error as Error).message}`,
      )
      return false
    }
    const filename = getFilename(config, track)
    const file = `/data/tracks/${filename}`
    if (!fs.existsSync(file)) {
      return false
    }
    updateTrackTags(file, track)
    return true
  }
}

export class ParallelProcessVideo {
  private readonly ids: string[]
  private readonly videoCount: number
  private readonly metadataByVideoId: Map<string, VideoMetadata>

  constructor(ids: string[], metadataByVideoId: Map<string, VideoMetadata>) {
    this.ids = [...ids]
    this.videoCount = ids.length
    this.metadataByVideoId = metadataByVideoId
  }

  public async runAll(runnerCount = 3) {
    const runners = []
    for (let i = 0; i < runnerCount; i++) {
      runners.push(this.runner(i))
    }

    await Promise.all(runners)
  }

  private async runner(runnerId: number) {
    const logger = Logger.configure(
      `ParallelProcessVideo.runner#${runnerId.toString()}`,
    )
    while (this.ids.length > 0) {
      const id = this.ids.pop()
      if (!id) {
        break
      }
      const videoIndex = this.videoCount - this.ids.length
      logger.info(`🎵 Processing ${id} (${videoIndex} / ${this.videoCount})`)
      await this.processVideo(id, videoIndex, this.videoCount)
    }
  }

  /**
   * 動画を処理する
   *
   * - 音量を正規化
   * - 登録トラック情報を元に ID3 タグを付与
   * - echoprint (音声指紋) を元にダウンロード済み & 変更がないかどうかを判定
   * - Discord に通知
   *
   * @param id 動画 ID
   * @param videoIndex 動画のインデックス
   * @param videoCount 動画の総数
   */
  private async processVideo(
    id: string,
    videoIndex: number,
    videoCount: number,
  ) {
    const logger = Logger.configure(`ParallelProcessVideo.processVideo#${id}`)
    const config = getConfig()
    const downloadedFilePath = path.join(DOWNLOAD_TEMP_DIR, `${id}.mp3`)

    // ダウンロードファイルの存在確認
    try {
      await fsPromises.access(downloadedFilePath)
    } catch {
      logger.warn(`⚠️ Downloaded file not found for ${id}, skipping processing`)
      return
    }

    let videoInfo = null
    try {
      videoInfo = await getVideoInformation(id)
    } catch (error) {
      logger.error('Failed to get video information', error as Error)
    }
    if (!videoInfo) {
      logger.info(
        `❌ Failed to get video information. Retry after 5 seconds...`,
      )
      await new Promise((resolve) => setTimeout(resolve, 5000))
      try {
        videoInfo = await getVideoInformation(id)
      } catch (error) {
        logger.error('Failed to get video information (retry)', error as Error)
      }
    }
    if (videoInfo) {
      logger.info(`📺 ${videoInfo.title}`)
      logger.info(`🎤 ${videoInfo.artist}`)
    }

    // 登録されているトラック情報を取得
    let track
    try {
      track = await getTrack(id)
    } catch (error) {
      // MusicBrainz の一時的な障害 (503 等) で全体を止めず、この動画だけ次回へ持ち越す
      logger.warn(
        `⚠️ Failed to get track information for ${id}, skipping processing: ${(error as Error).message}`,
      )
      return
    }
    if (!track.track && getDefinedTracks().every((item) => item.vid !== id)) {
      // トラック情報がない場合は、デフォルト値を設定
      addTrack(id, videoInfo)
    }
    logger.info(`🎵 ${track.track}`)
    logger.info(`🎤 ${track.artist}`)

    // 音量を正規化
    logger.info(`🔊 Normalizing volume of ${id}`)
    const normalizeResult = normalizeVolume(downloadedFilePath)
    for (const line of normalizeResult.toString().split('\n')) {
      logger.info(`  > ${line}`)
    }

    // 前後の空白を削除し、無音を追加
    const secondsForSilence = 2
    logger.info(
      `🎵 Trim and add ${secondsForSilence} seconds of silence for ${id}`,
    )
    const trimAndAddSilenceResult = trimAndAddSilence(
      downloadedFilePath,
      secondsForSilence,
    )
    for (const line of trimAndAddSilenceResult.toString().split('\n')) {
      logger.info(`  > ${line}`)
    }

    logger.info(`📃 Adding ID3 tag for ${track.vid}`)
    addId3Tag(track, videoIndex, videoCount)

    // トピック(YouTube Music)の場合、リサイズしたアートワークへ更新をする
    if (videoInfo?.artist.endsWith(' - Topic')) {
      const artwork = await getClippedArtwork(id)
      if (artwork) {
        logger.info(`🎨 Updating clipped artwork for ${id}`)
        updateArtwork(id, artwork)
      }
    }
    // アートワークが設定されていない場合、設定
    else if (!isSetArtwork(downloadedFilePath)) {
      logger.info(`🎨 Setting artwork for ${id}`)
      const artwork = await getArtworkData(id)
      if (artwork) {
        updateArtwork(id, Buffer.from(artwork))
      }
    }

    const filename = getFilename(config, track)

    // ファイル名が変わったために残っている、同じ動画 ID の古いファイルを削除する
    const oldEqualFilename = fs.readdirSync('/data/tracks/').filter((file) => {
      const fileUrl = getId3TagFileUrl(`/data/tracks/${file}`)
      return file !== filename && fileUrl?.split('/').pop() === id
    })
    for (const oldFile of oldEqualFilename) {
      logger.info(`🗑️ Deleting old file: ${oldFile}`)
      fs.unlinkSync(`/data/tracks/${oldFile}`)
    }

    // 音声指紋が同じなら内容は変わっていないため、コピーせずスキップする。
    // 指紋の算出に失敗しても全体を止めないよう、別内容として扱う
    let isSameAudio = false
    if (fs.existsSync(`/data/tracks/${filename}`)) {
      try {
        isSameAudio =
          getEchoPrint(`/data/tracks/${filename}`) ===
          getEchoPrint(downloadedFilePath)
      } catch (error) {
        logger.warn(
          `⚠️ Failed to compare audio fingerprints for ${id}, copying anyway:`,
          error as Error,
        )
      }
    }
    if (isSameAudio) {
      updateTrackTags(`/data/tracks/${filename}`, track)
      logger.info(`⏭️ Skipping because the file is the same: ${id}`)
      this.updateMetadataStoreIfFetched(id)
      return
    }

    // ファイルをコピー
    await new Promise<void>((resolve) => {
      fs.createReadStream(downloadedFilePath)
        .pipe(fs.createWriteStream(`/data/tracks/${filename}`))
        .on('finish', () => {
          resolve()
        })
    })

    // 一時ファイルを削除
    try {
      await fsPromises.unlink(downloadedFilePath)
    } catch {
      // ファイルが存在しない場合は何もしない
    }

    logger.info(`✅ Successfully processed ${id}`)
    this.updateMetadataStoreIfFetched(id)

    const baseUrl = process.env.BASE_URL ?? undefined
    const editUrl = baseUrl ? `${baseUrl}?vid=${id}` : undefined

    await sendDiscordMessage(config, '', {
      title: `Downloaded ${id}`,
      url: editUrl,
      color: 0x00_ff_00,
      fields: [
        {
          name: 'Title',
          value: track.track ?? '*Unknown*',
          inline: true,
        },
        {
          name: 'Artist',
          value: track.artist ?? '*Unknown*',
          inline: true,
        },
        {
          name: 'Album',
          value: track.album ?? '*Unknown*',
          inline: true,
        },
        {
          name: 'YouTube',
          value: `https://youtu.be/${id}`,
          inline: true,
        },
      ],
    })
  }

  /**
   * 一次フィルタで取得済みのメタデータがあれば、専用ストアへ反映する
   *
   * 一次フィルタが失敗していた動画 ID については、更新に使えるメタデータが
   * 存在しないためストアを更新しない(前回値のまま据え置き、次回実行時に
   * 再度「変更あり」として扱われる)
   *
   * @param id 動画 ID
   */
  private updateMetadataStoreIfFetched(id: string) {
    const metadata = this.metadataByVideoId.get(id)
    if (metadata) {
      updateVideoMetadata(id, metadata)
    }
  }
}

/**
 * プレイリストから削除された動画の音楽ファイルを削除する
 *
 * @param ids プレイリストに含まれる動画 ID
 */
function deleteRemovedTracks(ids: string[]) {
  const logger = Logger.configure('deleteRemovedTracks')
  const files = fs.readdirSync('/data/tracks/')
  for (const file of files) {
    const fileUrl = getId3TagFileUrl(`/data/tracks/${file}`)
    if (!fileUrl) {
      continue
    }

    const id = fileUrl.split('/').pop()
    if (!id || ids.includes(id)) {
      continue
    }

    logger.info(`🗑️ Deleting track: ${file}`)
    fs.unlinkSync(`/data/tracks/${file}`)
  }
}

/**
 * m3u8 プレイリストファイルを作成する
 */
function createPlaylistFile() {
  const logger = Logger.configure('createPlaylistFile')
  // 相対パスで表記された m3u8 プレイリストを作成
  const files = fs.readdirSync('/data/tracks/')
  const playlist = files.filter((file) => file.endsWith('.mp3')).join('\n')
  const oldPlaylist = fs.existsSync('/data/tracks/YouTubeDownloadeds.m3u8')
    ? fs.readFileSync('/data/tracks/YouTubeDownloadeds.m3u8').toString()
    : ''
  if (playlist === oldPlaylist) {
    logger.info('⏭️ Skipping because the playlist is the same')
    return
  }
  fs.writeFileSync('/data/tracks/YouTubeDownloadeds.m3u8', playlist)
}

const DETECTION_INTERVAL_SECONDS = process.env.DETECTION_INTERVAL_SECONDS
  ? Number.parseInt(process.env.DETECTION_INTERVAL_SECONDS, 10)
  : 300
const PIPELINE_INTERVAL_SECONDS = process.env.PIPELINE_INTERVAL_SECONDS
  ? Number.parseInt(process.env.PIPELINE_INTERVAL_SECONDS, 10)
  : 3600

let lastKnownIds: string[] = []
let isHeavyRunning = false
let heavyTimeoutHandle: NodeJS.Timeout | undefined

/**
 * 重いダウンロード・変換・後処理パイプラインを 1 回実行する
 *
 * 既にパイプラインが実行中の場合は何もせず終了する(多重実行の防止)。
 * 実行完了後は、成否に関わらず次回の定期実行タイマーを再設定する。
 *
 * @param reason 実行理由(ログ出力用。例: 'startup' | 'scheduled' | 'new-videos-detected')
 */
async function runHeavyPipeline(reason: string) {
  const logger = Logger.configure('runHeavyPipeline')

  if (isHeavyRunning) {
    logger.info(
      `⏭️ Skipping heavy pipeline trigger (${reason}): already running`,
    )
    return
  }

  isHeavyRunning = true
  if (heavyTimeoutHandle) {
    clearTimeout(heavyTimeoutHandle)
    heavyTimeoutHandle = undefined
  }

  try {
    logger.info(`🚀 Starting heavy pipeline (reason: ${reason})`)

    const config = getConfig()
    const playlistId = config.playlistId

    const runnerCountForDownload = process.env.RUNNER_COUNT_FOR_DOWNLOAD
      ? Number.parseInt(process.env.RUNNER_COUNT_FOR_DOWNLOAD, 10)
      : 3
    const runnerCountForProcessing = process.env.RUNNER_COUNT_FOR_PROCESSING
      ? Number.parseInt(process.env.RUNNER_COUNT_FOR_PROCESSING, 10)
      : 3
    const runnerCountForMetadataCheck = process.env
      .RUNNER_COUNT_FOR_METADATA_CHECK
      ? Number.parseInt(process.env.RUNNER_COUNT_FOR_METADATA_CHECK, 10)
      : 5

    logger.info('📝 Configuration:')
    logger.info(`  - Playlist ID: ${playlistId}`)
    logger.info(`  - Discord: ${config.discord ? 'Enabled' : 'Disabled'}`)
    logger.info(
      `  - Using normalize volume app: ${process.env.NORMALIZE_VOLUME_APP ?? 'mp3gain'}`,
    )
    logger.info(`  - Runner count for download: ${runnerCountForDownload}`)
    logger.info(`  - Runner count for processing: ${runnerCountForProcessing}`)
    logger.info(
      `  - Runner count for metadata check: ${runnerCountForMetadataCheck}`,
    )

    logger.info('📁 Recreating directories...')
    recreateDirectories()

    logger.info(`📚 Getting playlist videos for ${playlistId}`)
    const ids = getPlaylistVideoIds(playlistId)

    logger.info(`🎥 Found ${ids.length} videos. Checking metadata...`)

    // メタデータ一次フィルタ: 変更のない動画をダウンロード対象から除外
    const { idsToProcess, metadataByVideoId } =
      await new ParallelFetchVideoMetadata(ids).runAll(
        runnerCountForMetadataCheck,
      )

    logger.info(
      `📊 ${idsToProcess.length}/${ids.length} videos need processing (skipped ${
        ids.length - idsToProcess.length
      } unchanged videos)`,
    )

    if (idsToProcess.length > 0) {
      // プレイリスト動画をダウンロード
      const successfullyDownloadedIds = await new ParallelDownloadVideo(
        idsToProcess,
      ).runAll(runnerCountForDownload)

      logger.info(
        `📥 Successfully downloaded ${successfullyDownloadedIds.length}/${idsToProcess.length} videos`,
      )

      if (successfullyDownloadedIds.length === 0) {
        // 全動画のダウンロードに失敗した場合は、以降の処理を行わず終了する
        logger.warn(
          '⚠️ No videos were successfully downloaded. Skipping processing.',
        )
        return
      }

      // ダウンロードしたプレイリスト動画を処理
      await new ParallelProcessVideo(
        successfullyDownloadedIds,
        metadataByVideoId,
      ).runAll(runnerCountForProcessing)
    }

    // プレイリストにない音楽ファイルを削除
    logger.info('🗑️ Deleting playlist removed tracks...')
    deleteRemovedTracks(ids)

    // 専用ストアからプレイリストに存在しない動画のエントリを削除
    pruneVideoMetadataStore(ids)

    // ダウンロードした音楽ファイルを元にプレイリストファイルを作成
    logger.info('📝 Creating playlist file...')
    createPlaylistFile()

    logger.info('🎉 Successfully finished!')
  } catch (error) {
    logger.error('Failed to run heavy pipeline', error as Error)
  } finally {
    isHeavyRunning = false
    heavyTimeoutHandle = setTimeout(() => {
      ;(async () => {
        await runHeavyPipeline('scheduled')
      })()
    }, PIPELINE_INTERVAL_SECONDS * 1000)
  }
}

/**
 * プレイリストの新規動画 ID を高頻度に検出するループを 1 回実行する
 *
 * 新規 ID を検出した場合、重いパイプラインを即座にトリガーする。
 * 重いパイプラインの完了は待たず、検出ループ自体は直ちに次回をスケジュールする
 * (待ってしまうと、検出自身がトリガーした実行中は高頻度検出が止まってしまうため)。
 * 完了後は、成否に関わらず次回の検出ループをスケジュールする。
 */
function runDetectionLoop() {
  const logger = Logger.configure('runDetectionLoop')

  try {
    const config = getConfig()
    const ids = getPlaylistVideoIds(config.playlistId)
    const newIds = ids.filter((id) => !lastKnownIds.includes(id))
    lastKnownIds = ids

    if (newIds.length > 0) {
      logger.info(
        `🆕 Detected ${newIds.length} new video(s): ${newIds.join(', ')}`,
      )
      ;(async () => {
        await runHeavyPipeline('new-videos-detected')
      })()
    }
  } catch (error) {
    logger.error('Failed to run detection loop', error as Error)
  } finally {
    setTimeout(() => {
      runDetectionLoop()
    }, DETECTION_INTERVAL_SECONDS * 1000)
  }
}

async function main() {
  const logger = Logger.configure('main')

  logger.info('📝 Global configuration:')
  logger.info(`  - Detection interval (sec): ${DETECTION_INTERVAL_SECONDS}`)
  logger.info(`  - Pipeline interval (sec): ${PIPELINE_INTERVAL_SECONDS}`)

  logger.info('📁 Recreating directories...')
  recreateDirectories()

  // 起動時に現在の ID 一覧を取得してベースラインとし、直後に重い処理を 1 回実行する
  const config = getConfig()
  lastKnownIds = getPlaylistVideoIds(config.playlistId)
  await runHeavyPipeline('startup')

  // 常駐ループを開始する(このプロセスは終了しない)
  setTimeout(() => {
    runDetectionLoop()
  }, DETECTION_INTERVAL_SECONDS * 1000)
}

// eslint-disable-next-line unicorn/prefer-module -- CommonJS の起動時のみ実行する。
if (require.main === module) {
  ;(async () => {
    await main().catch((error: unknown) => {
      const logger = Logger.configure('main')
      logger.error('Error', error as Error)
    })
  })()
}
