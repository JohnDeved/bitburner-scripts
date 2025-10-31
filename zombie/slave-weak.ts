import { createHGWOptions, parseSlaveArgs } from './slave-util'

export async function main(ns: NS) {
  const parsed = parseSlaveArgs(ns.args)
  if (!parsed) {
    console.log('missing args')
    return
  }

  const { target, stock, delayMs } = parsed
  if (delayMs > 0) {
    await ns.sleep(delayMs)
  }
  const options = createHGWOptions(stock)
  const result = options ? await ns.weaken(target, options) : await ns.weaken(target)

  console.log('weak', target, result)
}
