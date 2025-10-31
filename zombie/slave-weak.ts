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
  const result = options ? await ns.weaken(target, options) : await ns.weaken(target)

  console.log('weak', target, result)
}
