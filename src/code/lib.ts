import { DEFAULT_HOME_RAM_RESERVE, DEFAULT_USE_HOME_AS_SLAVE } from './config'
import type { SlaveArgsArray, SlaveArgs } from '../zombie/slave-util'
export { SlaveArgsArray, SlaveArgs }

export const SlaveFiles = {
  Hack: 'zombie/slave-hack.ts',
  Grow: 'zombie/slave-grow.ts',
  Weak: 'zombie/slave-weak.ts',
}

export function ensureOpenPorts(ns: NS, server: Server) {
  const programs: { file: string; action: () => void }[] = [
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

    scanned.add(host)
    for (const neighbor of ns.scan(host)) {
      if (!scanned.has(neighbor)) queue.push(neighbor)
    }
  }

  return [...scanned].filter(h => h !== 'home')
}

export function deepScanServers(ns: NS) {
  return deepScan(ns).map(host => ns.getServer(host))
}

export function ensureFile(ns: NS, host: string, file: string | string[]) {
  const files = Array.isArray(file) ? file : [file]
  for (const file of files) {
    if (ns.fileExists(file, 'home')) ns.scp(file, host)
  }
}

export function findAllSlaveServers(ns: NS, servers = deepScanServers(ns)) {
  const purchased = ns.getPurchasedServers?.() ?? []
  const hostnames = new Set<string>(servers.map(server => server.hostname))
  purchased.forEach(hostname => hostnames.add(hostname))
  if (DEFAULT_USE_HOME_AS_SLAVE) hostnames.add('home')

  const slaveHosts: Server[] = []
  for (const hostname of hostnames) {
    if (hostname === 'home' && !DEFAULT_USE_HOME_AS_SLAVE) continue

    const server = ns.getServer(hostname)
    if (!ensureAdmin(ns, server)) continue

    slaveHosts.push(ns.getServer(hostname))
  }

  return slaveHosts.toSorted((a, b) => {
    if ((b.maxRam ?? 0) !== (a.maxRam ?? 0)) return (b.maxRam ?? 0) - (a.maxRam ?? 0)
    return (b.cpuCores ?? 1) - (a.cpuCores ?? 1)
  })
}

export function findAllAvailableSlaveServers(ns: NS, neededRam = 1, servers = deepScanServers(ns)) {
  const allSlaves = findAllSlaveServers(ns, servers)

  return (
    allSlaves
      .filter(server => {
        const reserve = server.hostname === 'home' ? DEFAULT_HOME_RAM_RESERVE : 0
        const freeRam = Math.max(0, server.maxRam - server.ramUsed - reserve)
        return freeRam >= neededRam
      })
      // sort by smallest server first
      .toSorted((a, b) => (a.maxRam ?? 0) - (b.maxRam ?? 0))
  )
}

export function findAvailableSlaveServer(ns: NS, neededRam = 1) {
  const allSlaves = findAllAvailableSlaveServers(ns, neededRam)
  return allSlaves.length > 0 ? allSlaves[0] : null
}

export function getTopTargets(ns: NS) {
  return deepScan(ns)
    .filter(server => server !== 'home')
    .filter(server => !ns.getPurchasedServers().includes(server))
    .filter(server => ensureAdmin(ns, server))
    .map(server => ns.getServer(server))
    .filter(server => (server.requiredHackingSkill ?? 0) <= ns.getHackingLevel())
    .filter(server => (server.moneyMax ?? 0) > 0)
    .toSorted((a, b) => {
      const scoreA =
        ((a.moneyMax ?? 0) * ns.hackAnalyzeChance(a.hostname)) /
        Math.max(1, ns.getHackTime(a.hostname))
      const scoreB =
        ((b.moneyMax ?? 0) * ns.hackAnalyzeChance(b.hostname)) /
        Math.max(1, ns.getHackTime(b.hostname))
      return scoreB - scoreA
    })
    .map(server => server.hostname)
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

  return path.toReversed()
}

export function launch(
  ns: NS,
  scripts: string | string[],
  host: string,
  threads = 1,
  ...args: ScriptArg[]
) {
  if (!Array.isArray(scripts)) scripts = [scripts]

  if (host !== 'home') {
    if (!ensureAdmin(ns, ns.getServer(host))) return false

    // if any of the scripts are slave scripts, ensure slave-util.ts is also present
    if (scripts.some(script => script.startsWith('slave-'))) {
      ensureFile(ns, host, 'zombie/slave-util.ts')
    }

    ensureFile(ns, host, scripts)
  }

  return scripts.map(script => ns.exec(script, host, threads, ...args))
}

export function launchSlave(
  ns: NS,
  scripts: string | string[],
  host: string,
  threads = 1,
  ...args: SlaveArgsArray
) {
  return launch(ns, scripts, host, threads, ...(args as ScriptArg[]))
}

export function getRequiredRam(ns: NS, script: string, threads = 1) {
  return ns.getScriptRam(script) * threads
}
