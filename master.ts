// --- Network Discovery & Access -------------------------------------------------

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

// --- Configuration ----------------------------------------------------------------

const scriptNames = ['zombie/slave-hack.ts', 'zombie/slave-grow.ts', 'zombie/slave-weak.ts'] as const
const managedScripts = new Set(scriptNames)
const WORK_ORDER_PORT = 19

const STOCK_MIN_THREAD_IMPACT = 60
const STOCK_HACK_DOMINANCE_RATIO = 1.2
const STOCK_GROW_DOMINANCE_RATIO = 1.35
const STOCK_MAX_SHARE_FRACTION = 0.2
const STOCK_ABSOLUTE_SHARE_LIMIT = 50_000
const STOCK_MIN_SHARES = 100
const STOCK_MIN_SHARE_DELTA = 25
const STOCK_THREAD_SCALE = 1500
const STOCK_BUDGET_FRACTION = 0.35
const STOCK_MINIMUM_FUNDS = 10_000_000
const STOCK_UPDATE_INTERVAL_MS = 6_000

const BASE_PRIMARY_TARGET_COUNT = 2
const SECURITY_THRESHOLD = 2
const MONEY_RATIO_THRESHOLD = 0.98
const HACK_READY_RATIO = 0.88
const BASE_EXTRA_PREP_TARGETS = 3
const BASE_HACK_FRACTION = 0.15
const MAX_HACK_FRACTION = 0.4
const MIN_HACK_FRACTION = 0.03
const MAINTENANCE_BUFFER = 0.02
const USE_HOME_AS_SLAVE = false
const HOME_RAM_RESERVE = 32
const MAX_GROW_THREADS = 4000
const MAX_WEAKEN_THREADS = 4000
const MAX_HACK_THREADS = 4000
const MIN_SLEEP_MS = 500
const MIN_THREADS_PER_PRIMARY_TARGET = 120
const MAX_PRIMARY_TARGETS = 8
const PREP_TARGET_RATIO = 1.3
const MAX_TOTAL_TARGETS = 16
const MAX_ACCEPTABLE_RUNTIME_MS = 4 * 60 * 1000
const MIN_SECURITY_GAP_FOR_WEAKEN = 0.005
const MIN_HACK_IMPACT = 500
const MAX_SAFE_MONEY_RATIO_FOR_HACK = Math.max(0, HACK_READY_RATIO - 0.28)
const INTENT_VALUE_MULTIPLIERS: Record<string, number> = {
  maintain: 1.8,
  prep: 1.4,
  hack: 1,
  sustain: 1.2,
  residual: 0.85,
}

// --- Types -------------------------------------------------------------------------

type ScriptName = typeof scriptNames[number]

interface WorkOrder {
  script: ScriptName
  target: Server
  threads: number
  priority: number
  description: string
  value: number
  intent?: string
  stock?: boolean
}

interface HostState {
  hostname: string
  freeRam: number
  maxRam: number
  cpuCores: number
}

type RunningThreadMap = Map<ScriptName, Map<string, number>>

interface SchedulerContext {
  hostnames: string[]
  hosts: HostState[]
  running: RunningThreadMap
  targets: Server[]
  primaryCount: number
  tuning: DynamicTuning
}

interface DynamicTuning {
  minThreadsPrimary: number
  prepTargetRatio: number
  hackFractionBoost: number
}

type PlayerInfo = ReturnType<NS['getPlayer']>
type BasicHGWOptions = import('./NetscriptDefinitions').BasicHGWOptions
type StockAction = 'long' | 'short' | 'neutral'

interface StockSignal {
  symbol: string
  action: StockAction
  intensity: number
  impact: { hack: number; grow: number }
  currentLong: number
  currentShort: number
  maxShares: number
}

interface StockPlan {
  signals: StockSignal[]
  serverToSymbol: Map<string, string>
}

let lastStockTradeTime = 0
let ticketCounter = 0

// --- Cached Lookups ----------------------------------------------------------------

const scriptRamCache = new Map<ScriptName, number>()

function getScriptRam(ns: NS, script: ScriptName) {
  if (!scriptRamCache.has(script)) {
    scriptRamCache.set(script, ns.getScriptRam(script, 'home'))
  }
  return scriptRamCache.get(script) ?? 0
}

function hasFormulas(ns: NS) {
  if (!ns.fileExists('Formulas.exe', 'home')) return false

  try {
    return ns.formulas !== undefined
  } catch {
    return false
  }
}

function computeOrderEfficiency(value: number, threads: number, ram: number, timeMs: number) {
  const effectiveValue = Math.max(0, value)
  const denom = Math.max(1, threads) * Math.max(0.1, ram) * Math.max(1, timeMs)
  return effectiveValue / denom
}

// --- Host State Helpers ------------------------------------------------------------

function getMinimumScriptRam(ns: NS) {
  const minimum = Math.min(...scriptNames.map(script => {
    const ram = getScriptRam(ns, script)
    return ram === 0 ? Infinity : ram
  }))
  return Number.isFinite(minimum) ? minimum : 0
}

function getHostStates(ns: NS, servers: Server[]) {
  const states: HostState[] = []
  const minimumScriptRam = getMinimumScriptRam(ns)

  servers.forEach(server => {
    const refreshed = ns.getServer(server.hostname)
    const reserve = server.hostname === 'home' ? HOME_RAM_RESERVE : 0
    const freeRam = Math.max(0, refreshed.maxRam - refreshed.ramUsed - reserve)
    if (freeRam < minimumScriptRam) return

    states.push({
      hostname: server.hostname,
      freeRam,
      maxRam: refreshed.maxRam,
      cpuCores: refreshed.cpuCores ?? 1,
    })
  })

  return states.sort((a, b) => {
    if (b.freeRam !== a.freeRam) return b.freeRam - a.freeRam
    return b.cpuCores - a.cpuCores
  })
}

function totalThreadCapacity(hosts: HostState[], scriptRam: number) {
  if (scriptRam <= 0) return 0
  return hosts.reduce((sum, host) => sum + Math.floor(host.freeRam / scriptRam), 0)
}

function computeDynamicTuning(ns: NS, totalHackThreads: number, totalGrowThreads: number): DynamicTuning {
  let minThreads = MIN_THREADS_PER_PRIMARY_TARGET
  if (totalHackThreads < 200) minThreads = Math.round(minThreads * 1.5)
  else if (totalHackThreads < 400) minThreads = Math.round(minThreads * 1.2)
  else if (totalHackThreads > 1200) minThreads = Math.round(minThreads * 0.7)
  else if (totalHackThreads > 800) minThreads = Math.round(minThreads * 0.85)
  minThreads = Math.max(60, Math.min(240, minThreads))

  const growRatio = totalHackThreads <= 0 ? 0 : totalGrowThreads / Math.max(1, totalHackThreads)
  let prepRatio = PREP_TARGET_RATIO + (growRatio - 1) * 0.25
  prepRatio = Math.max(1.05, Math.min(1.8, prepRatio))

  const formulasAvailable = hasFormulas(ns)
  let hackBoost = 1
  if (formulasAvailable) {
    hackBoost = 1 + Math.min(0.25, Math.max(-0.15, Math.log10(Math.max(1, totalHackThreads)) * 0.1))
  } else {
    if (totalHackThreads > 1200) hackBoost = 1.2
    else if (totalHackThreads > 800) hackBoost = 1.1
    else if (totalHackThreads < 250) hackBoost = 0.9
    else if (totalHackThreads < 400) hackBoost = 0.95
  }

  return {
    minThreadsPrimary: minThreads,
    prepTargetRatio: prepRatio,
    hackFractionBoost: hackBoost,
  }
}

function estimateEffectiveCores(ns: NS, hosts: HostState[], script: ScriptName) {
  const scriptRam = getScriptRam(ns, script)
  if (scriptRam <= 0) return 1

  let totalThreads = 0
  let weightedCores = 0
  let maxCores = 1

  for (const host of hosts) {
    maxCores = Math.max(maxCores, host.cpuCores)
    const capacity = Math.floor(host.freeRam / scriptRam)
    if (capacity <= 0) continue

    totalThreads += capacity
    weightedCores += capacity * host.cpuCores
  }

  if (totalThreads === 0) return maxCores

  const average = weightedCores / totalThreads
  return Math.max(1, Math.min(maxCores, Math.round(average)))
}

function getHostComparator(script: ScriptName) {
  if (script === 'zombie/slave-hack.ts') {
    return (a: HostState, b: HostState) => {
      if (b.freeRam !== a.freeRam) return b.freeRam - a.freeRam
      return b.cpuCores - a.cpuCores
    }
  }

  return (a: HostState, b: HostState) => {
    if (b.cpuCores !== a.cpuCores) return b.cpuCores - a.cpuCores
    return b.freeRam - a.freeRam
  }
}

// --- Stock Market Integration -----------------------------------------------------

function ensureStockAccess(ns: NS) {
  const stock = ns.stock
  if (!stock) return null

  try {
    if (!stock.hasWseAccount()) stock.purchaseWseAccount()
    if (!stock.hasWseAccount()) return null
  } catch {
    return null
  }

  try {
    if (!stock.hasTixApiAccess()) stock.purchaseTixApi()
    if (!stock.hasTixApiAccess()) return null
  } catch {
    return null
  }

  return stock
}

function hasOpenStockPositions(stock: Stock) {
  try {
    for (const symbol of stock.getSymbols()) {
      const position = stock.getPosition(symbol)
      const sharesLong = position[0] ?? 0
      const sharesShort = position[2] ?? 0
      if (sharesLong > 0 || sharesShort > 0) return true
    }
  } catch {
    return false
  }
  return false
}

function buildServerToStockMap(orders: WorkOrder[], stock: Stock) {
  const serverToSymbol = new Map<string, string>()
  const organizationToSymbol = new Map<string, string>()

  try {
    for (const symbol of stock.getSymbols()) {
      try {
        const organization = stock.getOrganization(symbol)
        if (organization) organizationToSymbol.set(organization.toLowerCase(), symbol)
      } catch {
        // Ignore access errors for individual symbols
      }
    }
  } catch {
    return serverToSymbol
  }

  for (const order of orders) {
    const organization = order.target.organizationName?.toLowerCase()
    if (!organization) continue
    const symbol = organizationToSymbol.get(organization)
    if (symbol) serverToSymbol.set(order.target.hostname, symbol)
  }

  return serverToSymbol
}

function evaluateStockStrategy(ns: NS, orders: WorkOrder[]): StockPlan | null {
  const stock = ensureStockAccess(ns)
  if (!stock) return null

  const shortingAvailable = (() => {
    try {
      return stock.has4SDataTixApi()
    } catch {
      return false
    }
  })()

  const serverToSymbol = buildServerToStockMap(orders, stock)
  for (const order of orders) {
    order.stock = false
  }

  const interestedSymbols = new Set<string>(serverToSymbol.values())
  const impactBySymbol = new Map<string, { hack: number; grow: number }>()

  for (const order of orders) {
    const symbol = serverToSymbol.get(order.target.hostname)
    if (!symbol) continue
    if (!impactBySymbol.has(symbol)) impactBySymbol.set(symbol, { hack: 0, grow: 0 })
    const impact = impactBySymbol.get(symbol)!
    if (order.script === 'zombie/slave-hack.ts') impact.hack += order.threads
    else if (order.script === 'zombie/slave-grow.ts') impact.grow += order.threads
  }

  try {
    for (const symbol of stock.getSymbols()) {
      interestedSymbols.add(symbol)
    }
  } catch {
    // ignore symbol enumeration errors
  }

  const signals: StockSignal[] = []
  for (const symbol of interestedSymbols) {
    let sharesLong = 0
    let sharesShort = 0
    let maxShares = 0

    try {
      const position = stock.getPosition(symbol)
      sharesLong = position[0] ?? 0
      sharesShort = position[2] ?? 0
      maxShares = stock.getMaxShares(symbol)
    } catch {
      continue
    }

    const impact = impactBySymbol.get(symbol) ?? { hack: 0, grow: 0 }
    const hackThreads = impact.hack
    const growThreads = impact.grow
    const totalThreads = hackThreads + growThreads

    let action: StockAction = 'neutral'
    let intensity = 0

    if (
      hackThreads >= STOCK_MIN_THREAD_IMPACT &&
      hackThreads >= growThreads * STOCK_HACK_DOMINANCE_RATIO &&
      shortingAvailable
    ) {
      action = 'short'
      intensity = Math.min(1, hackThreads / Math.max(1, totalThreads))
    } else if (
      growThreads >= STOCK_MIN_THREAD_IMPACT &&
      growThreads >= hackThreads * STOCK_GROW_DOMINANCE_RATIO
    ) {
      action = 'long'
      intensity = Math.min(1, growThreads / Math.max(1, totalThreads))
    }

    if (action === 'neutral' && sharesLong === 0 && sharesShort === 0) continue
    if (maxShares <= 0) continue

    signals.push({
      symbol,
      action,
      intensity,
      impact: { hack: hackThreads, grow: growThreads },
      currentLong: sharesLong,
      currentShort: sharesShort,
      maxShares,
    })
  }

  if (signals.length === 0 && serverToSymbol.size === 0 && !hasOpenStockPositions(stock)) {
    return { signals: [], serverToSymbol }
  }

  const signalMap = new Map(signals.map(signal => [signal.symbol, signal]))

  for (const order of orders) {
    const symbol = serverToSymbol.get(order.target.hostname)
    if (!symbol) continue
    const signal = signalMap.get(symbol)
    if (!signal) continue

    if (order.script === 'zombie/slave-hack.ts') {
      order.stock = signal.action === 'short'
    } else if (order.script === 'zombie/slave-grow.ts') {
      order.stock = signal.action === 'long'
    }
  }

  return { signals, serverToSymbol }
}

function executeStockTrades(ns: NS, plan: StockPlan) {
  if (plan.signals.length === 0) return
  const stock = ensureStockAccess(ns)
  if (!stock) return

  const shortingAvailable = (() => {
    try {
      return stock.has4SDataTixApi()
    } catch {
      return false
    }
  })()

  for (const signal of plan.signals) {
    const { symbol, action, impact, intensity, currentLong, currentShort, maxShares } = signal
    if (!shortingAvailable && action === 'short') continue

    let desiredShares = 0
    if (action === 'long') {
      const threadFactor = Math.min(1, impact.grow / STOCK_THREAD_SCALE)
      const intensityFactor = Math.max(0.15, intensity || 0)
      desiredShares = Math.floor(maxShares * STOCK_MAX_SHARE_FRACTION * threadFactor * intensityFactor)
    } else if (action === 'short') {
      const threadFactor = Math.min(1, impact.hack / STOCK_THREAD_SCALE)
      const intensityFactor = Math.max(0.15, intensity || 0)
      desiredShares = Math.floor(maxShares * STOCK_MAX_SHARE_FRACTION * threadFactor * intensityFactor)
    }

    desiredShares = Math.min(desiredShares, STOCK_ABSOLUTE_SHARE_LIMIT)
    desiredShares = Math.min(desiredShares, maxShares)
    if (desiredShares > 0 && maxShares >= STOCK_MIN_SHARES) {
      desiredShares = Math.max(STOCK_MIN_SHARES, desiredShares)
    }
    if (desiredShares < 0) desiredShares = 0

    let longShares = currentLong
    let shortShares = currentShort

    if (action === 'long') {
      if (shortShares > 0) {
        stock.sellShort(symbol, shortShares)
        shortShares = 0
      }

      if (desiredShares === 0) {
        if (longShares > 0) stock.sellStock(symbol, longShares)
        continue
      }

      if (longShares > desiredShares + STOCK_MIN_SHARE_DELTA) {
        const diff = longShares - desiredShares
        if (diff > 0) {
          stock.sellStock(symbol, diff)
          longShares = desiredShares
        }
      } else if (desiredShares > longShares + STOCK_MIN_SHARE_DELTA) {
        const diff = desiredShares - longShares
        if (diff > 0) {
          const cost = stock.getPurchaseCost(symbol, diff, 'Long')
          const homeFunds = ns.getServerMoneyAvailable('home')
          if (homeFunds >= STOCK_MINIMUM_FUNDS) {
            const budget = homeFunds * STOCK_BUDGET_FRACTION
            if (cost <= budget) {
              stock.buyStock(symbol, diff)
              longShares = desiredShares
            }
          }
        }
      }
    } else if (action === 'short') {
      if (longShares > 0) {
        stock.sellStock(symbol, longShares)
        longShares = 0
      }

      if (desiredShares === 0) {
        if (shortShares > 0) stock.sellShort(symbol, shortShares)
        continue
      }

      if (shortShares > desiredShares + STOCK_MIN_SHARE_DELTA) {
        const diff = shortShares - desiredShares
        if (diff > 0) {
          stock.sellShort(symbol, diff)
          shortShares = desiredShares
        }
      } else if (desiredShares > shortShares + STOCK_MIN_SHARE_DELTA) {
        const diff = desiredShares - shortShares
        if (diff > 0) {
          const cost = stock.getPurchaseCost(symbol, diff, 'Short')
          const homeFunds = ns.getServerMoneyAvailable('home')
          if (homeFunds >= STOCK_MINIMUM_FUNDS) {
            const budget = homeFunds * STOCK_BUDGET_FRACTION
            if (cost <= budget) {
              stock.buyShort(symbol, diff)
              shortShares = desiredShares
            }
          }
        }
      }
    } else {
      if (longShares > 0) stock.sellStock(symbol, longShares)
      if (shortShares > 0) stock.sellShort(symbol, shortShares)
    }
  }
}

// --- Process & Thread Tracking -----------------------------------------------------

function collectRunningThreads(ns: NS, hostnames: string[]) {
  const totals: RunningThreadMap = new Map()

  for (const hostname of hostnames) {
    const processes = ns.ps(hostname)
    for (const process of processes) {
      if (!managedScripts.has(process.filename as ScriptName)) continue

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

function getRunningThreads(runningMap: RunningThreadMap, script: ScriptName, target: string) {
  return runningMap.get(script)?.get(target) ?? 0
}

function pruneIneffectiveProcesses(ns: NS, hostnames: string[]) {
  const formulasAvailable = hasFormulas(ns)
  const player: PlayerInfo | undefined = formulasAvailable ? ns.getPlayer() : undefined

  for (const hostname of hostnames) {
    const processes = ns.ps(hostname)
    const hostInfo = ns.getServer(hostname)
    const hostCores = hostInfo.cpuCores ?? 1

    for (const process of processes) {
      const script = process.filename as ScriptName
      if (!managedScripts.has(script)) continue

      const target = process.args[0]
      if (typeof target !== 'string') continue
      const intent = typeof process.args[1] === 'string' ? process.args[1] : undefined

      const server = ns.getServer(target)
      const moneyMax = server.moneyMax ?? 0
      const moneyAvailable = server.moneyAvailable ?? 0
      const moneyRatio = moneyMax <= 0 ? 0 : moneyAvailable / Math.max(1, moneyMax)
      const securityGap = Math.max(0, (server.hackDifficulty ?? 0) - (server.minDifficulty ?? 0))

      let kill = false

      switch (script) {
        case 'zombie/slave-weak.ts': {
          const weakenImpact = ns.weakenAnalyze(process.threads, hostCores)
          const maintainIntent = intent === 'maintain'
          if (!maintainIntent && (securityGap <= MIN_SECURITY_GAP_FOR_WEAKEN || weakenImpact < MIN_SECURITY_GAP_FOR_WEAKEN)) {
            kill = true
          }
          break
        }
        case 'zombie/slave-grow.ts': {
          let expectedGainRatio = 0
          if (formulasAvailable && player) {
            const growthMultiplier = ns.formulas.hacking.growPercent(server, process.threads, player, hostCores)
            if (Number.isFinite(growthMultiplier)) {
              const projectedMoney = Math.min(moneyMax, moneyAvailable * growthMultiplier)
              expectedGainRatio = moneyMax <= 0 ? 0 : (projectedMoney - moneyAvailable) / Math.max(1, moneyMax)
            }
          }

          const sustainIntent = intent === 'sustain'
          if (moneyMax <= 0) kill = true
          else if (!sustainIntent && moneyRatio >= MONEY_RATIO_THRESHOLD && expectedGainRatio <= 0.01) kill = true
          else if (sustainIntent && expectedGainRatio <= 0) kill = true
          break
        }
        case 'zombie/slave-hack.ts': {
          const perThread = formulasAvailable && player
            ? ns.formulas.hacking.hackPercent(server, player)
            : ns.hackAnalyze(target)
          const hackImpact = perThread * moneyAvailable * process.threads
          if (!Number.isFinite(hackImpact) || hackImpact <= MIN_HACK_IMPACT) kill = true
          else if (moneyRatio <= MAX_SAFE_MONEY_RATIO_FOR_HACK) kill = true
          break
        }
        default:
          break
      }

      if (kill) {
        ns.kill(process.pid)
      }
    }
  }
}

// --- Target Scoring ----------------------------------------------------------------

function computeHackFraction(
  ns: NS,
  server: Server,
  moneyRatio: number,
  formulasAvailable = hasFormulas(ns),
  playerOverride?: PlayerInfo,
) {
  const securityPenalty = Math.max(0, (server.hackDifficulty ?? 0) - (server.minDifficulty ?? 0))

  if (formulasAvailable) {
    const player = playerOverride ?? ns.getPlayer()
    const percent = ns.formulas.hacking.hackPercent(server, player)
    const chance = ns.formulas.hacking.hackChance(server, player)
    const scaled = percent * chance
    const moneyBoost = Math.max(0, moneyRatio - HACK_READY_RATIO) * 0.5
    const dynamicFraction = BASE_HACK_FRACTION + scaled + moneyBoost - securityPenalty * 0.01
    return Math.min(MAX_HACK_FRACTION, Math.max(MIN_HACK_FRACTION, dynamicFraction))
  }

  const chance = ns.hackAnalyzeChance(server.hostname)
  const chanceBoost = Math.max(0, chance - 0.6) * 0.25
  const moneyBoost = Math.max(0, moneyRatio - HACK_READY_RATIO) * 0.5
  const dynamicFraction = BASE_HACK_FRACTION + chanceBoost + moneyBoost - securityPenalty * 0.01
  return Math.min(MAX_HACK_FRACTION, Math.max(MIN_HACK_FRACTION, dynamicFraction))
}

function getActionTimes(ns: NS, server: Server, formulasAvailable = hasFormulas(ns), playerOverride?: PlayerInfo) {
  if (formulasAvailable) {
    const player = playerOverride ?? ns.getPlayer()
    return {
      hack: ns.formulas.hacking.hackTime(server, player),
      grow: ns.formulas.hacking.growTime(server, player),
      weaken: ns.formulas.hacking.weakenTime(server, player),
    }
  }

  return {
    hack: ns.getHackTime(server.hostname),
    grow: ns.getGrowTime?.(server.hostname) ?? ns.getHackTime(server.hostname) * 3,
    weaken: ns.getWeakenTime(server.hostname),
  }
}

function scoreServer(ns: NS, server: Server) {
  if (!server.moneyMax) return 0
  const moneyMax = server.moneyMax ?? 0
  const moneyAvailable = server.moneyAvailable ?? 0
  const moneyRatio = moneyMax <= 0 ? 0 : Math.min(1, moneyAvailable / Math.max(1, moneyMax))
  const formulasAvailable = hasFormulas(ns)
  const player: PlayerInfo | undefined = formulasAvailable ? ns.getPlayer() : undefined

  const hackFraction = Math.min(moneyRatio, computeHackFraction(ns, server, moneyRatio, formulasAvailable, player))
  if (hackFraction <= 0) return 0

  const hackChance = formulasAvailable && player
    ? ns.formulas.hacking.hackChance(server, player)
    : ns.hackAnalyzeChance(server.hostname)
  if (hackChance <= 0) return 0

  const times = getActionTimes(ns, server, formulasAvailable, player)
  let cycleTime = times.hack
  let effortMultiplier = 1

  if (formulasAvailable && player) {
    const perThread = ns.formulas.hacking.hackPercent(server, player)
    const hackThreadsRaw = perThread > 0 ? hackFraction / perThread : MAX_HACK_THREADS
    const hackThreads = Math.max(1, Math.min(MAX_HACK_THREADS, Math.floor(hackThreadsRaw)))
    const weakenEffect = ns.weakenAnalyze(1)
    const securityIncreaseHack = ns.hackAnalyzeSecurity(hackThreads)
    const weakenThreadsHack = weakenEffect > 0 ? Math.ceil(securityIncreaseHack / weakenEffect) : 0

    const stolenAmount = Math.max(0, moneyAvailable * hackFraction)
    const postHackMoney = Math.max(1, moneyAvailable - stolenAmount)
    const serverAfterHack: Server = { ...server }
    serverAfterHack.moneyAvailable = postHackMoney
    serverAfterHack.hackDifficulty = (server.hackDifficulty ?? 0) + securityIncreaseHack
    const growTarget = Math.max(postHackMoney, moneyMax)
    let growThreadsRaw = ns.formulas.hacking.growThreads(serverAfterHack, player, growTarget, 1)
    if (!Number.isFinite(growThreadsRaw)) growThreadsRaw = MAX_GROW_THREADS
    const growThreads = Math.max(0, Math.min(MAX_GROW_THREADS, Math.ceil(growThreadsRaw)))
    const securityIncreaseGrow = ns.growthAnalyzeSecurity(growThreads, server.hostname, 1)
    const weakenThreadsGrow = weakenEffect > 0 ? Math.ceil(securityIncreaseGrow / weakenEffect) : 0

    const totalThreads = hackThreads + growThreads + weakenThreadsHack + weakenThreadsGrow
    effortMultiplier = Math.max(1, totalThreads / Math.max(1, hackThreads))
    cycleTime = Math.max(times.hack, Math.max(times.grow, times.weaken)) * effortMultiplier
  } else {
    cycleTime = Math.max(times.hack, Math.max(times.grow, times.weaken))
  }

  if (cycleTime <= 0) return 0

  const securityGap = Math.max(0, (server.hackDifficulty ?? 0) - (server.minDifficulty ?? 0))
  const prepPenalty = 1 + securityGap / 15 + Math.max(0, 1 - moneyRatio) * 0.8

  const effectiveMoney = moneyMax <= 0
    ? moneyAvailable
    : (moneyAvailable * 0.4 + moneyMax * 0.6)
  const profit = effectiveMoney * hackFraction * hackChance
  return profit / (cycleTime * prepPenalty)
}

export function pickTopTargets(ns: NS, maxTargets = BASE_PRIMARY_TARGET_COUNT, servers = deepScanServers(ns)) {
  const candidates = servers
    .map(server => ns.getServer(server.hostname))
    .filter(server => ensureAdmin(ns, server))
    .filter(server => server.requiredHackingSkill! <= ns.getHackingLevel())
    .filter(server => (server.moneyMax ?? 0) > 0)
    .map(server => ({ server: ns.getServer(server.hostname), score: scoreServer(ns, server) }))
    .filter(candidate => candidate.score > 0)
    .sort((a, b) => b.score - a.score)

  return candidates.slice(0, Math.max(1, maxTargets)).map(candidate => candidate.server)
}

// --- Work Order Construction -------------------------------------------------------

function dispatchOrders(ns: NS, hosts: HostState[], orders: WorkOrder[]) {
  const sortedOrders = [...orders].sort((a, b) => {
    const aMultiplier = INTENT_VALUE_MULTIPLIERS[a.intent ?? ''] ?? 1
    const bMultiplier = INTENT_VALUE_MULTIPLIERS[b.intent ?? ''] ?? 1
    const aValue = (Number.isFinite(a.value) ? a.value : 0) * aMultiplier
    const bValue = (Number.isFinite(b.value) ? b.value : 0) * bMultiplier
    const valueDiff = bValue - aValue
    if (Math.abs(valueDiff) > 1e-9) return valueDiff
    return a.priority - b.priority
  })
  const copiedScripts = new Map<string, Set<ScriptName>>()

  for (const order of sortedOrders) {
    if (order.threads <= 0) continue

    const scriptRam = getScriptRam(ns, order.script)
    if (scriptRam <= 0) continue

    let remainingThreads = order.threads
    const candidateHosts = hosts
      .filter(host => host.freeRam >= scriptRam)
      .sort(getHostComparator(order.script))

    for (const host of candidateHosts) {
      if (remainingThreads <= 0) break
      if (host.freeRam < scriptRam) continue

      const availableThreads = Math.floor(host.freeRam / scriptRam)
      if (availableThreads < 1) continue

      const threadsToRun = Math.min(remainingThreads, availableThreads)

      let copied = copiedScripts.get(host.hostname)
      if (!copied) {
        copied = new Set()
        copiedScripts.set(host.hostname, copied)
      }
      if (!copied.has(order.script)) {
        ns.scp(order.script, host.hostname)
        copied.add(order.script)
      }

      const args: Array<string | number | boolean> = [order.target.hostname]
      let ticket: string | undefined

      if (order.stock) {
        ticket = createTicket()
        args.push(ticket)
      } else if (order.intent !== undefined) {
        args.push('')
      }

      if (order.intent !== undefined) args.push(order.intent)

      const pid = ns.exec(order.script, host.hostname, threadsToRun, ...args)
      if (pid === 0) continue

      if (ticket) {
        queueJobOptions(ns, ticket, {
          threads: threadsToRun,
          stock: true,
        })
      }

      host.freeRam -= threadsToRun * scriptRam
      remainingThreads -= threadsToRun
    }
  }
}

function pickResidualTarget(ns: NS, targets: Server[], primaryCount: number, allowSlow = false) {
  if (targets.length === 0) return null

  const prepTargets = targets.slice(Math.min(primaryCount, targets.length))
  const candidates = prepTargets.length > 0 ? prepTargets : targets

  let bestServer: Server | null = null
  let bestScore = -Infinity

  for (const candidate of candidates) {
    const server = ns.getServer(candidate.hostname)
    const minDifficulty = server.minDifficulty ?? 0
    const hackDifficulty = server.hackDifficulty ?? minDifficulty
    const securityGap = Math.max(0, hackDifficulty - minDifficulty)
    const moneyMax = server.moneyMax ?? 0
    const moneyAvailable = server.moneyAvailable ?? 0
    const moneyRatio = moneyMax > 0 ? moneyAvailable / moneyMax : 1
    const score = securityGap * 2 + (1 - moneyRatio)

    if (score > bestScore) {
      bestScore = score
      bestServer = server
    }
  }

  if (!bestServer) return null

  if (!allowSlow) {
    const times = getActionTimes(ns, bestServer)
    if (times.weaken > MAX_ACCEPTABLE_RUNTIME_MS && times.grow > MAX_ACCEPTABLE_RUNTIME_MS) return null
  }

  return bestServer
}

function createResidualOrder(ns: NS, hosts: HostState[], targets: Server[], primaryCount: number, allowSlow = false) {
  const residualTarget = pickResidualTarget(ns, targets, primaryCount, allowSlow)
  if (!residualTarget) return null

  const minDifficulty = residualTarget.minDifficulty ?? 0
  const hackDifficulty = residualTarget.hackDifficulty ?? minDifficulty
  const securityGap = Math.max(0, hackDifficulty - minDifficulty)
  const moneyMax = residualTarget.moneyMax ?? 0
  const moneyAvailable = residualTarget.moneyAvailable ?? 0
  const moneyRatio = moneyMax > 0 ? moneyAvailable / moneyMax : 1

  const needsWeaken = securityGap > Math.max(SECURITY_THRESHOLD, 0.25)
  const needsGrow = !needsWeaken && moneyMax > 0 && moneyRatio < MONEY_RATIO_THRESHOLD
  const script: ScriptName = needsWeaken ? 'zombie/slave-weak.ts' : (needsGrow ? 'zombie/slave-grow.ts' : 'zombie/slave-weak.ts')

  const scriptRam = getScriptRam(ns, script)
  if (scriptRam <= 0) return null

  const totalThreads = totalThreadCapacity(hosts, scriptRam)
  if (totalThreads <= 0) return null

  const times = getActionTimes(ns, residualTarget)
  const residualCores = estimateEffectiveCores(ns, hosts, script)
  let baseValue: number
  let timeMs: number

  if (needsWeaken) {
    const weakenEffect = ns.weakenAnalyze(1, residualCores)
    baseValue = Math.min(securityGap, totalThreads * weakenEffect)
    timeMs = times.weaken
  } else if (needsGrow) {
    baseValue = Math.max(0, moneyMax - moneyAvailable)
    timeMs = times.grow
  } else {
    baseValue = Math.max(0, moneyMax - moneyAvailable)
    timeMs = times.grow
  }

  const orderValue = computeOrderEfficiency(baseValue, totalThreads, scriptRam, timeMs)

  return {
    script,
    target: residualTarget,
    threads: totalThreads,
    priority: Number.MAX_SAFE_INTEGER,
    description: 'Residual utilization',
    value: orderValue,
    intent: 'residual',
  }
}

function buildWorkOrders(
  ns: NS,
  targets: Server[],
  runningMap: RunningThreadMap,
  hosts: HostState[],
  primaryTargetCount: number,
  tuning: DynamicTuning,
  allowSlow = false,
) {
  const orders: WorkOrder[] = []
  const weakenCores = estimateEffectiveCores(ns, hosts, 'zombie/slave-weak.ts')
  const growCores = estimateEffectiveCores(ns, hosts, 'zombie/slave-grow.ts')
  const weakenPerThread = ns.weakenAnalyze(1, weakenCores)
  const formulasAvailable = hasFormulas(ns)
  const player: PlayerInfo | undefined = formulasAvailable ? ns.getPlayer() : undefined
  const maxHostCores = hosts.reduce((max, host) => Math.max(max, host.cpuCores ?? 1), 1)
  const weakenRam = getScriptRam(ns, 'zombie/slave-weak.ts')
  const growRam = getScriptRam(ns, 'zombie/slave-grow.ts')
  const hackRam = getScriptRam(ns, 'zombie/slave-hack.ts')

  for (let index = 0; index < targets.length; index++) {
    const target = targets[index]
    const refreshed = ns.getServer(target.hostname)
    const basePriority = index * 10
    const isPrimary = index < primaryTargetCount

    const times = getActionTimes(ns, refreshed, formulasAvailable, player)
    const { weaken: weakenTime, grow: growTime, hack: hackTime } = times

    const moneyMax = refreshed.moneyMax ?? 0
    const moneyAvailable = refreshed.moneyAvailable ?? 0
    const minDifficulty = refreshed.minDifficulty ?? 0
    const hackDifficulty = refreshed.hackDifficulty ?? minDifficulty
    const runningWeakenThreadsBase = getRunningThreads(runningMap, 'zombie/slave-weak.ts', refreshed.hostname)
    let scheduledWeakenForTarget = 0

    const securityGap = Math.max(0, hackDifficulty - minDifficulty)
    const weakenAllowed = allowSlow || weakenTime <= MAX_ACCEPTABLE_RUNTIME_MS
    if (securityGap > SECURITY_THRESHOLD && weakenPerThread > 0 && weakenAllowed) {
      const requiredThreads = Math.min(MAX_WEAKEN_THREADS, Math.ceil(securityGap / weakenPerThread))
      const coverage = runningWeakenThreadsBase + scheduledWeakenForTarget
      const missingThreads = Math.max(0, requiredThreads - coverage)
      if (missingThreads > 0) {
        const totalEffect = Math.min(securityGap, missingThreads * weakenPerThread)
        const orderValue = computeOrderEfficiency(totalEffect, missingThreads, weakenRam, weakenTime)
        orders.push({
          script: 'zombie/slave-weak.ts',
          target: refreshed,
          threads: missingThreads,
          priority: basePriority,
          description: `Prep weaken ${refreshed.hostname}`,
          value: orderValue,
          intent: 'prep',
        })
        scheduledWeakenForTarget += missingThreads
      }
    }

    const moneyRatio = moneyMax === 0 ? 0 : moneyAvailable / moneyMax
    const needsMoneyPrep = moneyMax > 0 && moneyRatio < MONEY_RATIO_THRESHOLD
    const hackReady = moneyMax > 0 && moneyRatio >= HACK_READY_RATIO

    const growAllowed = allowSlow || growTime <= MAX_ACCEPTABLE_RUNTIME_MS
    if (needsMoneyPrep && growAllowed) {
      const growthFactor = moneyAvailable <= 1 ? 2 : moneyMax / Math.max(1, moneyAvailable)
      let growthThreadsRaw: number
      if (formulasAvailable && player) {
        const targetMoney = Math.min(moneyMax, Math.max(1, moneyAvailable) * growthFactor)
        const growServer: Server = { ...refreshed }
        growServer.moneyAvailable = Math.max(1, moneyAvailable)
        growthThreadsRaw = ns.formulas.hacking.growThreads(growServer, player, targetMoney, maxHostCores)
      } else {
        growthThreadsRaw = ns.growthAnalyze(refreshed.hostname, growthFactor, growCores)
      }
      if (Number.isFinite(growthThreadsRaw)) {
        const requiredGrowThreads = Math.min(MAX_GROW_THREADS, Math.ceil(growthThreadsRaw))
        const runningGrowThreads = getRunningThreads(runningMap, 'zombie/slave-grow.ts', refreshed.hostname)
        const missingGrowThreads = Math.max(0, requiredGrowThreads - runningGrowThreads)
        if (missingGrowThreads > 0) {
          const targetMoney = MONEY_RATIO_THRESHOLD * moneyMax
          const expectedGain = Math.max(0, targetMoney - moneyAvailable)
          const orderValue = computeOrderEfficiency(expectedGain, missingGrowThreads, growRam, growTime)
          orders.push({
            script: 'zombie/slave-grow.ts',
            target: refreshed,
            threads: missingGrowThreads,
            priority: basePriority + 1,
            description: `Prep grow ${refreshed.hostname}`,
            value: orderValue,
            intent: 'prep',
          })

          const growSecurity = ns.growthAnalyzeSecurity(missingGrowThreads, refreshed.hostname, maxHostCores)
          if (growSecurity > 0 && weakenPerThread > 0 && weakenAllowed) {
            const coverage = runningWeakenThreadsBase + scheduledWeakenForTarget
            const requiredMaintain = Math.min(MAX_WEAKEN_THREADS, Math.ceil(growSecurity / weakenPerThread))
            const missingMaintain = Math.max(0, requiredMaintain - coverage)
            if (missingMaintain > 0) {
              const weakenImpact = Math.min(growSecurity, missingMaintain * weakenPerThread)
              const weakenValue = computeOrderEfficiency(weakenImpact, missingMaintain, weakenRam, weakenTime)
              orders.push({
                script: 'zombie/slave-weak.ts',
                target: refreshed,
                threads: missingMaintain,
                priority: basePriority + 2,
                description: `Prep maintain weaken ${refreshed.hostname}`,
                value: weakenValue,
                intent: 'maintain',
              })
              scheduledWeakenForTarget += missingMaintain
            }
          }
        }
      }
      if (!hackReady) continue
    }

    if (!isPrimary) continue
    if (!allowSlow && hackTime > MAX_ACCEPTABLE_RUNTIME_MS) continue

    if (moneyMax <= 0) continue
    if (securityGap > SECURITY_THRESHOLD) continue
    if (!hackReady) continue

    const hackFractionPerThread = formulasAvailable && player
      ? ns.formulas.hacking.hackPercent(refreshed, player)
      : ns.hackAnalyze(refreshed.hostname)
    if (hackFractionPerThread <= 0) continue

    const maxMaintainableFraction = Math.max(0.01, moneyRatio - (HACK_READY_RATIO - MAINTENANCE_BUFFER))
    const baseHackFraction = computeHackFraction(ns, refreshed, moneyRatio, formulasAvailable, player)
    const boostedHackFraction = Math.min(
      MAX_HACK_FRACTION,
      Math.max(MIN_HACK_FRACTION, baseHackFraction * tuning.hackFractionBoost),
    )
    const targetHackFraction = Math.min(boostedHackFraction, maxMaintainableFraction, moneyRatio)
    const desiredHackThreadsRaw = targetHackFraction / hackFractionPerThread
    if (!Number.isFinite(desiredHackThreadsRaw)) continue

    const desiredHackThreads = Math.min(MAX_HACK_THREADS, Math.floor(desiredHackThreadsRaw))
    if (desiredHackThreads <= 0) continue

    const runningHackThreads = getRunningThreads(runningMap, 'zombie/slave-hack.ts', refreshed.hostname)
    const missingHackThreads = Math.max(0, desiredHackThreads - runningHackThreads)
    let securityDebt = 0
    if (missingHackThreads > 0) {
      const expectedProfit = moneyAvailable * targetHackFraction
      const expectedChance = formulasAvailable && player
        ? ns.formulas.hacking.hackChance(refreshed, player)
        : ns.hackAnalyzeChance(refreshed.hostname)
      const expectedTime = Math.max(1, times.hack)
      const orderValue = computeOrderEfficiency(expectedProfit * expectedChance, missingHackThreads, hackRam, expectedTime)
      orders.push({
        script: 'zombie/slave-hack.ts',
        target: refreshed,
        threads: missingHackThreads,
        priority: basePriority + 2,
        description: `Hack ${refreshed.hostname}`,
        value: orderValue,
        intent: 'hack',
      })
      securityDebt += ns.hackAnalyzeSecurity(missingHackThreads)
    }

    const totalHackThreads = runningHackThreads + missingHackThreads
    if (totalHackThreads <= 0) continue

    const stolenFraction = hackFractionPerThread * totalHackThreads
    if (stolenFraction > 0 && stolenFraction < 0.99 && growAllowed) {
      const regrowFactor = 1 / Math.max(0.01, 1 - stolenFraction)
      let regrowThreadsRaw: number
      if (formulasAvailable && player) {
        const targetMoney = Math.min(moneyMax, Math.max(1, moneyAvailable) * regrowFactor)
        const growServer: Server = { ...refreshed }
        growServer.moneyAvailable = Math.max(1, moneyAvailable * (1 - stolenFraction))
        regrowThreadsRaw = ns.formulas.hacking.growThreads(growServer, player, targetMoney, maxHostCores)
      } else {
        regrowThreadsRaw = ns.growthAnalyze(refreshed.hostname, regrowFactor, growCores)
      }
      if (Number.isFinite(regrowThreadsRaw)) {
        const regrowThreads = Math.min(MAX_GROW_THREADS, Math.ceil(regrowThreadsRaw))
        const runningRegrow = getRunningThreads(runningMap, 'zombie/slave-grow.ts', refreshed.hostname)
        const missingRegrow = Math.max(0, regrowThreads - runningRegrow)
        if (missingRegrow > 0) {
          const expectedRegain = moneyAvailable * Math.min(1, stolenFraction)
          const orderValue = computeOrderEfficiency(expectedRegain, missingRegrow, growRam, growTime)
          orders.push({
            script: 'zombie/slave-grow.ts',
            target: refreshed,
            threads: missingRegrow,
            priority: basePriority + 4,
            description: `Post-hack grow ${refreshed.hostname}`,
            value: orderValue,
            intent: 'sustain',
          })
          const regrowSecurity = ns.growthAnalyzeSecurity(missingRegrow, refreshed.hostname, maxHostCores)
          if (regrowSecurity > 0) securityDebt += regrowSecurity
        }
      }
    }

    if (securityDebt > 0 && weakenPerThread > 0 && weakenAllowed) {
      const coverage = runningWeakenThreadsBase + scheduledWeakenForTarget
      const requiredCompensation = Math.min(MAX_WEAKEN_THREADS, Math.ceil(securityDebt / weakenPerThread))
      const missingCompensation = Math.max(0, requiredCompensation - coverage)
      if (missingCompensation > 0) {
        const weakenImpact = Math.min(securityDebt, missingCompensation * weakenPerThread)
        const orderValue = computeOrderEfficiency(weakenImpact, missingCompensation, weakenRam, times.weaken)
        orders.push({
          script: 'zombie/slave-weak.ts',
          target: refreshed,
          threads: missingCompensation,
          priority: basePriority + 3,
          description: `Maintain security ${refreshed.hostname}`,
          value: orderValue,
          intent: 'maintain',
        })
        scheduledWeakenForTarget += missingCompensation
      }
    }
  }

  return orders
}

// --- Scheduler Context -------------------------------------------------------------

function computeTargetAllocation(totalHackThreads: number, totalGrowThreads: number, tuning: DynamicTuning) {
  let primaryCount = Math.max(1, Math.floor(totalHackThreads / Math.max(1, tuning.minThreadsPrimary)))
  primaryCount = Math.max(BASE_PRIMARY_TARGET_COUNT, primaryCount)
  primaryCount = Math.min(MAX_PRIMARY_TARGETS, primaryCount)

  const baselineTargets = primaryCount + BASE_EXTRA_PREP_TARGETS
  const scaledPrepTargets = Math.ceil(primaryCount * tuning.prepTargetRatio)
  const growthDrivenTargets = Math.max(0, Math.floor(totalGrowThreads / Math.max(1, tuning.minThreadsPrimary)))

  let totalTargets = Math.max(baselineTargets, primaryCount + scaledPrepTargets, primaryCount + growthDrivenTargets)
  totalTargets = Math.min(MAX_TOTAL_TARGETS, Math.max(primaryCount, totalTargets))

  return { primaryCount, totalTargets }
}

function buildSchedulerContext(ns: NS): SchedulerContext | null {
  const slaves = findAllAvailableSlaveServers(ns)
  if (slaves.length === 0) {
    console.log('No available slave servers with free RAM.')
    return null
  }

  const hostnames = slaves.map(server => server.hostname)
  pruneIneffectiveProcesses(ns, hostnames)

  const hosts = getHostStates(ns, slaves)
  if (hosts.length === 0) return null

  const hackRam = getScriptRam(ns, 'zombie/slave-hack.ts')
  const growRam = getScriptRam(ns, 'zombie/slave-grow.ts')
  const totalHackThreads = totalThreadCapacity(hosts, hackRam)
  const totalGrowThreads = totalThreadCapacity(hosts, growRam)
  const tuning = computeDynamicTuning(ns, totalHackThreads, totalGrowThreads)
  const allocation = computeTargetAllocation(totalHackThreads, totalGrowThreads, tuning)

  const targets = pickTopTargets(ns, allocation.totalTargets)
  if (targets.length === 0) {
    console.log('No viable hacking targets found.')
    return null
  }

  const running = collectRunningThreads(ns, hostnames)

  return {
    hostnames,
    hosts,
    running,
    targets,
    primaryCount: allocation.primaryCount,
    tuning,
  }
}

function createTicket() {
  ticketCounter = (ticketCounter + 1) % Number.MAX_SAFE_INTEGER
  return `job-${Date.now().toString(36)}-${ticketCounter.toString(36)}`
}

function queueJobOptions(ns: NS, ticket: string, options: BasicHGWOptions) {
  const payload = JSON.stringify({ ticket, options })
  if (!ns.tryWritePort(WORK_ORDER_PORT, payload)) {
    ns.writePort(WORK_ORDER_PORT, payload)
  }
}

// --- Main Loop ---------------------------------------------------------------------

export async function main(ns: NS) {
  while (true) {
    await ns.sleep(MIN_SLEEP_MS)

    const context = buildSchedulerContext(ns)
    if (!context) continue

    const activeCount = Math.min(context.primaryCount, context.targets.length)

    let orders = buildWorkOrders(ns, context.targets, context.running, context.hosts, activeCount, context.tuning)
    let residualOrder = createResidualOrder(ns, context.hosts, context.targets, activeCount)

    if (orders.length === 0 && !residualOrder) {
      orders = buildWorkOrders(ns, context.targets, context.running, context.hosts, activeCount, context.tuning, true)
      residualOrder = createResidualOrder(ns, context.hosts, context.targets, activeCount, true)
    }

    if (residualOrder) orders.push(residualOrder)

    const stockPlan = evaluateStockStrategy(ns, orders)
    if (stockPlan) {
      const now = Date.now()
      const needsImmediateTrade = stockPlan.signals.some(signal => {
        if (signal.action !== 'neutral') return false
        return (signal.currentLong > 0 || signal.currentShort > 0)
      })
      if (needsImmediateTrade || now - lastStockTradeTime >= STOCK_UPDATE_INTERVAL_MS) {
        executeStockTrades(ns, stockPlan)
        lastStockTradeTime = now
      }
    }

    dispatchOrders(ns, context.hosts, orders)
  }
}
