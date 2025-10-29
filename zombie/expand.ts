import type { NS } from '../NetscriptDefinitions'

const HOME_SERVER = 'home' as const

const CONFIG = {
  baseServerRam: 8,
  purchaseBudgetRatio: 0.4,
  upgradeBudgetRatio: 1,
  maxActionsPerTick: 10,
  sleepMs: {
    idle: 2000,
    active: 200,
  },
  serverPrefix: 'srv-',
} as const

const compactMoneyFormatter = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  compactDisplay: 'short',
  maximumFractionDigits: 2,
})

function formatMoney(amount: number) {
  return `$${compactMoneyFormatter.format(amount)}`
}

// Continuously purchases new servers and upgrades existing ones within the configured budgets.
export async function main(ns: NS) {
  while (true) {
    const actions = tryPurchaseServer(ns) + tryUpgradeServers(ns)
    await ns.sleep(actions === 0 ? CONFIG.sleepMs.idle : CONFIG.sleepMs.active)
  }
}

function tryPurchaseServer(ns: NS) {
  if (ns.getPurchasedServers().length >= ns.getPurchasedServerLimit()) return 0

  const plan = createPurchasePlan(ns)
  if (!plan) return 0

  const serverName = nextServerName(ns)
  const purchased = ns.purchaseServer(serverName, plan.ram)
  if (!purchased) return 0

  console.log(`Purchased server ${purchased} @ ${plan.ram}GB for ${formatMoney(plan.cost)}`)
  return 1
}

function createPurchasePlan(ns: NS): PurchasePlan | null {
  const available = ns.getServerMoneyAvailable(HOME_SERVER)
  const budget = available * CONFIG.purchaseBudgetRatio
  const maxRam = ns.getPurchasedServerMaxRam()

  let ram = CONFIG.baseServerRam
  while (ram * 2 <= maxRam && ns.getPurchasedServerCost(ram * 2) <= budget) {
    ram *= 2
  }

  const cost = ns.getPurchasedServerCost(ram)
  return cost <= budget ? { ram, cost } : null
}

function nextServerName(ns: NS) {
  const existing = new Set(ns.getPurchasedServers())
  for (let index = 0; index < ns.getPurchasedServerLimit(); index++) {
    const candidate = `${CONFIG.serverPrefix}${index}`
    if (!existing.has(candidate)) {
      return candidate
    }
  }
  // Fallback for safety; API protects against reaching this branch.
  return `${CONFIG.serverPrefix}${Date.now()}`
}

function tryUpgradeServers(ns: NS) {
  const servers = ns.getPurchasedServers()
  if (servers.length === 0) return 0

  let upgrades = 0
  for (const server of servers) {
    if (upgrades >= CONFIG.maxActionsPerTick) break

    const plan = createUpgradePlan(ns, server)
    if (!plan) continue

    const budget = ns.getServerMoneyAvailable(HOME_SERVER) * CONFIG.upgradeBudgetRatio
    if (plan.cost > budget) continue

    if (ns.upgradePurchasedServer(server, plan.targetRam)) {
      console.log(`Upgraded server ${server} -> ${plan.targetRam}GB for ${formatMoney(plan.cost)}`)
      upgrades++
    }
  }

  return upgrades
}

function createUpgradePlan(ns: NS, server: string): UpgradePlan | null {
  const maxRam = ns.getPurchasedServerMaxRam()
  const currentRam = ns.getServerMaxRam(server)
  if (currentRam >= maxRam) return null

  const targetRam = Math.min(currentRam * 2, maxRam)
  if (targetRam === currentRam) return null

  const cost = ns.getPurchasedServerUpgradeCost(server, targetRam)
  return Number.isFinite(cost) ? { targetRam, cost } : null
}

interface PurchasePlan {
  ram: number
  cost: number
}

interface UpgradePlan {
  targetRam: number
  cost: number
}