const SERVER_PREFIX = 'srv-'
const BASE_SERVER_RAM = 8
const SERVER_NAME_PADDING = 2
const SERVER_BUDGET_RATIO = 0.4
const SERVER_UPGRADE_RATIO = 0.3
const HACKNET_BUDGET_RATIO = 0.25
const HOME_BUDGET_RATIO = 0.15
const TOR_BUDGET_RATIO = 0.05
const HASH_SPEND_THRESHOLD = 0.9
const MAX_ACTIONS_PER_TICK = 10

const PROGRAM_SHOPPING_LIST = [
  'BruteSSH.exe',
  'FTPCrack.exe',
  'relaySMTP.exe',
  'HTTPWorm.exe',
  'SQLInject.exe',
  'ServerProfiler.exe',
  'DeepscanV1.exe',
  'DeepscanV2.exe',
  'AutoLink.exe',
] as const

const compactMoneyFormatter = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  compactDisplay: 'short',
  maximumFractionDigits: 2,
})

function formatMoney(amount: number) {
  return `$${compactMoneyFormatter.format(amount)}`
}

export async function main(ns: NS) {
  while (true) {
    let actions = 0
    actions += tryPurchaseServer(ns)
    actions += tryUpgradeServers(ns)
    actions += tryExpandHacknet(ns)
    actions += trySpendHacknetHashes(ns)

    if (actions === 0) {
      await ns.sleep(2000)
    } else {
      await ns.sleep(200)
    }
  }
}

function tryPurchaseServer(ns: NS) {
  if (ns.getPurchasedServerLimit() <= ns.getPurchasedServers().length) return 0

  const available = ns.getServerMoneyAvailable('home')
  const budget = available * SERVER_BUDGET_RATIO
  const maxRam = ns.getPurchasedServerMaxRam()

  let ram = BASE_SERVER_RAM
  while (ram * 2 <= maxRam && ns.getPurchasedServerCost(ram * 2) <= budget) {
    ram *= 2
  }

  const cost = ns.getPurchasedServerCost(ram)
  if (cost > budget) return 0

  const name = generateServerName(ns)
  const purchased = ns.purchaseServer(name, ram)
  if (purchased) {
    console.log(`Purchased server ${purchased} @ ${ram}GB for ${formatMoney(cost)}`)
    return 1
  }

  return 0
}

function tryUpgradeServers(ns: NS) {
  let upgrades = 0
  const servers = ns.getPurchasedServers()
  const maxRam = ns.getPurchasedServerMaxRam()

  for (const server of servers) {
    if (upgrades >= MAX_ACTIONS_PER_TICK) break
    const currentRam = ns.getServerMaxRam(server)
    const targetRam = Math.min(currentRam * 2, maxRam)
    if (targetRam === currentRam) continue

    const cost = ns.getPurchasedServerUpgradeCost(server, targetRam)
    const available = ns.getServerMoneyAvailable('home')
    if (cost > available * SERVER_UPGRADE_RATIO) continue

    if (ns.upgradePurchasedServer(server, targetRam)) {
      console.log(`Upgraded server ${server} -> ${targetRam}GB for ${formatMoney(cost)}`)
      upgrades++
    }
  }

  return upgrades
}

function tryExpandHacknet(ns: NS) {
  const hn = ns.hacknet
  if (hn === undefined) return 0

  let upgrades = 0
  while (upgrades < MAX_ACTIONS_PER_TICK) {
    const available = ns.getServerMoneyAvailable('home')
    const budget = available * HACKNET_BUDGET_RATIO
    const options = collectHacknetOptions(ns)
    const affordable = options.filter(option => option.cost <= budget)
    if (affordable.length === 0) break

    affordable.sort((a, b) => a.cost - b.cost)
    const choice = affordable[0]
    switch (choice.type) {
      case 'node':
        hn.purchaseNode()
        console.log(`Bought Hacknet node ${choice.index} for ${formatMoney(choice.cost)}`)
        break
      case 'level':
        hn.upgradeLevel(choice.index, choice.amount)
        console.log(`Upgraded Hacknet Level ${choice.index} +${choice.amount}`)
        break
      case 'ram':
        hn.upgradeRam(choice.index, choice.amount)
        console.log(`Upgraded Hacknet RAM ${choice.index} +${choice.amount}`)
        break
      case 'core':
        hn.upgradeCore(choice.index, choice.amount)
        console.log(`Upgraded Hacknet Cores ${choice.index} +${choice.amount}`)
        break
    }
    upgrades++
  }

  return upgrades
}

type HacknetOption =
  | { type: 'node'; index: number; cost: number; amount: number }
  | { type: 'level' | 'ram' | 'core'; index: number; cost: number; amount: number }

function collectHacknetOptions(ns: NS): HacknetOption[] {
  const hn = ns.hacknet
  const options: HacknetOption[] = []
  const nodeCount = hn.numNodes()

  const nodeCost = hn.getPurchaseNodeCost()
  if (nodeCost !== Infinity) {
    options.push({ type: 'node', index: nodeCount, cost: nodeCost, amount: 1 })
  }

  for (let i = 0; i < nodeCount; i++) {
    options.push({
      type: 'level',
      index: i,
      cost: hn.getLevelUpgradeCost(i, 1),
      amount: 1,
    })
    options.push({
      type: 'ram',
      index: i,
      cost: hn.getRamUpgradeCost(i, 1),
      amount: 1,
    })
    options.push({
      type: 'core',
      index: i,
      cost: hn.getCoreUpgradeCost(i, 1),
      amount: 1,
    })
  }

  return options.filter(option => Number.isFinite(option.cost))
}

function trySpendHacknetHashes(ns: NS) {
  if (!ns.hacknet || ns.hacknet.numNodes() === 0) return 0

  const action = 'Sell for Money'
  const cost = ns.hacknet.hashCost(action)
  const capacity = ns.hacknet.hashCapacity()
  let spent = 0

  while (ns.hacknet.numHashes() >= cost && ns.hacknet.numHashes() / capacity >= HASH_SPEND_THRESHOLD) {
    if (!ns.hacknet.spendHashes(action)) break
    spent++
  }

  if (spent > 0) {
    console.log(`Sold ${spent} Hacknet hash bundles for cash.`)
  }

  return spent
}

function generateServerName(ns: NS) {
  const existing = new Set(ns.getPurchasedServers())
  let index = 0

  while (index < 10_000) {
    const name = `${SERVER_PREFIX}${index.toString().padStart(SERVER_NAME_PADDING, '0')}`
    if (!existing.has(name)) return name
    index++
  }

  return `${SERVER_PREFIX}${Date.now()}`
}
