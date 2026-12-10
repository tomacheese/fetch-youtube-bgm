const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * 一時的なエラー (429 / 503) かどうかを判定する
 *
 * @param error 捕捉したエラー
 * @returns 429 / 503 の HTTP エラーであれば true
 */
export function isTransientHttpError(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response
    ?.status
  return status === 429 || status === 503
}

/**
 * 一時的なエラー (429 / 503) のとき、指数バックオフで再試行する
 *
 * @param fn 実行する処理
 * @param retries 最大再試行回数
 * @param baseDelayMs 初回の待機時間 (ミリ秒)。再試行ごとに 2 倍にする
 * @param wait 待機関数 (テスト用に差し替え可能)
 * @returns fn の戻り値
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  retries = 3,
  baseDelayMs = 2000,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= retries || !isTransientHttpError(error)) {
        throw error
      }
      await wait(baseDelayMs * 2 ** attempt)
    }
  }
}

let nextSlot = 0

/**
 * 呼び出しを最低 intervalMs ミリ秒の間隔に直列化する (プロセス全体で共有)
 *
 * @param intervalMs 呼び出し間隔 (ミリ秒)
 */
export async function throttle(intervalMs: number): Promise<void> {
  const now = Date.now()
  const at = Math.max(now, nextSlot)
  nextSlot = at + intervalMs
  if (at > now) {
    await sleep(at - now)
  }
}
