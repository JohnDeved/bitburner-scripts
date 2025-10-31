export interface SlaveArgs {
  target: string
  stock: boolean
  intent?: string
  threads: number
  origin: string
  delayMs: number
}

export function parseSlaveArgs(rawArgs: Array<string | number | boolean>): SlaveArgs | null {
  if (rawArgs.length < 1) return null

  const [targetRaw, stockRaw, intentRaw, threadsRaw, originRaw, delayRaw] = rawArgs
  if (typeof targetRaw !== 'string' || targetRaw.length === 0) return null

  let stock = false
  if (typeof stockRaw === 'boolean') stock = stockRaw
  else if (typeof stockRaw === 'number') stock = stockRaw !== 0
  else if (typeof stockRaw === 'string') stock = stockRaw === '1' || stockRaw.toLowerCase() === 'true'

  const intent = typeof intentRaw === 'string' && intentRaw.length > 0 ? intentRaw : undefined

  let threads = 1
  if (typeof threadsRaw === 'number' && Number.isFinite(threadsRaw)) {
    threads = Math.max(1, Math.floor(threadsRaw))
  } else if (typeof threadsRaw === 'string') {
    const parsed = Number(threadsRaw)
    if (Number.isFinite(parsed)) threads = Math.max(1, Math.floor(parsed))
  }

  const origin = typeof originRaw === 'string' && originRaw.length > 0 ? originRaw : 'unknown'

  let delayMs = 0
  if (typeof delayRaw === 'number' && Number.isFinite(delayRaw)) {
    delayMs = Math.max(0, Math.floor(delayRaw))
  } else if (typeof delayRaw === 'string') {
    const parsed = Number(delayRaw)
    if (Number.isFinite(parsed)) delayMs = Math.max(0, Math.floor(parsed))
  }

  return { target: targetRaw, stock, intent, threads, origin, delayMs }
}

export function createHGWOptions(stock: boolean) {
  return stock ? { stock: true } : undefined
}
