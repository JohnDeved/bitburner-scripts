function getAffordableShares(ns: NS, sym: string, maxShares: number, budget: number) {
  if (maxShares <= 0 || budget <= 0) return 0

  let low = 1
  let high = maxShares
  let affordable = 0

  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const cost = ns.stock.getPurchaseCost(sym, mid, 'Long')

    if (cost <= budget) {
      affordable = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }

  return affordable
}

function pickBestLongStock(ns: NS) {
  const budget = ns.getServerMoneyAvailable('home')
  if (budget <= 0) return null

  let best: { sym: string; shares: number } | null = null
  let bestScore = 0

  for (const sym of ns.stock.getSymbols()) {
    const [ownedShares] = ns.stock.getPosition(sym)
    if (ownedShares) continue
    const remainingShares = ns.stock.getMaxShares(sym)
    if (remainingShares <= 0) continue

    const forecast = ns.stock.getForecast(sym)
    if (forecast <= 0.6) continue

    const shares = getAffordableShares(ns, sym, remainingShares, budget)
    if (!shares) continue

    const askPrice = ns.stock.getAskPrice(sym)
    const score = askPrice * ns.stock.getVolatility(sym) * forecast
    if (score > bestScore) {
      bestScore = score
      best = { sym, shares }
    }
  }

  return best
}

function buyGoodStock(ns: NS) {
  const stock = pickBestLongStock(ns)
  if (stock) ns.stock.buyStock(stock.sym, stock.shares)
}

function sellBadStock(ns: NS) {
  for (const sym of ns.stock.getSymbols()) {
    const [shares] = ns.stock.getPosition(sym)
    if (!shares) continue

    const forecast = ns.stock.getForecast(sym)
    if (forecast < 0.5) ns.stock.sellStock(sym, shares)
  }
}

export async function main(ns: NS) {
  ns.clearLog()
  ns.ui.openTail()
  ns.disableLog('getServerMoneyAvailable')

  while (true) {
    sellBadStock(ns)
    buyGoodStock(ns)

    await ns.stock.nextUpdate()
  }
}
