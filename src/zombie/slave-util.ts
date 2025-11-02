export interface SlaveArgs {
  target: string
  stock: boolean
  intent?: string
  threads: number
  origin: string
}

export function parseSlaveArgs(rawArgs: Array<string | number | boolean>): SlaveArgs | null {
  if (rawArgs.length < 1) return null

  const [targetRaw, stockRaw, intentRaw, threadsRaw, originRaw] = rawArgs
  if (typeof targetRaw !== 'string' || targetRaw.length === 0) return null

  let _stock = false
  if (typeof stockRaw === 'boolean') _stock = stockRaw

  const intent = typeof intentRaw === 'string' && intentRaw.length > 0 ? intentRaw : undefined

  let threads = 1
  if (typeof threadsRaw === 'number' && Number.isFinite(threadsRaw)) {
    threads = Math.max(1, Math.floor(threadsRaw))
  } else if (typeof threadsRaw === 'string') {
    const parsed = Number(threadsRaw)
    if (Number.isFinite(parsed)) threads = Math.max(1, Math.floor(parsed))
  }

  const origin = typeof originRaw === 'string' && originRaw.length > 0 ? originRaw : 'unknown'

  return { target: targetRaw, stock: _stock, intent, threads, origin }
}

export function createHGWOptions(_stock: boolean) {
  return _stock ? { stock: true } : undefined
}
