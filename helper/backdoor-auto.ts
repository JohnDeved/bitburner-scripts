import type { NS } from '../NetscriptDefinitions'

export async function main(ns: NS) {
  const sing = ns.singularity
  if (!sing) {
    ns.tprint('Singularity API not available. Need Source-File 4 to automate backdoors.')
    ns.tprint('Use helper/backdoor.js to print manual terminal commands instead.')
    return
  }

  const { parents } = buildNetwork(ns)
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

  for (const server of candidates) {
    const path = reconstructPath(server.hostname, parents)

    sing.connect('home')
    for (const host of path.slice(1)) {
      const ok = sing.connect(host)
      if (!ok) {
        ns.tprint(`Failed to connect to ${host}; aborting path for ${server.hostname}.`)
        break
      }
    }

    ns.tprint(`Installing backdoor on ${server.hostname}...`)
    await sing.installBackdoor()
    ns.tprint(`Backdoored ${server.hostname}`)
  }

  ns.tprint('All eligible servers processed.')
}

function buildNetwork(ns: NS) {
  const parents = new Map<string, string | null>([['home', null]])
  const queue: string[] = ['home']

  while (queue.length > 0) {
    const host = queue.shift()!
    for (const neighbor of ns.scan(host)) {
      if (parents.has(neighbor)) continue
      parents.set(neighbor, host)
      queue.push(neighbor)
    }
  }

  return { parents }
}

function collectCandidates(ns: NS, parents: Map<string, string | null>) {
  const servers: string[] = []
  for (const hostname of parents.keys()) {
    if (hostname !== 'home') servers.push(hostname)
  }

  const discovered = new Set(servers)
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

