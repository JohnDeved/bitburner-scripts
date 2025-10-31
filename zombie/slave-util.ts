export interface SlaveArgs {
  target: string
  stock: boolean
  intent?: string
  threads: number
  origin: string
  plannedStart?: number
  plannedDuration?: number
  fillsToMax?: boolean
}

export function parseSlaveArgs(rawArgs: Array<string | number | boolean>): SlaveArgs | null {
  if (rawArgs.length < 1) return null

  const [targetRaw, stockRaw, intentRaw, threadsRaw, originRaw, startRaw, durationRaw, fillRaw] = rawArgs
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

  let plannedStart = undefined
  if (typeof startRaw === 'number' && Number.isFinite(startRaw)) plannedStart = startRaw
  else if (typeof startRaw === 'string') {
    const parsed = Number(startRaw)
    if (Number.isFinite(parsed)) plannedStart = parsed
  }

  let plannedDuration = undefined
  if (typeof durationRaw === 'number' && Number.isFinite(durationRaw)) plannedDuration = durationRaw
  else if (typeof durationRaw === 'string') {
    const parsed = Number(durationRaw)
    if (Number.isFinite(parsed)) plannedDuration = parsed
  }

  const fillsToMax = typeof fillRaw === 'boolean' ? fillRaw : Number(fillRaw) === 1

  return { target: targetRaw, stock, intent, threads, origin, plannedStart, plannedDuration, fillsToMax }
}

export function createHGWOptions(stock: boolean) {
  return stock ? { stock: true } : undefined
}
