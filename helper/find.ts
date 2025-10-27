import type { NS } from '../NetscriptDefinitions'

export async function main(ns: NS) {
  let rawPattern = normalizeArg(ns.args[0])
  if (!rawPattern) {
    const response = await ns.prompt('Enter a hostname or fragment to search for:', { type: 'text' })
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
  const queue: string[] = ['home']
  const parents = new Map<string, string | null>([['home', null]])
  const distances = new Map<string, number>([['home', 0]])
  const matches = new Set<string>()

  while (queue.length > 0) {
    const host = queue.shift()!
    const nextDistance = (distances.get(host) ?? 0) + 1

    for (const neighbor of ns.scan(host)) {
      if ((distances.get(neighbor) ?? Infinity) <= nextDistance) continue

      distances.set(neighbor, nextDistance)
      parents.set(neighbor, host)
      queue.push(neighbor)

      if (neighbor.toLowerCase().includes(targetPattern)) {
        matches.add(neighbor)
      }
    }
  }

  if (matches.size === 0) {
    ns.tprint(`No server found matching "${rawPattern}".`)
    return
  }

  const orderedMatches = [...matches].sort((a, b) => {
    const aDistance = distances.get(a) ?? Number.POSITIVE_INFINITY
    const bDistance = distances.get(b) ?? Number.POSITIVE_INFINITY
    if (aDistance !== bDistance) return aDistance - bDistance
    return a.localeCompare(b)
  })

  for (const match of orderedMatches) {
    const path = reconstructPath(match, parents)
    const connectSequence = path.slice(1).map(host => `connect ${host}`).join('; ')
    ns.tprint(`[${match}] ${path.join(' -> ')}`)
    if (connectSequence.length > 0) {
      ns.tprint(`   ${connectSequence}`)
    }
  }
}

function reconstructPath(destination: string, parents: Map<string, string | null>) {
  const path: string[] = []
  let current: string | null | undefined = destination

  while (current) {
    path.push(current)
    current = parents.get(current) ?? null
  }

  return path.reverse()
}

function normalizeArg(arg: unknown) {
  if (typeof arg === 'string') return arg.trim()
  if (typeof arg === 'number') return String(arg)
  return undefined
}
