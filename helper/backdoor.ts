import type { NS } from '../NetscriptDefinitions'

export async function main(ns: NS) {
  const { parents, distances } = buildNetwork(ns)
  const playerLevel = ns.getHackingLevel()

  const candidates = collectCandidates(ns, parents)
    .filter(server => {
      if (server.hostname === 'home') return false
      if (server.purchasedByPlayer) return false
      if (server.backdoorInstalled) return false
      if (!server.hasAdminRights) return false
      return playerLevel >= (server.requiredHackingSkill ?? 0)
    })
    .filter(server => parents.has(server.hostname))

  if (candidates.length === 0) {
    ns.tprint('No servers available for backdooring right now.')
    return
  }

  candidates.sort((a, b) => {
    const aDistance = distances.get(a.hostname) ?? Number.POSITIVE_INFINITY
    const bDistance = distances.get(b.hostname) ?? Number.POSITIVE_INFINITY
    if (aDistance !== bDistance) return aDistance - bDistance
    const aRequired = a.requiredHackingSkill ?? 0
    const bRequired = b.requiredHackingSkill ?? 0
    if (aRequired !== bRequired) return aRequired - bRequired
    return a.hostname.localeCompare(b.hostname)
  })

  for (const server of candidates) {
    const path = reconstructPath(server.hostname, parents)
    const command = [...path.slice(1).map(host => `connect ${host}`), 'backdoor'].join('; ')
    ns.tprint(command)
  }
}

function buildNetwork(ns: NS) {
  const parents = new Map<string, string | null>([['home', null]])
  const distances = new Map<string, number>([['home', 0]])
  const queue: string[] = ['home']

  while (queue.length > 0) {
    const host = queue.shift()!
    const nextDistance = (distances.get(host) ?? 0) + 1

    for (const neighbor of ns.scan(host)) {
      if (distances.has(neighbor)) continue

      parents.set(neighbor, host)
      distances.set(neighbor, nextDistance)
      queue.push(neighbor)
    }
  }

  return { parents, distances }
}

function collectCandidates(ns: NS, parents: Map<string, string | null>) {
  const servers: string[] = []
  for (const hostname of parents.keys()) {
    if (hostname !== 'home') servers.push(hostname)
  }

  const discovered = new Set(servers)
  // Include any additional neighbors discovered during server lookups.
  for (const host of [...servers, 'home']) {
    for (const neighbor of ns.scan(host)) {
      if (!discovered.has(neighbor)) {
        discovered.add(neighbor)
        servers.push(neighbor)
      }
    }
  }

  return servers.map(host => ns.getServer(host))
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
