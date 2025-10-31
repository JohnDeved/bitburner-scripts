const SCRIPT_NAMES = ['zombie/slave-hack.ts', 'zombie/slave-grow.ts', 'zombie/slave-weak.ts'] as const
const SHARED_SLAVE_FILES = ['zombie/slave-util.ts'] as const

const DEFAULT_HOME_RAM_RESERVE = 32
const DEFAULT_USE_HOME_AS_SLAVE = true

const LOOP_DELAY_MS = 500
const SECURITY_TOLERANCE = 2
const MONEY_TARGET_RATIO = 0.95
const MONEY_READY_RATIO = 0.9
const HACK_FRACTION = 0.1
const MAX_THREADS_PER_ORDER = 4000
const BATCH_SPACING_MS = 200
const BATCH_PRIORITY_OFFSET = 100
const MAX_PIPELINE_DEPTH = 6

function hasFormulas(ns: NS) {
  return ns.fileExists('Formulas.exe', 'home')
}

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
  startTime: number
  duration: number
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
      // ignore failures on copied programs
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

      const runningInfo = ns.getRunningScript(process.pid, hostname)
      const elapsedMs = runningInfo ? runningInfo.onlineRunningTime * 1000 : 0

      let recordedStart = Number(process.args[5])
      if (!Number.isFinite(recordedStart)) recordedStart = now - elapsedMs

      let recordedDuration = Number(process.args[6])
      if (!Number.isFinite(recordedDuration) || recordedDuration <= 0) {
        if (process.filename === 'zombie/slave-hack.ts') recordedDuration = ns.getHackTime(target)
        else if (process.filename === 'zombie/slave-grow.ts') recordedDuration = ns.getGrowTime(target)
        else if (process.filename === 'zombie/slave-weak.ts') recordedDuration = ns.getWeakenTime(target)
      }

      const actualStart = Math.max(recordedStart, now - elapsedMs)

      const script = process.filename as ScriptName
      if (!totals.has(script)) totals.set(script, new Map())
      const scriptTotals = totals.get(script)!
      scriptTotals.set(target, (scriptTotals.get(target) ?? 0) + process.threads)

      let actionTime = recordedDuration
      if (!Number.isFinite(actionTime) || actionTime <= 0) {
        if (script === 'zombie/slave-hack.ts') actionTime = ns.getHackTime(target)
        else if (script === 'zombie/slave-grow.ts') actionTime = ns.getGrowTime(target)
        else if (script === 'zombie/slave-weak.ts') actionTime = ns.getWeakenTime(target)
      }

      const finishTime = actualStart + actionTime
      if (finishTime > now) {
        const currentFinish = targetFinishTimes.get(target) ?? 0
        if (finishTime > currentFinish) targetFinishTimes.set(target, finishTime)
      }
    }
  }

  return totals
}

function getRunningThreads(running: RunningThreadMap, script: ScriptName, target: string) {
  return running.get(script)?.get(target) ?? 0
}

function addThreads(map: RunningThreadMap, script: ScriptName, target: string, threads: number) {
  if (threads <= 0) return
  if (!map.has(script)) map.set(script, new Map())
  const targetMap = map.get(script)!
  targetMap.set(target, (targetMap.get(target) ?? 0) + threads)
}

function mergeRunningMaps(...maps: RunningThreadMap[]): RunningThreadMap {
  const merged: RunningThreadMap = new Map()
  for (const map of maps) {
    for (const [script, targets] of map.entries()) {
      for (const [target, threads] of targets.entries()) {
        addThreads(merged, script, target, threads)
      }
    }
  }
  return merged
}

function summarizeOrders(orders: WorkOrder[]): RunningThreadMap {
  const summary: RunningThreadMap = new Map()
  for (const order of orders) {
    addThreads(summary, order.script, order.target.hostname, order.threads)
  }
  return summary
}

function estimateOrderRam(ns: NS, order: WorkOrder) {
  return getScriptRam(ns, order.script) * order.threads
}

function estimateOrdersRam(ns: NS, orders: WorkOrder[]) {
  return orders.reduce((total, order) => total + estimateOrderRam(ns, order), 0)
}

function applyPendingFinishTimes(ns: NS, orders: WorkOrder[]) {
  const now = Date.now()
  for (const order of orders) {
    const start = Math.max(order.startTime, now)
    const duration = order.duration
    if (!Number.isFinite(duration) || duration <= 0) continue
    const finish = start + duration
    const existing = targetFinishTimes.get(order.target.hostname) ?? 0
    if (finish > existing) targetFinishTimes.set(order.target.hostname, finish)
  }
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
  return deepScan(ns)
    .map(host => ns.getServer(host))
    .filter(server => ensureAdmin(ns, server))
    .map(server => ns.getServer(server.hostname))
    .filter(server => (server.requiredHackingSkill ?? 0) <= ns.getHackingLevel())
    .filter(server => (server.moneyMax ?? 0) > 0)
    .sort((a, b) => scoreTarget(ns, b) - scoreTarget(ns, a))
}

function computeDesiredWeakenThreads(ns: NS, target: Server, goal: number) {
  const currentSecurity = target.hackDifficulty ?? target.minDifficulty ?? 0
  if (currentSecurity <= goal) return 0
  const weakenPerThread = ns.weakenAnalyze(1)
  if (weakenPerThread <= 0) return 0
  let desired = Math.ceil((currentSecurity - goal) / weakenPerThread)
  if (!Number.isFinite(desired)) desired = MAX_THREADS_PER_ORDER
  return Math.max(0, desired)
}

function computeDesiredGrowThreads(ns: NS, target: Server, moneyTarget: number) {
  const moneyAvailable = target.moneyAvailable ?? 0
  if (moneyAvailable >= moneyTarget) return 0

  let desired = 0
  if (hasFormulas(ns) && ns.formulas?.hacking?.growThreads) {
    desired = Math.ceil(ns.formulas.hacking.growThreads(target, ns.getPlayer(), moneyTarget))
  } else {
    const growFactor = Math.max(1.01, moneyTarget / Math.max(1, moneyAvailable))
    desired = Math.ceil(ns.growthAnalyze(target.hostname, growFactor))
  }

  if (!Number.isFinite(desired)) desired = MAX_THREADS_PER_ORDER
  return Math.max(0, desired)
}

function finalizeThreadRequest(desiredThreads: number) {
  if (desiredThreads <= 0) return 0
  if (!Number.isFinite(desiredThreads)) desiredThreads = MAX_THREADS_PER_ORDER
  return Math.max(1, Math.min(MAX_THREADS_PER_ORDER, Math.ceil(desiredThreads)))
}

function buildWorkPlan(
  ns: NS,
  targets: Server[],
  running: RunningThreadMap,
  now: number,
  ramBudget: number,
): { orders: WorkOrder[]; ramUsed: number } {
  const orders: WorkOrder[] = []
  let usedRam = 0

  for (let index = 0; index < targets.length; index++) {
    if (usedRam >= ramBudget) break

    const target = ns.getServer(targets[index].hostname)
    const basePriority = index * 10

    const weakenNeeded = finalizeThreadRequest(
      computeDesiredWeakenThreads(ns, target, (target.minDifficulty ?? 0) + SECURITY_TOLERANCE),
    )
    if (weakenNeeded > 0) {
      const runningWeak = getRunningThreads(running, 'zombie/slave-weak.ts', target.hostname)
      const missing = Math.max(0, weakenNeeded - runningWeak)
      if (missing > 0) {
        const duration = ns.getWeakenTime(target.hostname)
        const ramCost = getScriptRam(ns, 'zombie/slave-weak.ts') * missing
        if (missing > 0) {
          orders.push({
            script: 'zombie/slave-weak.ts',
            target,
            threads: missing,
            priority: basePriority,
            intent: 'prep',
            startTime: now,
            duration,
          })
          usedRam += ramCost
        }
      }
      continue
    }

    const moneyMax = target.moneyMax ?? 0
    if (moneyMax <= 0) continue

    const moneyTarget = moneyMax * MONEY_TARGET_RATIO
    const growNeeded = finalizeThreadRequest(
      computeDesiredGrowThreads(ns, target, moneyTarget),
    )
    if (growNeeded > 0) {
      const runningGrow = getRunningThreads(running, 'zombie/slave-grow.ts', target.hostname)
      const missing = Math.max(0, growNeeded - runningGrow)
      if (missing > 0) {
        const duration = ns.getGrowTime(target.hostname)
        const ramCost = getScriptRam(ns, 'zombie/slave-grow.ts') * missing
        orders.push({
          script: 'zombie/slave-grow.ts',
          target,
          threads: missing,
          priority: basePriority + 1,
          intent: 'grow',
          startTime: now,
          duration,
        })
        usedRam += ramCost
      }
      continue
    }

    const readyThreshold = moneyMax * MONEY_READY_RATIO
    if ((target.moneyAvailable ?? 0) < readyThreshold) continue

    const remainingBudget = Math.max(0, ramBudget - usedRam)
    if (remainingBudget <= 0) break

    const { orders: batchOrders, ramUsed } = scheduleBatches(ns, target, basePriority, now, remainingBudget)
    if (batchOrders.length > 0) {
      orders.push(...batchOrders)
      usedRam += ramUsed
    }
  }

  return { orders, ramUsed }
}

function scheduleBatches(
  ns: NS,
  target: Server,
  basePriority: number,
  now: number,
  ramBudget: number,
): { orders: WorkOrder[]; ramUsed: number } {
  const hackTime = ns.getHackTime(target.hostname)
  const growTime = ns.getGrowTime(target.hostname)
  const weakenTime = ns.getWeakenTime(target.hostname)

  const moneyMax = target.moneyMax ?? 0
  if (moneyMax <= 0) return { orders: [], ramUsed: 0 }

  const desiredHackAmount = Math.min(moneyMax * 0.9, moneyMax * HACK_FRACTION)
  let hackThreads = Math.floor(ns.hackAnalyzeThreads(target.hostname, desiredHackAmount))
  hackThreads = finalizeThreadRequest(hackThreads)
  if (hackThreads <= 0) return { orders: [], ramUsed: 0 }

  const perThreadFraction = ns.hackAnalyze(target.hostname)
  const totalFraction = Math.min(0.9, perThreadFraction * hackThreads)
  const remainingFraction = Math.max(0.05, 1 - totalFraction)
  const remainingMoney = Math.max(1, moneyMax * remainingFraction)

  let growThreads = 0
  if (hasFormulas(ns) && ns.formulas?.hacking?.growThreads) {
    const clone = { ...target }
    clone.moneyAvailable = remainingMoney
    growThreads = Math.ceil(ns.formulas.hacking.growThreads(clone, ns.getPlayer(), moneyMax))
  } else {
    const growFactor = moneyMax / remainingMoney
    if (!Number.isFinite(growFactor) || growFactor <= 1) return { orders: [], ramUsed: 0 }
    growThreads = Math.ceil(ns.growthAnalyze(target.hostname, growFactor))
  }
  growThreads = finalizeThreadRequest(growThreads)
  if (growThreads <= 0) return { orders: [], ramUsed: 0 }

  const weakenPerThread = ns.weakenAnalyze(1)
  let weakenHackThreads = Math.ceil(ns.hackAnalyzeSecurity(hackThreads, target.hostname) / weakenPerThread)
  let weakenGrowThreads = Math.ceil(ns.growthAnalyzeSecurity(growThreads, target.hostname) / weakenPerThread)
  weakenHackThreads = finalizeThreadRequest(weakenHackThreads)
  weakenGrowThreads = finalizeThreadRequest(weakenGrowThreads)

  const hackRam = getScriptRam(ns, 'zombie/slave-hack.ts') * hackThreads
  const growRam = getScriptRam(ns, 'zombie/slave-grow.ts') * growThreads
  const weakenRam = getScriptRam(ns, 'zombie/slave-weak.ts')
  const batchRam = hackRam + growRam + weakenRam * (weakenHackThreads + weakenGrowThreads)
  if (!Number.isFinite(batchRam) || batchRam <= 0) return { orders: [], ramUsed: 0 }

  const maxBatchesByRam = Math.floor(ramBudget / batchRam)
  if (maxBatchesByRam <= 0) return { orders: [], ramUsed: 0 }

  const safetyBatches = Math.max(1, Math.floor(1 / HACK_FRACTION))
  const batches = Math.min(MAX_PIPELINE_DEPTH, maxBatchesByRam, safetyBatches)
  if (batches <= 0) return { orders: [], ramUsed: 0 }

  const weakenHackStart = now + BATCH_SPACING_MS
  const hackStart = weakenHackStart + BATCH_SPACING_MS
  const growStart = hackStart + BATCH_SPACING_MS
  const weakenGrowStart = growStart + BATCH_SPACING_MS

  const orders: WorkOrder[] = []
  for (let i = 0; i < batches; i++) {
    const offset = i * BATCH_SPACING_MS
    orders.push(
      {
        script: 'zombie/slave-weak.ts',
        target,
        threads: weakenHackThreads,
        priority: basePriority + BATCH_PRIORITY_OFFSET + i * 10,
        intent: 'prep',
        startTime: weakenHackStart + offset,
        duration: weakenTime,
      },
      {
        script: 'zombie/slave-hack.ts',
        target,
        threads: hackThreads,
        priority: basePriority + BATCH_PRIORITY_OFFSET + 1 + i * 10,
        intent: 'hack',
        startTime: hackStart + offset,
        duration: hackTime,
      },
      {
        script: 'zombie/slave-grow.ts',
        target,
        threads: growThreads,
        priority: basePriority + BATCH_PRIORITY_OFFSET + 2 + i * 10,
        intent: 'grow',
        startTime: growStart + offset,
        duration: growTime,
      },
      {
        script: 'zombie/slave-weak.ts',
        target,
        threads: weakenGrowThreads,
        priority: basePriority + BATCH_PRIORITY_OFFSET + 3 + i * 10,
        intent: 'prep',
        startTime: weakenGrowStart + offset,
        duration: weakenTime,
      },
    )
  }

  return { orders, ramUsed: batchRam * batches }
}

function dispatchOrders(ns: NS, hosts: HostState[], orders: WorkOrder[], now: number): WorkOrder[] {
  if (orders.length === 0 || hosts.length === 0) return orders

  const sharedFiles = SHARED_SLAVE_FILES.filter(file => ns.fileExists(file, 'home'))
  const sorted = [...orders].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    return a.startTime - b.startTime
  })

  const remaining: WorkOrder[] = []

  for (const order of sorted) {
    if (order.startTime > now) {
      remaining.push(order)
      continue
    }

    const scriptRam = getScriptRam(ns, order.script)
    if (scriptRam <= 0) continue

    let remainingThreads = order.threads
    for (const host of hosts) {
      if (remainingThreads <= 0) break
      if (host.freeRam < scriptRam) continue

      const availableThreads = Math.floor(host.freeRam / scriptRam)
      if (availableThreads <= 0) continue

      const threadsToLaunch = Math.min(remainingThreads, availableThreads)
      if (threadsToLaunch <= 0) continue

      ensureFiles(ns, host.hostname, order.script, sharedFiles)

      const actualStart = Math.max(Date.now(), order.startTime)
      const args: Array<string | number | boolean> = [
        order.target.hostname,
        order.intent === 'grow',
        order.intent,
        threadsToLaunch,
        host.hostname,
        actualStart,
        order.duration,
      ]

      const pid = ns.exec(order.script, host.hostname, threadsToLaunch, ...args)
      if (pid === 0) continue

      host.freeRam -= threadsToLaunch * scriptRam
      remainingThreads -= threadsToLaunch

      const finishTime = actualStart + order.duration
      const existingFinish = targetFinishTimes.get(order.target.hostname) ?? 0
      if (finishTime > existingFinish) targetFinishTimes.set(order.target.hostname, finishTime)
    }

    if (remainingThreads > 0) {
      const rescheduledStart = Date.now()
      let duration = order.duration
      if (order.intent === 'hack') duration = ns.getHackTime(order.target.hostname)
      else if (order.intent === 'grow') duration = ns.getGrowTime(order.target.hostname)
      else duration = ns.getWeakenTime(order.target.hostname)

      remaining.push({
        ...order,
        threads: remainingThreads,
        startTime: rescheduledStart + BATCH_SPACING_MS,
        duration,
      })
    }
  }

  return remaining
}

export async function main(ns: NS) {
  ns.disableLog('ALL')
  ns.ui.openTail()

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

  let pendingOrders: WorkOrder[] = []

  while (true) {
    await ns.sleep(LOOP_DELAY_MS)
    ns.clearLog()

    const {
      onlineMoneyMade = 0,
      onlineExpGained = 0,
      onlineRunningTime = 0,
    } = ns.getRunningScript() ?? {}

    const moneyPerSecond = onlineRunningTime > 0 ? onlineMoneyMade / onlineRunningTime : 0
    const expPerSecond = onlineRunningTime > 0 ? onlineExpGained / onlineRunningTime : 0

    ns.print(`$${ns.formatNumber(onlineMoneyMade)}`)
    ns.print(`$${ns.formatNumber(moneyPerSecond)} / s`)
    ns.print(`${ns.formatNumber(expPerSecond)} xp / s`)

    const hostServers = findAllAvailableSlaveServers(ns)
    const hosts = getHostStates(ns, hostServers)
    if (hosts.length === 0) {
      ns.print('No available hosts.')
      continue
    }

    const hostnames = hosts.map(host => host.hostname)
    const running = collectRunningThreads(ns, hostnames)
    applyPendingFinishTimes(ns, pendingOrders)

    const pendingSummary = summarizeOrders(pendingOrders)
    const combinedRunning = mergeRunningMaps(running, pendingSummary)
    const targets = getTopTargets(ns)
    if (targets.length === 0) {
      ns.print('No eligible targets found.')
      continue
    }

    const totalFreeRam = hosts.reduce((sum, host) => sum + host.freeRam, 0)
    const pendingRam = estimateOrdersRam(ns, pendingOrders)
    const ramBudget = Math.max(0, totalFreeRam - pendingRam)

    const now = Date.now()
    const { orders: newOrders } = buildWorkPlan(ns, targets, combinedRunning, now, ramBudget)
    pendingOrders.push(...newOrders)
    pendingOrders = dispatchOrders(ns, hosts, pendingOrders, now)
  }
}
