import { createHGWOptions, parseSlaveArgs } from './slave-util'

export async function main(ns: NS) {
  const parsed = parseSlaveArgs(ns.args)
  if (!parsed) {
    console.log('missing args')
    return
  }

  const { target, stock } = parsed
  const options = createHGWOptions(stock)
  const money = options ? await ns.hack(target, options) : await ns.hack(target)
  
  console.log('hacked', target, "$", ns.formatNumber(money))
}
