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
const RETRY_SPACING_MS = BATCH_SPACING_MS * 4
const MIN_DELAY_MS = 0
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
  target: string
  threads: number
  startTime: number
  duration: number
  intent: 'prep' | 'grow' | 'hack'
  fillsToMax?: boolean
}

const scriptRamCache = new Map<ScriptName, number>()
const targetNextBatch = new Map<string, number>()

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

function ensureFiles(ns: NS, host: string, script: ScriptName) {
  const filesToCopy: string[] = []
  if (ns.fileExists(script, 'home')) filesToCopy.push(script)
  for (const file of SHARED_SLAVE_FILES) {
    if (ns.fileExists(file, 'home')) filesToCopy.push(file)
  }
  if (filesToCopy.length > 0) ns.scp(filesToCopy, host)
}

function availableCapacity(hosts: HostState[], scriptRam: number) {
  return hosts.reduce((sum, host) => sum + Math.floor(host.freeRam / scriptRam), 0)
}

function launchJob(ns: NS, hosts: HostState[], job: WorkOrder): boolean {
  const scriptRam = getScriptRam(ns, job.script)
  if (availableCapacity(hosts, scriptRam) < job.threads) return false

  let remaining = job.threads
  for (const host of hosts) {
    if (remaining <= 0) break
    const capacity = Math.floor(host.freeRam / scriptRam)
    if (capacity <= 0) continue

    const threadsToLaunch = Math.min(capacity, remaining)
    ensureFiles(ns, host.hostname, job.script)

    const args: Array<string | number | boolean> = [
      job.target,
      job.intent === 'grow',
      job.intent,
      threadsToLaunch,
      host.hostname,
      Math.max(job.startTime, Date.now()),
      job.duration,
      job.fillsToMax ? 1 : 0,
    ]

    const pid = ns.exec(job.script, host.hostname, threadsToLaunch, ...args)
    if (pid === 0) return false

    host.freeRam -= threadsToLaunch * scriptRam
    remaining -= threadsToLaunch
  }

  return remaining === 0
}

function cloneHosts(hosts: HostState[]) {
  return hosts.map(host => ({ ...host }))
}

function commitHosts(from: HostState[], to: HostState[]) {
  for (let i = 0; i < to.length; i++) {
    to[i].freeRam = from[i].freeRam
  }
}

function finalizeThreads(value: number) {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.max(1, Math.min(MAX_THREADS_PER_ORDER, Math.ceil(value)))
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
    if (minDelay >= MIN_DELAY_MS) return { finishTime: finish, delays }

    finish += BATCH_SPACING_MS
  }

  return null
}

function collectRunningThreads(ns: NS, hostnames: string[]): RunningThreadMap {
  const totals: RunningThreadMap = new Map()
  const now = Date.now()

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

      let recordedStart = Number(process.args[5])
      let recordedDuration = Number(process.args[6])

      if (!Number.isFinite(recordedStart) || recordedStart <= 0) recordedStart = now
      if (!Number.isFinite(recordedDuration) || recordedDuration <= 0) {
        if (script === 'zombie/slave-hack.ts') recordedDuration = ns.getHackTime(target)
        else if (script === 'zombie/slave-grow.ts') recordedDuration = ns.getGrowTime(target)
        else recordedDuration = ns.getWeakenTime(target)
      }

      const finish = recordedStart + recordedDuration
      if (finish > now) {
        const nextAllowed = Math.max(targetNextBatch.get(target) ?? 0, finish + BATCH_SPACING_MS)
        targetNextBatch.set(target, nextAllowed)
      }
    }
  }

  return totals
}

function scheduleWeaken(
  ns: NS,
  hosts: HostState[],
  target: Server,
  state: { security: number; minSecurity: number },
  running: RunningThreadMap,
) {
  const currentWeak = getRunningThreads(running, 'zombie/slave-weak.ts', target.hostname)
  if (currentWeak > 0) return false

  const weakenPerThread = ns.weakenAnalyze(1)
  if (weakenPerThread <= 0) return false

  const goal = (target.minDifficulty ?? 0) + SECURITY_TOLERANCE
  const diff = state.security - goal
  if (diff <= 0) return false

  const threads = finalizeThreads(diff / weakenPerThread)
  if (threads <= 0) return false

  const job: WorkOrder = {
    script: 'zombie/slave-weak.ts',
    target: target.hostname,
    threads,
    startTime: Date.now() + MIN_DELAY_MS,
    duration: ns.getWeakenTime(target.hostname),
    intent: 'prep',
  }

  if (!launchJob(ns, hosts, job)) return false

  state.security = Math.max(goal, state.security - weakenPerThread * threads)
  return true
}

function scheduleGrow(
  ns: NS,
  hosts: HostState[],
  target: Server,
  state: { money: number; moneyMax: number; security: number; minSecurity: number },
  running: RunningThreadMap,
) {
  const currentGrow = getRunningThreads(running, 'zombie/slave-grow.ts', target.hostname)
  if (currentGrow > 0) return false

  const moneyMax = state.moneyMax
  if (moneyMax <= 0) return false
  const desired = moneyMax * MONEY_TARGET_RATIO
  if (state.money >= desired) return false

  let growThreads = 0
  if (hasFormulas(ns) && ns.formulas?.hacking?.growThreads) {
    const clone = ns.getServer(target.hostname)
    clone.moneyAvailable = Math.max(1, state.money)
    clone.hackDifficulty = target.hackDifficulty
    growThreads = Math.ceil(ns.formulas.hacking.growThreads(clone, ns.getPlayer(), desired))
  } else {
    const growFactor = Math.max(1.01, desired / Math.max(1, state.money))
    growThreads = Math.ceil(ns.growthAnalyze(target.hostname, growFactor))
  }

  growThreads = finalizeThreads(growThreads)
  if (growThreads <= 0) return false

  const growJob: WorkOrder = {
    script: 'zombie/slave-grow.ts',
    target: target.hostname,
    threads: growThreads,
    startTime: Date.now() + MIN_DELAY_MS,
    duration: ns.getGrowTime(target.hostname),
    intent: 'grow',
  }

  if (!launchJob(ns, hosts, growJob)) return false

  state.money = Math.min(state.moneyMax, desired)
  state.security += ns.growthAnalyzeSecurity(growThreads, target.hostname)

  const weakenThreads = finalizeThreads(ns.growthAnalyzeSecurity(growThreads, target.hostname) / ns.weakenAnalyze(1))
  if (weakenThreads > 0) {
    const weakenJob: WorkOrder = {
      script: 'zombie/slave-weak.ts',
      target: target.hostname,
      threads: weakenThreads,
      startTime: Date.now() + MIN_DELAY_MS,
      duration: ns.getWeakenTime(target.hostname),
      intent: 'prep',
    }
    if (launchJob(ns, hosts, weakenJob)) {
      state.security = Math.max(state.minSecurity, state.security - ns.weakenAnalyze(weakenThreads))
    }
  }

  return true
}

function scheduleBatches(
  ns: NS,
  hosts: HostState[],
  target: Server,
  state: { money: number; moneyMax: number; security: number; minSecurity: number },
  running: RunningThreadMap,
) {
  const hostname = target.hostname
  if (getRunningThreads(running, 'zombie/slave-hack.ts', hostname) > 0) return false
  if (getRunningThreads(running, 'zombie/slave-grow.ts', hostname) > 0) return false
  if (getRunningThreads(running, 'zombie/slave-weak.ts', hostname) > 0) return false

  const now = Date.now()
  const nextAllowed = targetNextBatch.get(hostname) ?? 0
  if (nextAllowed > now) return false

  const moneyMax = state.moneyMax
  const moneyAvailable = state.money
  if (moneyMax <= 0 || moneyAvailable <= 0) return false
  if (moneyAvailable < moneyMax * MONEY_READY_RATIO) return false

  const hackAmount = Math.min(moneyAvailable * 0.9, moneyAvailable * HACK_FRACTION)
  let hackThreads = finalizeThreads(ns.hackAnalyzeThreads(hostname, hackAmount))
  if (hackThreads <= 0) return false

  const hackTime = ns.getHackTime(hostname)
  const growTime = ns.getGrowTime(hostname)
  const weakenTime = ns.getWeakenTime(hostname)

  const perThreadFraction = ns.hackAnalyze(hostname)
  const totalFraction = Math.min(0.95, perThreadFraction * hackThreads)
  const remainingFraction = Math.max(0.05, 1 - totalFraction)
  const remainingMoney = Math.max(1, moneyAvailable * remainingFraction)

  let growThreads = 0
  if (hasFormulas(ns) && ns.formulas?.hacking?.growThreads) {
    const clone = ns.getServer(hostname)
    clone.moneyAvailable = remainingMoney
    clone.hackDifficulty = target.hackDifficulty
    growThreads = Math.ceil(ns.formulas.hacking.growThreads(clone, ns.getPlayer(), moneyMax))
  } else {
    const growFactor = moneyMax / remainingMoney
    if (!Number.isFinite(growFactor) || growFactor <= 1) return false
    growThreads = Math.ceil(ns.growthAnalyze(hostname, growFactor))
  }
  growThreads = finalizeThreads(growThreads)
  if (growThreads <= 0) return false

  const weakenPerThread = ns.weakenAnalyze(1)
  const weakenHackThreads = finalizeThreads(ns.hackAnalyzeSecurity(hackThreads, hostname) / weakenPerThread)
  const weakenGrowThreads = finalizeThreads(ns.growthAnalyzeSecurity(growThreads, hostname) / weakenPerThread)

  const hackRam = getScriptRam(ns, 'zombie/slave-hack.ts') * hackThreads
  const growRam = getScriptRam(ns, 'zombie/slave-grow.ts') * growThreads
  const weakenRam = getScriptRam(ns, 'zombie/slave-weak.ts')
  const batchRam = hackRam + growRam + weakenRam * (weakenHackThreads + weakenGrowThreads)
  const totalFree = hosts.reduce((sum, host) => sum + host.freeRam, 0)
  const maxBatchesByRam = Math.floor(totalFree / batchRam)
  if (maxBatchesByRam <= 0) return false

  const maxBatchesByMoney = Math.max(1, Math.floor(1 / HACK_FRACTION))
  const batches = Math.min(MAX_PIPELINE_DEPTH, maxBatchesByRam, maxBatchesByMoney)
  if (batches <= 0) return false

  const longestAction = Math.max(hackTime, growTime, weakenTime)
  const initialFinish = Math.max(nextAllowed, now) + longestAction + BATCH_SPACING_MS * 3
  const alignment = computeBatchDelays(now, initialFinish, hackTime, growTime, weakenTime)
  if (!alignment) return false
  const { finishTime, delays } = alignment

  const batchJobs: WorkOrder[] = []
  for (let i = 0; i < batches; i++) {
    const offset = i * BATCH_SPACING_MS
    batchJobs.push(
      {
        script: 'zombie/slave-weak.ts',
        target: hostname,
        threads: weakenHackThreads,
        startTime: now + delays.weakenHack + offset,
        duration: weakenTime,
        intent: 'prep',
      },
      {
        script: 'zombie/slave-hack.ts',
        target: hostname,
        threads: hackThreads,
        startTime: now + delays.hack + offset,
        duration: hackTime,
        intent: 'hack',
      },
      {
        script: 'zombie/slave-grow.ts',
        target: hostname,
        threads: growThreads,
        startTime: now + delays.grow + offset,
        duration: growTime,
        intent: 'grow',
        fillsToMax: true,
      },
      {
        script: 'zombie/slave-weak.ts',
        target: hostname,
        threads: weakenGrowThreads,
        startTime: now + delays.weakenGrow + offset,
        duration: weakenTime,
        intent: 'prep',
      },
    )
  }

  for (const job of batchJobs) {
    if (!launchJob(ns, hosts, job)) return false

    if (job.intent === 'hack') {
      const fraction = Math.min(1, ns.hackAnalyze(hostname) * job.threads)
      state.money = Math.max(0, state.money - state.money * fraction)
      state.security += ns.hackAnalyzeSecurity(job.threads, hostname)
    } else if (job.intent === 'grow') {
      state.money = state.moneyMax
      state.security += ns.growthAnalyzeSecurity(job.threads, hostname)
    } else {
      state.security = Math.max(state.minSecurity, state.security - ns.weakenAnalyze(job.threads))
    }
  }

  const finalFinish = finishTime + (batches - 1) * BATCH_SPACING_MS
  targetNextBatch.set(hostname, finalFinish + BATCH_SPACING_MS)
  return true
}

function scheduleForTarget(ns: NS, hosts: HostState[], target: Server, running: RunningThreadMap) {
  const state = {
    money: target.moneyAvailable ?? 0,
    moneyMax: target.moneyMax ?? 0,
    security: target.hackDifficulty ?? target.minDifficulty ?? 0,
    minSecurity: target.minDifficulty ?? 0,
  }

  const workingHosts = cloneHosts(hosts)

  if (scheduleWeaken(ns, workingHosts, target, state, running)) {
    commitHosts(workingHosts, hosts)
    return
  }

  if (scheduleGrow(ns, workingHosts, target, state, running)) {
    commitHosts(workingHosts, hosts)
    return
  }

  if (scheduleBatches(ns, workingHosts, target, state, running)) {
    commitHosts(workingHosts, hosts)
  }
}

function getTopTargets(ns: NS) {
  return deepScan(ns)
    .map(host => ns.getServer(host))
    .filter(server => ensureAdmin(ns, server))
    .map(server => ns.getServer(server.hostname))
    .filter(server => (server.requiredHackingSkill ?? 0) <= ns.getHackingLevel())
    .filter(server => (server.moneyMax ?? 0) > 0)
    .sort((a, b) => {
      const scoreA = ((a.moneyMax ?? 0) * ns.hackAnalyzeChance(a.hostname)) / Math.max(1, ns.getHackTime(a.hostname))
      const scoreB = ((b.moneyMax ?? 0) * ns.hackAnalyzeChance(b.hostname)) / Math.max(1, ns.getHackTime(b.hostname))
      return scoreB - scoreA
    })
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

    const servers = findAllAvailableSlaveServers(ns)
    const hosts = getHostStates(ns, servers)
    if (hosts.length === 0) {
      ns.print('No available hosts.')
      continue
    }

    const hostnames = hosts.map(host => host.hostname)
    const running = collectRunningThreads(ns, hostnames)
    const targets = getTopTargets(ns)
    if (targets.length === 0) {
      ns.print('No eligible targets found.')
      continue
    }

    const now = Date.now()
    for (const [target, time] of targetNextBatch.entries()) {
      if (time <= now) targetNextBatch.delete(target)
    }

    for (const target of targets) {
      scheduleForTarget(ns, hosts, target, running)
    }
  }
}
