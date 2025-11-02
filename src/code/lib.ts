import { DEFAULT_HOME_RAM_RESERVE, DEFAULT_USE_HOME_AS_SLAVE } from './config.js'

export function ensureOpenPorts(ns: NS, server: Server) {
  const programs: Array<{ file: string; action: () => void }> = [
    { file: 'BruteSSH.exe', action: () => ns.brutessh(server.hostname) },
    { file: 'FTPCrack.exe', action: () => ns.ftpcrack(server.hostname) },
    { file: 'relaySMTP.exe', action: () => ns.relaysmtp(server.hostname) },
    { file: 'HTTPWorm.exe', action: () => ns.httpworm(server.hostname) },
    { file: 'SQLInject.exe', action: () => ns.sqlinject(server.hostname) },
  ]

  for (const program of programs) {
    if (!ns.fileExists(program.file, 'home')) continue
    try {
      program.action()
    } catch {
      // ignore failures on copied programs
    }
  }

  return ns.getServer(server.hostname).openPortCount ?? 0
}

export function ensureAdmin(ns: NS, server: Server | string) {
  if (typeof server === 'string') server = ns.getServer(server)
  if (server.hasAdminRights) return true

  const openPorts = ensureOpenPorts(ns, server)
  const refreshedServer = ns.getServer(server.hostname)

  if (openPorts >= (refreshedServer.numOpenPortsRequired ?? server.numOpenPortsRequired ?? 0)) {
    ns.nuke(server.hostname)
    return ns.getServer(server.hostname).hasAdminRights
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


export function ensureFile(ns: NS, host: string, file: string | string[]) {
  const files = Array.isArray(file) ? file : [file]
  for (const file of files) {
    if (ns.fileExists(file, 'home')) ns.scp(file, host)
  }
}

export function findAllAvailableSlaveServers(ns: NS, servers = deepScanServers(ns)) {
  const purchased = ns.getPurchasedServers?.() ?? []
  const hostnames = new Set<string>(servers.map(server => server.hostname))
  purchased.forEach(hostname => hostnames.add(hostname))
  if (DEFAULT_USE_HOME_AS_SLAVE) hostnames.add('home')

  const usableHosts: Server[] = []
  for (const hostname of hostnames) {
    if (hostname === 'home' && !DEFAULT_USE_HOME_AS_SLAVE) continue

    const server = ns.getServer(hostname)
    if (!ensureAdmin(ns, server)) continue

    const refreshed = ns.getServer(hostname)
    const reserve = hostname === 'home' ? DEFAULT_HOME_RAM_RESERVE : 0
    const freeRam = Math.max(0, refreshed.maxRam - refreshed.ramUsed - reserve)
    if (freeRam < 1) continue

    usableHosts.push(refreshed)
  }

  return usableHosts.sort((a, b) => {
    if ((b.maxRam ?? 0) !== (a.maxRam ?? 0)) return (b.maxRam ?? 0) - (a.maxRam ?? 0)
    return (b.cpuCores ?? 1) - (a.cpuCores ?? 1)
  })
}

export function getTopTargets(ns: NS) {
  return deepScan(ns)
    .filter(server => ensureAdmin(ns, server))
    .map(server => ns.getServer(server))
    .filter(server => (server.requiredHackingSkill ?? 0) <= ns.getHackingLevel())
    .filter(server => (server.moneyMax ?? 0) > 0)
    .sort((a, b) => {
      const scoreA = ((a.moneyMax ?? 0) * ns.hackAnalyzeChance(a.hostname)) / Math.max(1, ns.getHackTime(a.hostname))
      const scoreB = ((b.moneyMax ?? 0) * ns.hackAnalyzeChance(b.hostname)) / Math.max(1, ns.getHackTime(b.hostname))
      return scoreB - scoreA
    })
}

export function buildNetworkMap(ns: NS) {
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

export function reconstructPath(destination: string, parents: Map<string, string | null>) {
  const path: string[] = []
  let current: string | null | undefined = destination

  while (current) {
    path.push(current)
    current = parents.get(current) ?? null
  }

  return path.reverse()
}
