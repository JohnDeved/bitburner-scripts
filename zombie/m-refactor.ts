const LAUNCH_KILL_ALL_SLAVES_SCRIPTS = false
const USE_HOME_AS_SLAVE = true
const HIGH_PRIO_ON_HOME = false
const HOME_RAM_RESERVE = 32
const LOOP_DELAY_MS = 100
const MONEY_TARGET_RATIO = 0.95
const MONEY_READY_RATIO = 0.9
const BACKFILL_BASE_PRIO = 100_000
const BACKFILL_THREAD_MULTIPLIER = 2
const MAX_TARGETS = 12
const SECURITY_TOLERANCE = 2
const HACK_FRACTION = 0.1
const MAX_THREADS_PER_ORDER = 4000

const SCRIPT_NAMES = ['zombie/slave-hack.ts', 'zombie/slave-grow.ts', 'zombie/slave-weak.ts'] as const
const SHARED_SLAVE_FILES = ['zombie/slave-util.ts'] as const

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
}

function getScriptRam(ns: NS, script: ScriptName) {
  return ns.getScriptRam(script, 'home')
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

function hasFormulas (ns: NS) {
  return ns.fileExists('Formulas.exe', 'home')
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
    program.action()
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
  if (USE_HOME_AS_SLAVE) hostnames.add('home')

  const usableHosts: Server[] = []
  for (const hostname of hostnames) {
    if (hostname === 'home' && !USE_HOME_AS_SLAVE) continue

    const server = ns.getServer(hostname)
    if (!ensureAdmin(ns, server)) continue

    const refreshed = ns.getServer(hostname)
    const reserve = hostname === 'home' ? HOME_RAM_RESERVE : 0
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
    const reserve = refreshed.hostname === 'home' ? HOME_RAM_RESERVE : 0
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

  for (const hostname of hostnames) {
    const processes = ns.ps(hostname)
    for (const process of processes) {
      if (!SCRIPT_NAMES.includes(process.filename as ScriptName)) continue
      const target = process.args[0]
      if (typeof target !== 'string') continue

      const script = process.filename as ScriptName
      if (!totals.has(script)) totals.set(script, new Map())
      const scriptTotals = totals.get(script)!
      scriptTotals.set(target, (scriptTotals.get(target) ?? 0) + process.threads)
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
  const servers = deepScanServers(ns)
    .filter(server => ensureAdmin(ns, server))
    .map(server => ns.getServer(server.hostname)) // refresh admin state
    .filter(server => (server.requiredHackingSkill ?? 0) <= ns.getHackingLevel())
    .filter(server => (server.moneyMax ?? 0) > 0)

  return servers
    .sort((a, b) => scoreTarget(ns, b) - scoreTarget(ns, a))
    .slice(0, MAX_TARGETS)
    .map(server => ns.getServer(server.hostname))
}

function buildWorkOrders(ns: NS, targets: Server[], running: RunningThreadMap): WorkOrder[] {
  const orders: WorkOrder[] = []

  for (const [index, target] of targets.entries()) {
    const basePriority = index * 10

    const securityGoal = (target.minDifficulty ?? 0) + SECURITY_TOLERANCE
    const weakenDesired = finalizeThreadRequest(computeDesiredWeakenThreads(ns, target, securityGoal), 1)
    if (weakenDesired > 0) {
      const runningThreads = getRunningThreads(running, 'zombie/slave-weak.ts', target.hostname)
      const missingThreads = Math.max(0, weakenDesired - runningThreads)

      if (missingThreads > 0) {
        orders.push({
          script: 'zombie/slave-weak.ts',
          target,
          threads: missingThreads,
          priority: basePriority,
          intent: 'prep',
        })
        continue
      }
    }

    const moneyMax = target.moneyMax ?? 0
    const moneyAvailable = target.moneyAvailable ?? 0

    if (moneyMax > 0) {
      const moneyTarget = moneyMax * MONEY_TARGET_RATIO
      if (moneyAvailable < moneyTarget) {
        const growDesired = finalizeThreadRequest(computeDesiredGrowThreads(ns, target, moneyTarget), 1)
        if (growDesired > 0) {
          const runningThreads = getRunningThreads(running, 'zombie/slave-grow.ts', target.hostname)
          const missingThreads = Math.max(0, growDesired - runningThreads)

          if (missingThreads > 0) {
            orders.push({
              script: 'zombie/slave-grow.ts',
              target,
              threads: missingThreads,
              priority: basePriority + 1,
              intent: 'grow',
            })
            continue
          }
        }
      }

      const readyThreshold = moneyMax * MONEY_READY_RATIO
      if (moneyAvailable >= readyThreshold) {
        const hackDesired = finalizeThreadRequest(computeDesiredHackThreads(ns, target, HACK_FRACTION), 1)
        if (hackDesired > 0) {
          const runningThreads = getRunningThreads(running, 'zombie/slave-hack.ts', target.hostname)
          const missingThreads = Math.max(0, hackDesired - runningThreads)

          if (missingThreads > 0) {
            orders.push({
              script: 'zombie/slave-hack.ts',
              target,
              threads: missingThreads,
              priority: basePriority + 2,
              intent: 'hack',
            })
          }
        }
      }
    }
  }

  return orders
}

function computeDesiredWeakenThreads(ns: NS, target: Server, securityGoal: number) {
  const currentSecurity = target.hackDifficulty ?? target.minDifficulty ?? 0
  if (currentSecurity <= securityGoal) return 0

  const weakenPerThread = ns.weakenAnalyze(1)
  if (weakenPerThread <= 0) return 0

  let desiredThreads = Math.ceil((currentSecurity - securityGoal) / weakenPerThread)
  if (!Number.isFinite(desiredThreads)) desiredThreads = MAX_THREADS_PER_ORDER
  return Math.max(0, desiredThreads)
}

function computeDesiredGrowThreads(ns: NS, target: Server, moneyTarget: number) {
  const moneyAvailable = target.moneyAvailable ?? 0
  if (moneyAvailable >= moneyTarget) return 0

  let desiredThreads = 0
  if (hasFormulas(ns)) {
    desiredThreads = Math.ceil(ns.formulas.hacking.growThreads(target, ns.getPlayer(), moneyTarget))
  } else {
    const growFactor = Math.max(1.01, moneyTarget / Math.max(1, moneyAvailable))
    desiredThreads = Math.ceil(ns.growthAnalyze(target.hostname, growFactor))
  }
  if (!Number.isFinite(desiredThreads)) desiredThreads = MAX_THREADS_PER_ORDER
  return Math.max(0, desiredThreads)
}

function computeDesiredHackThreads(ns: NS, target: Server, hackFraction: number) {
  const moneyAvailable = target.moneyAvailable ?? 0
  if (moneyAvailable <= 0) return 0

  const hackAmount = moneyAvailable * hackFraction
  let desiredThreads = Math.floor(ns.hackAnalyzeThreads(target.hostname, hackAmount))
  if (!Number.isFinite(desiredThreads)) desiredThreads = 0
  return Math.max(0, desiredThreads)
}

function finalizeThreadRequest(desiredThreads: number, multiplier: number) {
  if (desiredThreads <= 0) return 0

  let scaled = multiplier === 1 ? desiredThreads : Math.ceil(desiredThreads * multiplier)
  if (!Number.isFinite(scaled)) scaled = MAX_THREADS_PER_ORDER

  return Math.max(1, Math.min(MAX_THREADS_PER_ORDER, scaled))
}

function buildBackfillOrders(ns: NS, targets: Server[]): WorkOrder[] {
  const refreshedTargets = targets.map(target => ns.getServer(target.hostname))
  const targetScores = refreshedTargets.map(target => Math.max(0, scoreTarget(ns, target)))
  const maxScore = Math.max(0, ...targetScores)

  const orders: WorkOrder[] = []

  for (let index = 0; index < refreshedTargets.length; index++) {
    const target = ns.getServer(refreshedTargets[index].hostname)
    const targetScore = targetScores[index]
    const scoreBoost = maxScore > 0 ? Math.floor((targetScore / maxScore) * 500) : 0
    const basePriority = BACKFILL_BASE_PRIO - scoreBoost + index * 3

    const securityGoal = (target.minDifficulty ?? 0) + SECURITY_TOLERANCE / 2
    const weakenDesired = finalizeThreadRequest(
      computeDesiredWeakenThreads(ns, target, securityGoal),
      BACKFILL_THREAD_MULTIPLIER,
    )

    if (weakenDesired > 0) {
      orders.push({
        script: 'zombie/slave-weak.ts',
        target,
        threads: weakenDesired,
        priority: Math.max(1, basePriority),
        intent: 'prep',
      })
      continue
    }

    const moneyMax = target.moneyMax ?? 0
    if (moneyMax <= 0) continue

    const moneyTarget = moneyMax * MONEY_TARGET_RATIO
    const growDesired = finalizeThreadRequest(
      computeDesiredGrowThreads(ns, target, moneyTarget),
      BACKFILL_THREAD_MULTIPLIER,
    )

    if (growDesired > 0) {
      orders.push({
        script: 'zombie/slave-grow.ts',
        target,
        threads: growDesired,
        priority: Math.max(1, basePriority + 1),
        intent: 'grow',
      })
      continue
    }

    const hackDesired = finalizeThreadRequest(
      computeDesiredHackThreads(ns, target, HACK_FRACTION),
      BACKFILL_THREAD_MULTIPLIER,
    )

    if (hackDesired > 0) {
      orders.push({
        script: 'zombie/slave-hack.ts',
        target,
        threads: hackDesired,
        priority: Math.max(1, basePriority + 2),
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

function idleOnHome(ns: NS) {
  const home = ns.getServer('home')

  let quickest: [time?: number, kind?: 'hack' | 'grow' | 'weak', target?: Server] = []
  for (const target of deepScanServers(ns)) {
    if (!target.moneyMax) continue
    let testTime: number, [bestTime = Infinity] = quickest

    testTime = ns.getHackTime(target.hostname)
    if (testTime < bestTime) quickest = [testTime, 'hack', target]
    testTime = ns.getGrowTime(target.hostname)
    if (testTime < bestTime) quickest = [testTime, 'grow', target]
    testTime = ns.getWeakenTime(target.hostname)
    if (testTime < bestTime) quickest = [testTime, 'weak', target]
  }

  const [time, kind, target] = quickest
  if (!time || !kind || !target) return

  let script = SCRIPT_NAMES.find(n => n.includes(kind))
  if (!script) return

  const scriptRam = getScriptRam(ns, script)
  const freeRam = Math.max(0, home.maxRam - home.ramUsed - HOME_RAM_RESERVE)
  if (freeRam < scriptRam) return

  const threads = Math.floor(freeRam / scriptRam)

  dispatchOrders(ns, getHostStates(ns, [home]), [{
    intent: kind === 'weak' ? 'prep' : kind,
    priority: 1,
    target,
    script,
    threads,
  }])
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

      //if (order.priority > (BACKFILL_BASE_PRIO * 10)) continue
      if (HIGH_PRIO_ON_HOME) {
        const isBackfill = order.priority > BACKFILL_BASE_PRIO
        if (isBackfill) {          
          if (host.hostname === 'home') continue
        }
      }

      const availableThreads = Math.floor(host.freeRam / scriptRam)
      if (availableThreads <= 0) continue

      const threadsToLaunch = Math.floor(Math.min(remaining, availableThreads))
      if (threadsToLaunch <= 0) continue

      ensureFiles(ns, host.hostname, order.script, sharedFiles)

      const args: Array<string | number | boolean> = [
        order.target.hostname,
        order.intent === 'grow', // stock
        order.intent,
        threadsToLaunch,
        host.hostname,
      ]

      const pid = ns.exec(order.script, host.hostname, threadsToLaunch, ...args)
      if (pid === 0) continue

      host.freeRam -= threadsToLaunch * scriptRam
      remaining -= threadsToLaunch
    }
  }
}

function runBackfill(ns: NS, hosts: HostState[], targets: Server[]) {
  if (hosts.length === 0 || targets.length === 0) return

  const minimumScriptRam = getMinimumScriptRam(ns)
  if (!Number.isFinite(minimumScriptRam)) return
  if (!hosts.some(host => host.freeRam >= minimumScriptRam)) return

  while (hosts.some(host => host.freeRam >= minimumScriptRam)) {
    const orders = buildBackfillOrders(ns, targets)
    if (orders.length === 0) break

    const freeBefore = hosts.reduce((sum, host) => sum + host.freeRam, 0)
    dispatchOrders(ns, hosts, orders)
    const freeAfter = hosts.reduce((sum, host) => sum + host.freeRam, 0)

    if (freeAfter >= freeBefore - 0.001) break
  }
}

function killAllScripts (ns: NS, script?: ScriptName, target?: Server) {
  for (const server of ['home', ...deepScan(ns)]) {
    if (target) {
      const ps = ns.ps(server)
      const found = ps.find(p => p.args[0] === target.hostname)
      if (!found) continue
    }
    if (script) {
      ns.scriptKill(script, server)
      continue
    }
    SCRIPT_NAMES.forEach(script => ns.scriptKill(script, server))
  }
}

export async function main(ns: NS) {
  ns.disableLog('ALL')
  ns.ui.openTail()

  if (LAUNCH_KILL_ALL_SLAVES_SCRIPTS) killAllScripts(ns)

  while (true) {
    await ns.sleep(LOOP_DELAY_MS)
    ns.clearLog()

    const { 
      onlineMoneyMade = 0, 
      onlineExpGained = 0,
      onlineRunningTime = 0, 
    } = ns.getRunningScript() ?? {}

    ns.print(`\$${ns.formatNumber(onlineMoneyMade)}`)
    ns.print(`\$${ns.formatNumber(onlineMoneyMade / onlineRunningTime )} / s`)
    ns.print(`${ns.formatNumber(onlineExpGained / onlineRunningTime )} xp / s`)
    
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

    runBackfill(ns, hosts, targets)

    if (HIGH_PRIO_ON_HOME) idleOnHome(ns)
  }
}
