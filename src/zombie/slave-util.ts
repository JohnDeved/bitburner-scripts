export interface SlaveArgs {
  target: string
  stock: boolean
}

export type SlaveArgsArray = [
  target: string,
  stock?: boolean,
  intent?: string, // for tracking
  finishTime?: number,
]

export function parseSlaveArgs(rawArgs: (string | number | boolean)[]): SlaveArgs | null {
  if (rawArgs.length < 1) return null

  const [targetRaw, stockRaw] = rawArgs
  if (typeof targetRaw !== 'string' || targetRaw.length === 0) return null

  const stock = typeof stockRaw === 'boolean' ? stockRaw : false

  return { target: targetRaw, stock }
}

export function createHGWOptions(_stock: boolean) {
  return _stock ? { stock: true } : undefined
}
