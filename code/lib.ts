export function ensureAdmin(ns: NS, server: Server) {
  if (server.hasAdminRights) return true

  if (server.openPortCount! >= server.numOpenPortsRequired!) {
    return ns.nuke(server.hostname)
  }

  return false
}

export function ensureAdminCheap(ns: NS, host: string) {
  if (ns.hasRootAccess(host)) return true
  
  if (ns.getServerNumPortsRequired(host) <= 1) {
    return ns.nuke(host)
  }

  return false
}

export function ensureHacking(ns: NS, server: Server) {
  if (ensureAdmin(ns, server)) {
    if (server.requiredHackingSkill! <= ns.getHackingLevel()) {
      return ns.hack(server.hostname)
    }
  }

  return 0
}

export function ensureHackingCheap(ns: NS, host: string) {
  if (ensureAdminCheap(ns, host)) {
    if (ns.getServerRequiredHackingLevel(host) <= ns.getHackingLevel()) {
      return ns.hack(host)
    }
  }

  return 0
}

export function deepScan(ns: NS) {
  const scanned = new Set<string>()
  const queue: string[] = ns.scan()

  while (queue.length > 0) {
    const host = queue.shift()!
    if (scanned.has(host)) continue

    scanned.add(host);
    for (const neighbor of ns.scan(host)) {
      if (!scanned.has(neighbor)) queue.push(neighbor);
    }
  }

  return [...scanned].filter(h => h !== "home")
}

export function deepScanServers(ns: NS) {
  return deepScan(ns).map(host => ns.getServer(host))
}

export function sortBestHackingServers(ns: NS, servers: Server[]) {
  return servers
    .map(server => {
      const time = ns.getHackTime(server.hostname)

      return {
        server,
        netHackWorth: server.moneyAvailable! / time
      }
    })
    .sort((a, b) => b.netHackWorth - a.netHackWorth)
    .map(s => s.server)
}

export function sortBestHackingServersCheap(ns: NS, hosts: string[]) {
  return hosts
    .map(host => {
      const time = ns.getHackTime(host)
      const money = ns.getServerMoneyAvailable(host)

      return {
        host,
        netHackWorth: money / time
      }
    })
    .sort((a, b) => b.netHackWorth - a.netHackWorth)
    .map(s => s.host)
}

export function sortBestRamServers(ns: NS, servers: Server[]) {
  return servers
    .map(server => {
      const freeRam = Math.max(0, server.maxRam - server.ramUsed)

      return {
        server,
        freeRam
      }
    })
    .sort((a, b) => b.freeRam - a.freeRam)
    .map(s => s.server)
}

export function ensureScript(ns: NS, server: Server) {
  if (!ensureAdmin(ns, server)) return false
  const script = 'code/hack.ts'

  if (!ns.isRunning(script, server.hostname)) {
    ns.scp(['code/hack.ts', 'code/lib.ts'], server.hostname)
    const scriptRam = ns.getScriptRam(script)
    const freeRam = Math.max(0, server.maxRam - server.ramUsed)
    if (!freeRam) return false
    const threads = Math.floor(freeRam / scriptRam)
    if (threads < 1) return false
    ns.exec(script, server.hostname, threads)
  }

  return true
}
