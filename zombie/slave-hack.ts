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
  const money = options ? await ns.hack(target, options) : await ns.hack(target)

  console.log('hacked', target, money)
}
