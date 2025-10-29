import type { NS, Server } from '../NetscriptDefinitions'

const SCRIPT_NAMES = ['zombie/slave-hack.ts', 'zombie/slave-grow.ts', 'zombie/slave-weak.ts'] as const

const DEFAULT_HOME_RAM_RESERVE = 32
const DEFAULT_USE_HOME_AS_SLAVE = true

const PRIMARY_PROFILE: ScheduleProfile = {
  securityTolerance: 2,
  threadMultiplier: 1,
  minHackThreads: 0,
  readyRatio: 0.9,
  priorityOffset: 0,
  priorityStep: 10,
}

const BACKFILL_PROFILE: ScheduleProfile = {
  securityTolerance: 1,
  threadMultiplier: 2,
  minHackThreads: 1,
  priorityOffset: 1_000,
  priorityStep: 3,
}

let useHomeAsSlave = DEFAULT_USE_HOME_AS_SLAVE
let homeRamReserve = DEFAULT_HOME_RAM_RESERVE

type ScriptName = typeof SCRIPT_NAMES[number]
type RunningThreadMap = Map<ScriptName, Map<string, number>>

type HostState = {
  hostname: string
  freeRam: number
}

type WorkOrder = {
  script: ScriptName
  target: Server
  threads: number
  priority: number
  intent: 'prep' | 'grow' | 'hack'
}

type ScheduleProfile = {
  securityTolerance: number
  threadMultiplier: number
  minHackThreads: number
  readyRatio?: number
  priorityOffset: number
  priorityStep: number
}

const scriptRamCache = new Map<ScriptName, number>()

const getScriptRam = (ns: NS, script: ScriptName) => {
  if (!scriptRamCache.has(script)) scriptRamCache.set(script, ns.getScriptRam(script, 'home'))
  return scriptRamCache.get(script) ?? 0
}

const getMinimumScriptRam = (ns: NS) => {
  let min = Infinity
  for (const script of SCRIPT_NAMES) {
    const ram = getScriptRam(ns, script)
    if (ram === 0) return Infinity
    if (ram < min) min = ram
  }
  return min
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

  return [...scanned].filter(hostname => hostname !== 'home')
}

export function deepScanServers(ns: NS) {
  return deepScan(ns).map(host => ns.getServer(host))
}

export function ensureOpenPorts(ns: NS, server: Server) {
  for (const [file, action] of [
    ['BruteSSH.exe', (api: NS, host: string) => api.brutessh(host)],
    ['FTPCrack.exe', (api: NS, host: string) => api.ftpcrack(host)],
    ['relaySMTP.exe', (api: NS, host: string) => api.relaysmtp(host)],
    ['HTTPWorm.exe', (api: NS, host: string) => api.httpworm(host)],
    ['SQLInject.exe', (api: NS, host: string) => api.sqlinject(host)],
  ] as const) {
    if (!ns.fileExists(file, 'home')) continue
    try {
      action(ns, server.hostname)
    } catch {
      // Ignore missing program errors on non-home servers.
    }
  }
  return ns.getServer(server.hostname).openPortCount ?? 0
}
export function ensureAdmin(ns: NS, server: Server) {
  if (server.hasAdminRights) return true
  const refreshed = ns.getServer(server.hostname)
  const required = refreshed.numOpenPortsRequired ?? server.numOpenPortsRequired ?? 0
  if (ensureOpenPorts(ns, refreshed) >= required) {
    ns.nuke(server.hostname)
    return ns.getServer(server.hostname).hasAdminRights
  }
  return false
}

export function findAllAvailableSlaveServers(ns: NS, servers: Server[], minimumScriptRam: number) {
  const purchased = ns.getPurchasedServers?.() ?? []
  const hostnames = new Set<string>(servers.map(server => server.hostname))
  purchased.forEach(hostname => hostnames.add(hostname))
  if (useHomeAsSlave) hostnames.add('home')

  const hosts: HostState[] = []
  for (const hostname of hostnames) {
    if (!useHomeAsSlave && hostname === 'home') continue
    const server = ns.getServer(hostname)
    if (!ensureAdmin(ns, server)) continue
    const refreshed = ns.getServer(hostname)
    const reserve = refreshed.hostname === 'home' ? homeRamReserve : 0
    const freeRam = Math.max(0, refreshed.maxRam - refreshed.ramUsed - reserve)
    if (freeRam >= minimumScriptRam) hosts.push({ hostname: refreshed.hostname, freeRam })
  }

  hosts.sort((a, b) => b.freeRam - a.freeRam)
  return hosts
}

const collectRunningThreads = (ns: NS, hostnames: string[]): RunningThreadMap => {
  const totals: RunningThreadMap = new Map()
  for (const hostname of hostnames) {
    for (const process of ns.ps(hostname)) {
      const script = process.filename as ScriptName
      if (!SCRIPT_NAMES.includes(script)) continue
      const target = process.args[0]
      if (typeof target !== 'string') continue
      let scriptTotals = totals.get(script)
      if (!scriptTotals) totals.set(script, (scriptTotals = new Map()))
      scriptTotals.set(target, (scriptTotals.get(target) ?? 0) + process.threads)
    }
  }
  return totals
}

const clampThreads = (threads: number) =>
  !Number.isFinite(threads) || threads <= 0 ? 0 : Math.max(1, Math.min(4_000, Math.ceil(threads)))

const adjustForRunning = (
  desiredThreads: number,
  running: RunningThreadMap | undefined,
  script: ScriptName,
  target: string,
) => Math.max(0, desiredThreads - (running?.get(script)?.get(target) ?? 0))

const scoreTarget = (ns: NS, server: Server) => {
  const moneyMax = server.moneyMax ?? 0
  if (moneyMax <= 0) return 0
  const chance = ns.hackAnalyzeChance(server.hostname)
  const hackTime = ns.getHackTime(server.hostname)
  return !Number.isFinite(chance) || !Number.isFinite(hackTime) || hackTime <= 0
    ? 0
    : (moneyMax * chance) / hackTime
}

function getTopTargets(ns: NS, servers = deepScanServers(ns), pinnedHosts: Set<string> = new Set()) {
  const eligible = servers
    .filter(server => ensureAdmin(ns, server))
    .map(server => ns.getServer(server.hostname))
    .filter(server => (server.requiredHackingSkill ?? 0) <= ns.getHackingLevel())
    .filter(server => (server.moneyMax ?? 0) > 0)
    .sort((a, b) => scoreTarget(ns, b) - scoreTarget(ns, a))

  const limit = Math.max(12, pinnedHosts.size)
  const ordered = [
    ...eligible.filter(server => pinnedHosts.has(server.hostname)),
    ...eligible.filter(server => !pinnedHosts.has(server.hostname)),
  ]

  return ordered.slice(0, limit).map(server => ns.getServer(server.hostname))
}

function buildOrders(
  ns: NS,
  targets: Server[],
  running: RunningThreadMap | undefined,
  profile: ScheduleProfile,
): WorkOrder[] {
  const orders: WorkOrder[] = []
  for (const [index, target] of targets.entries()) {
    const server = ns.getServer(target.hostname)
    const base = profile.priorityOffset + index * profile.priorityStep

    const minSecurity = server.minDifficulty ?? 0
    const currentSecurity = server.hackDifficulty ?? minSecurity
    const weakenNeeded = currentSecurity - (minSecurity + profile.securityTolerance)
    if (weakenNeeded > 0) {
      const weakenThreads = adjustForRunning(
        clampThreads((weakenNeeded / ns.weakenAnalyze(1)) * profile.threadMultiplier),
        running,
        'zombie/slave-weak.ts',
        server.hostname,
      )
      if (weakenThreads > 0) {
        orders.push({
          script: 'zombie/slave-weak.ts',
          target: server,
          threads: weakenThreads,
          priority: base,
          intent: 'prep',
        })
        continue
      }
    }

    const moneyMax = server.moneyMax ?? 0
    if (moneyMax <= 0) continue

    const moneyAvailable = server.moneyAvailable ?? 0
    const targetMoney = Math.max(1, moneyMax * 0.95)
    if (moneyAvailable < targetMoney) {
      const ratio = Math.max(1.01, targetMoney / Math.max(1, moneyAvailable))
      let growThreads = ns.growthAnalyze(server.hostname, ratio)
      if (!Number.isFinite(growThreads) || growThreads <= 0) growThreads = ns.growthAnalyze(server.hostname, 1.05)
      const adjustedGrow = adjustForRunning(
        clampThreads(growThreads * profile.threadMultiplier),
        running,
        'zombie/slave-grow.ts',
        server.hostname,
      )
      if (adjustedGrow > 0) {
        orders.push({
          script: 'zombie/slave-grow.ts',
          target: server,
          threads: adjustedGrow,
          priority: base + 1,
          intent: 'grow',
        })
        continue
      }
    }

    if (profile.readyRatio !== undefined && moneyAvailable < moneyMax * profile.readyRatio) continue

    const hackAmount = moneyAvailable * 0.1
    const hackThreads = ns.hackAnalyzeThreads(server.hostname, hackAmount)
    if (!Number.isFinite(hackThreads)) continue

    const desiredHackThreads = Math.max(
      profile.minHackThreads,
      Math.max(0, Math.floor(hackThreads)) * profile.threadMultiplier,
    )
    const adjustedHack = adjustForRunning(
      clampThreads(desiredHackThreads),
      running,
      'zombie/slave-hack.ts',
      server.hostname,
    )

    if (adjustedHack > 0) {
      orders.push({
        script: 'zombie/slave-hack.ts',
        target: server,
        threads: adjustedHack,
        priority: base + 2,
        intent: 'hack',
      })
    }
  }
  return orders
}

function dispatchOrders(ns: NS, hosts: HostState[], orders: WorkOrder[]) {
  if (!orders.length || !hosts.length) return

  const sharedFile = ns.fileExists('zombie/slave-util.ts', 'home') ? 'zombie/slave-util.ts' : null
  for (const order of [...orders].sort((a, b) => a.priority - b.priority)) {
    const scriptRam = getScriptRam(ns, order.script)
    if (scriptRam <= 0) continue

    let remaining = Math.max(0, order.threads)
    if (remaining === 0) continue

    for (const host of hosts) {
      if (remaining <= 0) break

      const availableThreads = Math.floor(host.freeRam / scriptRam)
      if (availableThreads <= 0) continue

      const threadsToLaunch = Math.min(remaining, availableThreads)
      if (!ns.fileExists(order.script, host.hostname)) ns.scp(order.script, host.hostname)
      if (sharedFile && !ns.fileExists(sharedFile, host.hostname)) ns.scp(sharedFile, host.hostname)

      const args: Array<string | number | boolean> = [
        order.target.hostname,
        false,
        order.intent,
        threadsToLaunch,
        host.hostname,
      ]

      if (ns.exec(order.script, host.hostname, threadsToLaunch, ...args) === 0) continue

      host.freeRam -= threadsToLaunch * scriptRam
      remaining -= threadsToLaunch
    }
  }
}

export async function main(ns: NS) {
  ns.ui.openTail()
  ns.disableLog('ALL')

  const flags = ns.flags([
    ['reserve', DEFAULT_HOME_RAM_RESERVE],
    ['useHome', DEFAULT_USE_HOME_AS_SLAVE],
  ]) as { reserve: number; useHome: boolean; _: Array<string | number> }

  const reserveInput = Number(flags._[0] ?? flags.reserve)
  homeRamReserve = Number.isFinite(reserveInput) ? Math.max(0, Math.floor(reserveInput)) : DEFAULT_HOME_RAM_RESERVE

  const homeArg = flags._[1]
  useHomeAsSlave = typeof homeArg === 'boolean'
    ? homeArg
    : typeof flags.useHome === 'boolean'
      ? flags.useHome
      : DEFAULT_USE_HOME_AS_SLAVE

  while (true) {
    await ns.sleep(500)
    const minimumScriptRam = getMinimumScriptRam(ns)
    if (!Number.isFinite(minimumScriptRam)) {
      ns.print('Unable to determine script RAM requirements.')
      continue
    }

    const scanned = deepScanServers(ns)
    const hosts = findAllAvailableSlaveServers(ns, scanned, minimumScriptRam)
    if (!hosts.length) continue

    const targets = getTopTargets(ns, scanned)
    if (!targets.length) {
      ns.print('No eligible targets found.')
      continue
    }

    const running = collectRunningThreads(ns, hosts.map(host => host.hostname))
    dispatchOrders(ns, hosts, buildOrders(ns, targets, running, PRIMARY_PROFILE))
    runBackfill(ns, hosts, targets, minimumScriptRam)
  }
}

function runBackfill(ns: NS, hosts: HostState[], targets: Server[], minimumScriptRam: number) {
  if (!hosts.length || !targets.length || !Number.isFinite(minimumScriptRam)) return

  let previousFree = hosts.reduce((sum, host) => sum + host.freeRam, 0)
  while (hosts.some(host => host.freeRam >= minimumScriptRam)) {
    const extraOrders = buildOrders(ns, targets, undefined, BACKFILL_PROFILE)
    if (!extraOrders.length) break

    dispatchOrders(ns, hosts, extraOrders)
    const currentFree = hosts.reduce((sum, host) => sum + host.freeRam, 0)
    if (currentFree >= previousFree) break
    previousFree = currentFree
  }
}
