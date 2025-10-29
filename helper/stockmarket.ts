function getPositions(ns: NS) {
  return ns.stock.getSymbols()
    .map(sym => {
      const [shares] = ns.stock.getPosition(sym)
      return {
        sym,
        shares,
        forecast: ns.stock.getForecast(sym)
      }
    })
    .filter(pos => pos.shares > 0)
}

function getMoney (ns: NS) {
  return ns.getServerMoneyAvailable('home')
}

function getBestLongStocks (ns: NS) {
  const money = getMoney(ns)
  if (money <= 0) return []

  return ns.stock.getSymbols()
    .map(sym => {
      const forecast = ns.stock.getForecast(sym)
      if (forecast <= 0.65) return null
      const [ownedShares] = ns.stock.getPosition(sym)
      const remainingShares = ns.stock.getMaxShares(sym) - ownedShares
      if (remainingShares <= 0) return null

      const maxBuyShares = getAffordableShares(ns, sym, remainingShares, money)
      if (maxBuyShares === 0) return null

      const buyPrice = ns.stock.getPurchaseCost(sym, maxBuyShares, 'Long')
      const volatility = ns.stock.getVolatility(sym)
      const perTickProfit = buyPrice * volatility
      const score = perTickProfit * forecast

      return {
        sym,
        forecast,
        volatility,
        maxBuyShares,
        buyPrice,
        perTickProfit,
        score,
      }
    })
    .filter((stock): stock is NonNullable<typeof stock> => stock !== null)
    .sort((a, b) => b.score - a.score)
}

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

function buyGoodStock (ns: NS) {
  const [bestStock] = getBestLongStocks(ns)
  if (!bestStock || bestStock.maxBuyShares === 0) return

  ns.stock.buyStock(bestStock.sym, bestStock.maxBuyShares)
}

function sellBadStock (ns: NS) {
  const positions = getPositions(ns)

  for (const pos of positions) {
    if (pos.forecast < .5) {
      ns.stock.sellStock(pos.sym, pos.shares)
    }
  }
}

export async function main(ns: NS) {
  ns.clearLog()
  ns.disableLog('getServerMoneyAvailable')

  while (true) {
    sellBadStock(ns)
    // buyGoodStock(ns)

    await ns.stock.nextUpdate()
  }
}
