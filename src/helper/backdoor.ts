import { buildNetworkMap, deepScanServers, reconstructPath } from '../code/lib'

export async function main(ns: NS) {
  const { parents, distances } = buildNetworkMap(ns)
  const playerLevel = ns.getHackingLevel()

  const candidates = deepScanServers(ns)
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
    const command = ['home', ...path.slice(1).map(host => `connect ${host}`), 'backdoor'].join('; ')
    ns.tprint(command)
  }
}
