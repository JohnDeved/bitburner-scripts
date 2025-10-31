import { createHGWOptions, parseSlaveArgs } from './slave-util'

export async function main(ns: NS) {
  const parsed = parseSlaveArgs(ns.args)
  if (!parsed) {
    console.log('missing args')
    return
  }

  const { target, stock, plannedStart } = parsed
  if (typeof plannedStart === 'number') {
    const wait = plannedStart - Date.now()
    if (wait > 0) await ns.sleep(wait)
  }
  const options = createHGWOptions(stock)
  const money = options ? await ns.hack(target, options) : await ns.hack(target)

  console.log('hacked', target, money)
}
