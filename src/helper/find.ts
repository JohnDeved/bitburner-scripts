import { buildNetworkMap, reconstructPath } from '../code/lib'

export async function main(ns: NS) {
  let rawPattern = normalizeArg(ns.args[0])
  if (!rawPattern) {
    const response = await ns.prompt('Enter a hostname or fragment to search for:', {
      type: 'text',
    })
    if (typeof response !== 'string') {
      ns.tprint('Search cancelled.')
      return
    }
    rawPattern = response.trim()
    if (!rawPattern) {
      ns.tprint('No hostname provided.')
      return
    }
  }

  const targetPattern = rawPattern.toLowerCase()
  const { parents, distances } = buildNetworkMap(ns)
  const matches = new Set<string>()

  for (const hostname of parents.keys()) {
    if (hostname.toLowerCase().includes(targetPattern)) {
      matches.add(hostname)
    }
  }

  if (matches.size === 0) {
    ns.tprint(`No server found matching "${rawPattern}".`)
    return
  }

  const orderedMatches = [...matches].toSorted((a, b) => {
    const aDistance = distances.get(a) ?? Number.POSITIVE_INFINITY
    const bDistance = distances.get(b) ?? Number.POSITIVE_INFINITY
    if (aDistance !== bDistance) return aDistance - bDistance
    return a.localeCompare(b)
  })

  for (const match of orderedMatches) {
    const path = reconstructPath(match, parents)
    const connectSequence = path
      .slice(1)
      .map(host => `connect ${host}`)
      .join('; ')
    ns.tprint(`[${match}] ${path.join(' -> ')}`)
    if (connectSequence.length > 0) {
      ns.tprint(`   ${connectSequence}`)
    }
  }
}

function normalizeArg(arg: unknown) {
  if (typeof arg === 'string') return arg.trim()
  if (typeof arg === 'number') return String(arg)
  return undefined
}
