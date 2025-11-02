import { createHGWOptions, parseSlaveArgs } from './slave-util'

export async function main(ns: NS) {
  const parsed = parseSlaveArgs(ns.args)
  if (!parsed) {
    console.log('missing args')
    return
  }

  const { target, stock } = parsed
  const options = createHGWOptions(stock)
  const result = options ? await ns.grow(target, options) : await ns.grow(target)

  console.log('grow', target, ns.formatNumber(result))
}
