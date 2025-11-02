const BASE_SERVER_RAM = 8
const SERVER_BUDGET_RATIO = 0.4
const SERVER_UPGRADE_RATIO = 0.5
const MAX_ACTIONS_PER_TICK = 10

const compactMoneyFormatter = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  compactDisplay: 'short',
  maximumFractionDigits: 2,
})

function formatMoney(amount: number) {
  return `$${compactMoneyFormatter.format(amount)}`
}

export async function main(ns: NS) {
  ns.disableLog('ALL')
  ns.ui.openTail()

  while (true) {
    let actions = 0
    actions += tryPurchaseServer(ns)
    actions += tryUpgradeServers(ns)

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

  const purchased = ns.purchaseServer('undefined-0', ram)
  if (purchased) {
    ns.print(`Purchased server ${purchased} @ ${ram}GB for ${formatMoney(cost)}`)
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
      ns.print(`Upgraded server ${server} -> ${targetRam}GB for ${formatMoney(cost)}`)
      upgrades++
    }
  }

  return upgrades
}
