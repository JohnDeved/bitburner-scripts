import type { NS, Server } from '../NetscriptDefinitions'

const SCRIPT_NAMES = ['zombie/slave-hack.ts', 'zombie/slave-grow.ts', 'zombie/slave-weak.ts'] as const

const DEFAULT_HOME_RAM_RESERVE = 32
const DEFAULT_USE_HOME_AS_SLAVE = true

const LOOP_DELAY_MS = 500
const MAX_TARGETS = 12
const MAX_THREADS_PER_ORDER = 4000

const PRIMARY_PROFILE: ScheduleProfile = {
  securityTolerance: 2,
  threadMultiplier: 1,
  minHackThreads: 0,
  readyRatio: 0.9,
  priorityBase: index => index * 10,
}

const BACKFILL_PROFILE: ScheduleProfile = {
  securityTolerance: 1,
  threadMultiplier: 2,
  minHackThreads: 1,
  priorityBase: index => 1_000 + index * 3,
}

let useHomeAsSlave = DEFAULT_USE_HOME_AS_SLAVE
let homeRamReserve = DEFAULT_HOME_RAM_RESERVE

type ScriptName = typeof SCRIPT_NAMES[number]
type RunningThreadMap = Map<ScriptName, Map<string, number>>

type HostState = {
  hostname: string
  freeRam: number
  maxRam: number
  cpuCores: number
}

type WorkOrder = {
  script: ScriptName
  target: Server
  threads: number
  priority: number
  intent: 'prep' | 'grow' | 'hack'
}

type WorkIntent = WorkOrder['intent']

type ScheduleProfile = {
  securityTolerance: number
  threadMultiplier: number
  minHackThreads: number
  readyRatio?: number
  priorityBase(index: number): number
}

const scriptRamCache = new Map<ScriptName, number>()

const getScriptRam = (ns: NS, script: ScriptName) => {
  if (!scriptRamCache.has(script)) scriptRamCache.set(script, ns.getScriptRam(script, 'home'))
  return scriptRamCache.get(script) ?? 0
}

const getMinimumScriptRam = (ns: NS) =>
  Math.min(
    ...SCRIPT_NAMES.map(script => {
      const ram = getScriptRam(ns, script)
      return ram === 0 ? Infinity : ram
    }),
  )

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
  const hackingPrograms: Array<[string, (ns: NS, host: string) => void]> = [
    ['BruteSSH.exe', (api, host) => api.brutessh(host)],
    ['FTPCrack.exe', (api, host) => api.ftpcrack(host)],
    ['relaySMTP.exe', (api, host) => api.relaysmtp(host)],
    ['HTTPWorm.exe', (api, host) => api.httpworm(host)],
    ['SQLInject.exe', (api, host) => api.sqlinject(host)],
  ]

  for (const [file, action] of hackingPrograms) {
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

export function findAllAvailableSlaveServers(ns: NS, servers = deepScanServers(ns)) {
  const purchased = ns.getPurchasedServers?.() ?? []
  const hostnames = new Set<string>(servers.map(server => server.hostname))
  purchased.forEach(hostname => hostnames.add(hostname))
  if (useHomeAsSlave) hostnames.add('home')

  return [...hostnames]
    .flatMap(hostname => {
      if (!useHomeAsSlave && hostname === 'home') return []
      const server = ns.getServer(hostname)
      if (!ensureAdmin(ns, server)) return []
      const refreshed = ns.getServer(hostname)
      const reserve = refreshed.hostname === 'home' ? homeRamReserve : 0
      const freeRam = Math.max(0, refreshed.maxRam - refreshed.ramUsed - reserve)
      return freeRam < 1 ? [] : [refreshed]
    })
    .sort((a, b) => (b.maxRam ?? 0) - (a.maxRam ?? 0) || (b.cpuCores ?? 1) - (a.cpuCores ?? 1))
}

function getHostStates(ns: NS, servers: Server[]) {
  const minimumScriptRam = getMinimumScriptRam(ns)
  if (!Number.isFinite(minimumScriptRam)) return []

  return servers
    .map(server => ns.getServer(server.hostname))
    .flatMap(server => {
      const reserve = server.hostname === 'home' ? homeRamReserve : 0
      const freeRam = Math.max(0, server.maxRam - server.ramUsed - reserve)
      if (freeRam < minimumScriptRam) return []
      return [{ hostname: server.hostname, freeRam, maxRam: server.maxRam, cpuCores: server.cpuCores ?? 1 }]
    })
    .sort((a, b) => (b.freeRam !== a.freeRam ? b.freeRam - a.freeRam : b.cpuCores - a.cpuCores))
}

const collectRunningThreads = (ns: NS, hostnames: string[]): RunningThreadMap => {
  const totals: RunningThreadMap = new Map()
  for (const hostname of hostnames) {
    for (const process of ns.ps(hostname)) {
      const script = process.filename as ScriptName
      const target = process.args[0]
      if (!SCRIPT_NAMES.includes(script) || typeof target !== 'string') continue
      const scriptTotals = totals.get(script) ?? new Map<string, number>()
      scriptTotals.set(target, (scriptTotals.get(target) ?? 0) + process.threads)
      totals.set(script, scriptTotals)
    }
  }
  return totals
}

const clampThreads = (threads: number) =>
  !Number.isFinite(threads) || threads <= 0 ? 0 : Math.max(1, Math.min(MAX_THREADS_PER_ORDER, Math.ceil(threads)))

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

  const limit = Math.max(MAX_TARGETS, pinnedHosts.size)
  const ordered = [
    ...eligible.filter(server => pinnedHosts.has(server.hostname)),
    ...eligible.filter(server => !pinnedHosts.has(server.hostname)),
  ]

  return ordered.slice(0, limit).map(server => ns.getServer(server.hostname))
}

type OrderStep = {
  script: ScriptName
  intent: WorkIntent
  offset: number
  compute(ns: NS, server: Server, profile: ScheduleProfile): number
}

const ORDER_STEPS: OrderStep[] = [
  {
    script: 'zombie/slave-weak.ts',
    intent: 'prep',
    offset: 0,
    compute: (ns, server, profile) => {
      const minSecurity = server.minDifficulty ?? 0
      const deficit = (server.hackDifficulty ?? minSecurity) - (minSecurity + profile.securityTolerance)
      const weakenPerThread = ns.weakenAnalyze(1)
      return deficit <= 0 || weakenPerThread <= 0 ? 0 : (deficit / weakenPerThread) * profile.threadMultiplier
    },
  },
  {
    script: 'zombie/slave-grow.ts',
    intent: 'grow',
    offset: 1,
    compute: (ns, server, profile) => {
      const moneyMax = server.moneyMax ?? 0
      if (moneyMax <= 0) return 0
      const currentMoney = server.moneyAvailable ?? 0
      const targetMoney = Math.max(1, moneyMax * 0.95)
      if (currentMoney >= targetMoney) return 0
      const growthFactor = Math.max(1.01, targetMoney / Math.max(1, currentMoney))
      let analyzed = ns.growthAnalyze(server.hostname, growthFactor)
      if (!Number.isFinite(analyzed) || analyzed <= 0) analyzed = ns.growthAnalyze(server.hostname, 1.05)
      return !Number.isFinite(analyzed) || analyzed <= 0 ? 0 : analyzed * profile.threadMultiplier
    },
  },
  {
    script: 'zombie/slave-hack.ts',
    intent: 'hack',
    offset: 2,
    compute: (ns, server, profile) => {
      const moneyMax = server.moneyMax ?? 0
      const moneyAvailable = server.moneyAvailable ?? 0
      if (moneyMax <= 0 || moneyAvailable <= 0) return 0
      if (profile.readyRatio !== undefined && moneyAvailable < moneyMax * profile.readyRatio) return 0
      const hackAmount = moneyAvailable * 0.1
      const analyzed = ns.hackAnalyzeThreads(server.hostname, hackAmount)
      if (!Number.isFinite(analyzed)) return 0
      const base = Math.max(0, Math.floor(analyzed)) * profile.threadMultiplier
      return Math.max(base, profile.minHackThreads)
    },
  },
]

function buildOrders(
  ns: NS,
  targets: Server[],
  running: RunningThreadMap | undefined,
  profile: ScheduleProfile,
): WorkOrder[] {
  const orders: WorkOrder[] = []
  targets.forEach((target, index) => {
    const server = ns.getServer(target.hostname)
    const base = profile.priorityBase(index)
    for (const step of ORDER_STEPS) {
      const desired = clampThreads(step.compute(ns, server, profile))
      if (!desired) continue
      const threads = adjustForRunning(desired, running, step.script, server.hostname)
      if (!threads) continue
      orders.push({
        script: step.script,
        target: server,
        threads,
        priority: base + step.offset,
        intent: step.intent,
      })
      break
    }
  })
  return orders
}

const ensureFiles = (ns: NS, host: string, script: ScriptName, sharedFiles: string[]) => {
  const required = [script, ...sharedFiles.filter(file => ns.fileExists(file, 'home'))]
  const missing = required.filter(file => !ns.fileExists(file, host))
  if (missing.length > 0) ns.scp(missing, host)
}

function dispatchOrders(ns: NS, hosts: HostState[], orders: WorkOrder[]) {
  if (!orders.length || !hosts.length) return

  const sharedFiles = ['zombie/slave-util.ts'].filter(file => ns.fileExists(file, 'home'))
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
      ensureFiles(ns, host.hostname, order.script, sharedFiles)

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

  const [positionalReserve, positionalHome] = flags._
  const reserveInput = Number.isFinite(Number(positionalReserve)) ? Number(positionalReserve) : Number(flags.reserve)
  const resolvedReserve = Number.isFinite(reserveInput) ? reserveInput : DEFAULT_HOME_RAM_RESERVE
  homeRamReserve = Math.max(0, Math.floor(resolvedReserve))

  useHomeAsSlave = typeof positionalHome === 'boolean'
    ? positionalHome
    : typeof flags.useHome === 'boolean'
      ? flags.useHome
      : DEFAULT_USE_HOME_AS_SLAVE

  while (true) {
    await ns.sleep(LOOP_DELAY_MS)

    const scanned = deepScanServers(ns)
    const hosts = getHostStates(ns, findAllAvailableSlaveServers(ns, scanned))
    if (!hosts.length) continue

    const targets = getTopTargets(ns, scanned)
    if (!targets.length) {
      ns.print('No eligible targets found.')
      continue
    }

    const running = collectRunningThreads(ns, hosts.map(host => host.hostname))
    dispatchOrders(ns, hosts, buildOrders(ns, targets, running, PRIMARY_PROFILE))
    runBackfill(ns, hosts, targets)
  }
}

function runBackfill(ns: NS, hosts: HostState[], targets: Server[]) {
  const minimumScriptRam = getMinimumScriptRam(ns)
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
