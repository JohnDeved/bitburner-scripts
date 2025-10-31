const SCRIPT_NAMES = ['zombie/slave-hack.ts', 'zombie/slave-grow.ts', 'zombie/slave-weak.ts'] as const
const SHARED_SLAVE_FILES = ['zombie/slave-util.ts'] as const

const DEFAULT_HOME_RAM_RESERVE = 32
const DEFAULT_USE_HOME_AS_SLAVE = true

const LOOP_DELAY_MS = 500
const MAX_TARGETS = 12
const SECURITY_TOLERANCE = 2
const MONEY_TARGET_RATIO = 0.95
const MONEY_READY_RATIO = 0.9
const HACK_FRACTION = 0.1
const MAX_THREADS_PER_ORDER = 4000
const BACKFILL_THREAD_MULTIPLIER = 2
const BACKFILL_PRIORITY_BASE = 1_000
const BATCH_SPACING_MS = 200
const MIN_DELAY_MS = 0
const BATCH_PRIORITY_OFFSET = 100
const MAX_PIPELINE_DEPTH = 4

let useHomeAsSlave = DEFAULT_USE_HOME_AS_SLAVE
let homeRamReserve = DEFAULT_HOME_RAM_RESERVE

type ScriptName = typeof SCRIPT_NAMES[number]

type RunningThreadMap = Map<ScriptName, Map<string, number>>

interface HostState {
  hostname: string
  freeRam: number
  maxRam: number
  cpuCores: number
}

interface WorkOrder {
  script: ScriptName
  target: Server
  threads: number
  priority: number
  intent: 'prep' | 'grow' | 'hack'
  delayMs?: number
}

const scriptRamCache = new Map<ScriptName, number>()
const targetFinishTimes = new Map<string, number>()

function getScriptRam(ns: NS, script: ScriptName) {
  if (!scriptRamCache.has(script)) {
    scriptRamCache.set(script, ns.getScriptRam(script, 'home'))
  }
  return scriptRamCache.get(script) ?? 0
}

function getMinimumScriptRam(ns: NS) {
  return Math.min(
    ...SCRIPT_NAMES.map(script => {
      const ram = getScriptRam(ns, script)
      return ram === 0 ? Infinity : ram
    }),
  )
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
      // Ignore missing program errors on non-home servers.
    }
  }

  return ns.getServer(server.hostname).openPortCount ?? 0
}

export function ensureAdmin(ns: NS, server: Server) {
  if (server.hasAdminRights) return true

  const openPorts = ensureOpenPorts(ns, server)
  const refreshedServer = ns.getServer(server.hostname)

  if (openPorts >= (refreshedServer.numOpenPortsRequired ?? server.numOpenPortsRequired ?? 0)) {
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

  const usableHosts: Server[] = []
  for (const hostname of hostnames) {
    if (hostname === 'home' && !useHomeAsSlave) continue

    const server = ns.getServer(hostname)
    if (!ensureAdmin(ns, server)) continue

    const refreshed = ns.getServer(hostname)
    const reserve = hostname === 'home' ? homeRamReserve : 0
    const freeRam = Math.max(0, refreshed.maxRam - refreshed.ramUsed - reserve)
    if (freeRam < 1) continue

    usableHosts.push(refreshed)
  }

  return usableHosts.sort((a, b) => {
    if ((b.maxRam ?? 0) !== (a.maxRam ?? 0)) return (b.maxRam ?? 0) - (a.maxRam ?? 0)
    return (b.cpuCores ?? 1) - (a.cpuCores ?? 1)
  })
}

function getHostStates(ns: NS, servers: Server[]) {
  const minimumScriptRam = getMinimumScriptRam(ns)
  if (!Number.isFinite(minimumScriptRam)) return []

  const states: HostState[] = []
  for (const server of servers) {
    const refreshed = ns.getServer(server.hostname)
    const reserve = refreshed.hostname === 'home' ? homeRamReserve : 0
    const freeRam = Math.max(0, refreshed.maxRam - refreshed.ramUsed - reserve)
    if (freeRam < minimumScriptRam) continue

    states.push({
      hostname: refreshed.hostname,
      freeRam,
      maxRam: refreshed.maxRam,
      cpuCores: refreshed.cpuCores ?? 1,
    })
  }

  return states.sort((a, b) => {
    if (b.freeRam !== a.freeRam) return b.freeRam - a.freeRam
    return b.cpuCores - a.cpuCores
  })
}

function collectRunningThreads(ns: NS, hostnames: string[]): RunningThreadMap {
  const totals: RunningThreadMap = new Map()
  targetFinishTimes.clear()
  const now = Date.now()

  for (const hostname of hostnames) {
    const processes = ns.ps(hostname)
    for (const process of processes) {
      if (!SCRIPT_NAMES.includes(process.filename as ScriptName)) continue
      const target = process.args[0]
      if (typeof target !== 'string') continue

      let delayMs = 0
      const delayArg = process.args[5]
      if (typeof delayArg === 'number' && Number.isFinite(delayArg)) {
        delayMs = delayArg
      } else if (typeof delayArg === 'string') {
        const parsedDelay = Number(delayArg)
        if (Number.isFinite(parsedDelay)) delayMs = parsedDelay
      }

      const runningInfo = ns.getRunningScript(process.pid, hostname)
      const elapsedMs = runningInfo ? runningInfo.onlineRunningTime * 1000 : 0

      const remainingDelayRaw = delayMs > 0 ? delayMs - elapsedMs : 0

      const script = process.filename as ScriptName
      if (!totals.has(script)) totals.set(script, new Map())
      const scriptTotals = totals.get(script)!
      scriptTotals.set(target, (scriptTotals.get(target) ?? 0) + process.threads)

      let actionTime = 0
      if (script === 'zombie/slave-hack.ts') actionTime = ns.getHackTime(target)
      else if (script === 'zombie/slave-grow.ts') actionTime = ns.getGrowTime(target)
      else if (script === 'zombie/slave-weak.ts') actionTime = ns.getWeakenTime(target)

      const remainingDelay = Math.max(0, remainingDelayRaw)
      const finishTime = now + remainingDelay + actionTime
      const currentFinish = targetFinishTimes.get(target) ?? 0
      if (finishTime > currentFinish) {
        targetFinishTimes.set(target, finishTime)
      }
    }
  }

  return totals
}

function getRunningThreads(running: RunningThreadMap, script: ScriptName, target: string) {
  return running.get(script)?.get(target) ?? 0
}

function scoreTarget(ns: NS, server: Server) {
  const moneyMax = server.moneyMax ?? 0
  if (moneyMax <= 0) return 0
  const chance = ns.hackAnalyzeChance(server.hostname)
  const hackTime = ns.getHackTime(server.hostname)
  if (!Number.isFinite(chance) || !Number.isFinite(hackTime) || hackTime <= 0) return 0
  return (moneyMax * chance) / hackTime
}

function getTopTargets(ns: NS) {
  const servers = deepScan(ns)
    .map(host => ns.getServer(host))
    .filter(server => ensureAdmin(ns, server))
    .map(server => ns.getServer(server.hostname))
    .filter(server => (server.requiredHackingSkill ?? 0) <= ns.getHackingLevel())
    .filter(server => (server.moneyMax ?? 0) > 0)

  servers.sort((a, b) => scoreTarget(ns, b) - scoreTarget(ns, a))
  return servers.slice(0, MAX_TARGETS).map(server => ns.getServer(server.hostname))
}

function buildWorkOrders(ns: NS, targets: Server[], running: RunningThreadMap): WorkOrder[] {
  const orders: WorkOrder[] = []

  for (let index = 0; index < targets.length; index++) {
    const target = ns.getServer(targets[index].hostname)
    const basePriority = index * 10

    const minSecurity = target.minDifficulty ?? 0
    const currentSecurity = target.hackDifficulty ?? minSecurity
    const securityGoal = minSecurity + SECURITY_TOLERANCE
    const weakenPerThread = ns.weakenAnalyze(1)

    if (currentSecurity > securityGoal && weakenPerThread > 0) {
      const desiredThreads = Math.ceil((currentSecurity - securityGoal) / weakenPerThread)
      const runningThreads = getRunningThreads(running, 'zombie/slave-weak.ts', target.hostname)
      const missingThreads = Math.max(0, Math.min(MAX_THREADS_PER_ORDER, desiredThreads - runningThreads))
      if (missingThreads > 0) {
        orders.push({
          script: 'zombie/slave-weak.ts',
          target,
          threads: missingThreads,
          priority: basePriority,
          intent: 'prep',
          delayMs: 0,
        })
      }
      continue
    }

    const moneyMax = target.moneyMax ?? 0
    const moneyAvailable = target.moneyAvailable ?? 0
    if (moneyMax <= 0) {
      continue
    }

    const moneyTarget = moneyMax * MONEY_TARGET_RATIO
    if (moneyAvailable < moneyTarget) {
      const growFactor = Math.max(1.01, moneyTarget / Math.max(1, moneyAvailable))
      let growThreads = Math.ceil(ns.growthAnalyze(target.hostname, growFactor))
      if (!Number.isFinite(growThreads)) growThreads = MAX_THREADS_PER_ORDER
      growThreads = Math.max(1, Math.min(MAX_THREADS_PER_ORDER, growThreads))
      const runningGrow = getRunningThreads(running, 'zombie/slave-grow.ts', target.hostname)
      const missingGrow = Math.max(0, growThreads - runningGrow)
      if (missingGrow > 0) {
        orders.push({
          script: 'zombie/slave-grow.ts',
          target,
          threads: missingGrow,
          priority: basePriority + 1,
          intent: 'grow',
          delayMs: 0,
        })
      }
      continue
    }

    const readyThreshold = moneyMax * MONEY_READY_RATIO
    if (moneyAvailable < readyThreshold) {
      continue
    }

    const batchOrders = scheduleBatchOrders(ns, target, basePriority)
    orders.push(...batchOrders)
  }

  return orders
}

function scheduleBatchOrders(ns: NS, target: Server, basePriority: number): WorkOrder[] {
  const now = Date.now()
  const latestFinish = Math.max(targetFinishTimes.get(target.hostname) ?? 0, now)

  const hackTime = ns.getHackTime(target.hostname)
  const growTime = ns.getGrowTime(target.hostname)
  const weakenTime = ns.getWeakenTime(target.hostname)

  const longestAction = Math.max(hackTime, growTime, weakenTime)
  const earliestFinish = now + longestAction + BATCH_SPACING_MS * 3
  let desiredFinish = Math.max(latestFinish + BATCH_SPACING_MS, earliestFinish)

  const pipelineLimit = longestAction * MAX_PIPELINE_DEPTH
  if (desiredFinish - now > pipelineLimit) return []

  const alignment = computeBatchDelays(now, desiredFinish, hackTime, growTime, weakenTime)
  if (!alignment) return []
  const { finishTime, delays } = alignment

  const moneyMax = target.moneyMax ?? 0
  if (moneyMax <= 0) return []

  const desiredHackAmount = moneyMax * HACK_FRACTION
  let hackThreads = Math.floor(ns.hackAnalyzeThreads(target.hostname, desiredHackAmount))
  if (!Number.isFinite(hackThreads) || hackThreads <= 0) return []
  hackThreads = Math.max(1, Math.min(MAX_THREADS_PER_ORDER, hackThreads))

  const perThreadFraction = ns.hackAnalyze(target.hostname)
  const totalFraction = Math.min(0.9, perThreadFraction * hackThreads)
  const remainingFraction = Math.max(0.05, 1 - totalFraction)
  const remainingMoney = Math.max(1, moneyMax * remainingFraction)
  const growFactor = moneyMax / remainingMoney
  if (!Number.isFinite(growFactor) || growFactor <= 1) return []

  let growThreads = Math.ceil(ns.growthAnalyze(target.hostname, growFactor))
  if (!Number.isFinite(growThreads) || growThreads <= 0) return []
  growThreads = Math.max(1, Math.min(MAX_THREADS_PER_ORDER, growThreads))

  const weakenPerThread = ns.weakenAnalyze(1)
  let weakenHackThreads = Math.ceil(ns.hackAnalyzeSecurity(hackThreads, target.hostname) / weakenPerThread)
  let weakenGrowThreads = Math.ceil(ns.growthAnalyzeSecurity(growThreads, target.hostname) / weakenPerThread)
  weakenHackThreads = Math.max(1, Math.min(MAX_THREADS_PER_ORDER, weakenHackThreads))
  weakenGrowThreads = Math.max(1, Math.min(MAX_THREADS_PER_ORDER, weakenGrowThreads))

  return [
    {
      script: 'zombie/slave-weak.ts',
      target,
      threads: weakenHackThreads,
      priority: basePriority + BATCH_PRIORITY_OFFSET,
      intent: 'prep',
      delayMs: Math.max(MIN_DELAY_MS, Math.floor(delays.weakenHack)),
    },
    {
      script: 'zombie/slave-hack.ts',
      target,
      threads: hackThreads,
      priority: basePriority + BATCH_PRIORITY_OFFSET + 1,
      intent: 'hack',
      delayMs: Math.max(MIN_DELAY_MS, Math.floor(delays.hack)),
    },
    {
      script: 'zombie/slave-grow.ts',
      target,
      threads: growThreads,
      priority: basePriority + BATCH_PRIORITY_OFFSET + 2,
      intent: 'grow',
      delayMs: Math.max(MIN_DELAY_MS, Math.floor(delays.grow)),
    },
    {
      script: 'zombie/slave-weak.ts',
      target,
      threads: weakenGrowThreads,
      priority: basePriority + BATCH_PRIORITY_OFFSET + 3,
      intent: 'prep',
      delayMs: Math.max(MIN_DELAY_MS, Math.floor(delays.weakenGrow)),
    },
  ]
}

function computeBatchDelays(
  now: number,
  initialFinish: number,
  hackTime: number,
  growTime: number,
  weakenTime: number,
) {
  let finish = initialFinish
  for (let attempts = 0; attempts < 200; attempts++) {
    const hackFinish = finish - 3 * BATCH_SPACING_MS
    const weakenHackFinish = finish - 2 * BATCH_SPACING_MS
    const growFinish = finish - BATCH_SPACING_MS
    const weakenGrowFinish = finish

    const delays = {
      hack: hackFinish - now - hackTime,
      weakenHack: weakenHackFinish - now - weakenTime,
      grow: growFinish - now - growTime,
      weakenGrow: weakenGrowFinish - now - weakenTime,
    }

    const minDelay = Math.min(delays.hack, delays.weakenHack, delays.grow, delays.weakenGrow)
    if (minDelay >= MIN_DELAY_MS) {
      return { finishTime: finish, delays }
    }

    finish += BATCH_SPACING_MS
  }

  return null
}

function buildBackfillOrders(ns: NS, targets: Server[]): WorkOrder[] {
  const orders: WorkOrder[] = []

  for (let index = 0; index < targets.length; index++) {
    const target = ns.getServer(targets[index].hostname)
    const minSecurity = target.minDifficulty ?? 0
    const currentSecurity = target.hackDifficulty ?? minSecurity
    const moneyMax = target.moneyMax ?? 0
    const moneyAvailable = target.moneyAvailable ?? 0

    if (currentSecurity > minSecurity + SECURITY_TOLERANCE / 2) {
      const weakenPerThread = ns.weakenAnalyze(1)
      if (weakenPerThread > 0) {
        let weakenThreads = Math.ceil((currentSecurity - (minSecurity + SECURITY_TOLERANCE / 2)) / weakenPerThread)
        weakenThreads = Math.max(1, Math.min(MAX_THREADS_PER_ORDER, Math.ceil(weakenThreads * BACKFILL_THREAD_MULTIPLIER)))
        orders.push({
          script: 'zombie/slave-weak.ts',
          target,
          threads: weakenThreads,
          priority: BACKFILL_PRIORITY_BASE + index * 3,
          intent: 'prep',
        })
        continue
      }
    }

    if (moneyMax > 0 && moneyAvailable < moneyMax * MONEY_TARGET_RATIO) {
      const growFactor = Math.max(1.01, moneyMax * MONEY_TARGET_RATIO / Math.max(1, moneyAvailable))
      let growThreads = Math.ceil(ns.growthAnalyze(target.hostname, growFactor))
      if (!Number.isFinite(growThreads)) growThreads = MAX_THREADS_PER_ORDER
      growThreads = Math.max(1, Math.min(MAX_THREADS_PER_ORDER, Math.ceil(growThreads * BACKFILL_THREAD_MULTIPLIER)))
      orders.push({
        script: 'zombie/slave-grow.ts',
        target,
        threads: growThreads,
        priority: BACKFILL_PRIORITY_BASE + index * 3 + 1,
        intent: 'grow',
      })
      continue
    }

    if (moneyMax > 0 && moneyAvailable > 0) {
      const hackAmount = moneyAvailable * HACK_FRACTION
      let hackThreads = Math.floor(ns.hackAnalyzeThreads(target.hostname, hackAmount))
      if (!Number.isFinite(hackThreads)) hackThreads = 0
      hackThreads = Math.max(1, Math.min(MAX_THREADS_PER_ORDER, Math.max(1, Math.ceil(hackThreads * BACKFILL_THREAD_MULTIPLIER))))
      orders.push({
        script: 'zombie/slave-hack.ts',
        target,
        threads: hackThreads,
        priority: BACKFILL_PRIORITY_BASE + index * 3 + 2,
        intent: 'hack',
      })
    }
  }

  return orders
}

function ensureFiles(ns: NS, host: string, script: ScriptName, sharedFiles: string[]) {
  const filesToCopy: string[] = []
  if (!ns.fileExists(script, host)) filesToCopy.push(script)
  for (const file of sharedFiles) {
    if (ns.fileExists(file, 'home') && !ns.fileExists(file, host)) filesToCopy.push(file)
  }
  if (filesToCopy.length > 0) ns.scp(filesToCopy, host)
}

function dispatchOrders(ns: NS, hosts: HostState[], orders: WorkOrder[]) {
  if (orders.length === 0 || hosts.length === 0) return

  const sharedFiles = SHARED_SLAVE_FILES.filter(file => ns.fileExists(file, 'home'))
  const sortedOrders = [...orders].sort((a, b) => a.priority - b.priority)

  for (const order of sortedOrders) {
    const scriptRam = getScriptRam(ns, order.script)
    if (scriptRam <= 0) continue

    let remaining = order.threads
    if (remaining <= 0) continue

    for (const host of hosts) {
      if (remaining <= 0) break
      if (host.freeRam < scriptRam) continue

      const availableThreads = Math.floor(host.freeRam / scriptRam)
      if (availableThreads <= 0) continue

      const threadsToLaunch = Math.min(remaining, availableThreads)
      if (threadsToLaunch <= 0) continue

      ensureFiles(ns, host.hostname, order.script, sharedFiles)

      const args: Array<string | number | boolean> = [
        order.target.hostname,
        false,
        order.intent,
        threadsToLaunch,
        host.hostname,
        order.delayMs ?? 0,
      ]

      const pid = ns.exec(order.script, host.hostname, threadsToLaunch, ...args)
      if (pid === 0) continue

      host.freeRam -= threadsToLaunch * scriptRam
      remaining -= threadsToLaunch
    }
  }
}

export async function main(ns: NS) {
  ns.disableLog('ALL')

  const flags = ns.flags([
    ['reserve', DEFAULT_HOME_RAM_RESERVE],
    ['useHome', DEFAULT_USE_HOME_AS_SLAVE],
  ]) as { reserve: number; useHome: boolean; _: Array<string | number> }

  let requestedReserve = Number(flags.reserve)
  if (!Number.isFinite(requestedReserve)) requestedReserve = DEFAULT_HOME_RAM_RESERVE
  homeRamReserve = Math.max(0, Math.floor(requestedReserve))

  useHomeAsSlave = typeof flags.useHome === 'boolean' ? flags.useHome : DEFAULT_USE_HOME_AS_SLAVE
  if (flags._.length > 0) {
    const positionalReserve = Number(flags._[0])
    if (Number.isFinite(positionalReserve)) homeRamReserve = Math.max(0, Math.floor(positionalReserve))
  }
  if (flags._.length > 1) {
    const positionalHome = flags._[1]
    if (typeof positionalHome === 'boolean') useHomeAsSlave = positionalHome
  }

  while (true) {
    await ns.sleep(LOOP_DELAY_MS)

    const hostServers = findAllAvailableSlaveServers(ns)
    const hosts = getHostStates(ns, hostServers)
    if (hosts.length === 0) {
      continue
    }

    const hostnames = hosts.map(host => host.hostname)
    const running = collectRunningThreads(ns, hostnames)
    const targets = getTopTargets(ns)
    if (targets.length === 0) {
      ns.print('No eligible targets found.')
      continue
    }

    const orders = buildWorkOrders(ns, targets, running)
    dispatchOrders(ns, hosts, orders)
  }
}

function runBackfill(ns: NS, hosts: HostState[], targets: Server[]) {
  if (hosts.length === 0 || targets.length === 0) return

  const minimumScriptRam = getMinimumScriptRam(ns)
  if (!Number.isFinite(minimumScriptRam)) return

  while (hosts.some(host => host.freeRam >= minimumScriptRam)) {
    const extraOrders = buildBackfillOrders(ns, targets)
    if (extraOrders.length === 0) break

    const freeBefore = hosts.reduce((sum, host) => sum + host.freeRam, 0)
    dispatchOrders(ns, hosts, extraOrders)
    const freeAfter = hosts.reduce((sum, host) => sum + host.freeRam, 0)
    if (freeAfter >= freeBefore) break
  }
}
