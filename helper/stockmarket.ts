const COMMISSION_PER_ORDER = 100_000
const COMMISSION_ROUND_TRIP = COMMISSION_PER_ORDER * 2

type Config = {
  /** Minimum forecast to consider opening or adding to a long position. */
  buyForecast: number
  /** Forecast at or below which we close an existing long position. */
  sellForecast: number
  /** Reject symbols whose volatility is below this level. */
  minVolatility: number
  /** Keep this fraction of total cash as reserve. */
  reserveFraction: number
  /** Minimum reserve to hold even if fraction would be small. */
  minReserve: number
  /** Minimum number of shares per *new* trade to justify fees. */
  minShares: number
  /** Cap how many simultaneous longs we manage. */
  maxPositions: number
  /** Limit per-position exposure to this fraction of total cash. */
  maxPositionFraction: number
  /** Minimum per-position cap so we can still trade when bankroll is tiny. */
  minPositionValue: number
  /** Symbols to avoid because our other scripts push their forecasts around. */
  blockedSymbols: string[]
}

const CONFIG: Config = {
  buyForecast: 0.6,
  sellForecast: 0.53,
  minVolatility: 0.02,
  reserveFraction: 0.15,
  minReserve: 1_000_000,
  minShares: 100,
  maxPositions: 6,
  maxPositionFraction: 0.2,
  minPositionValue: 1_000_000,
  blockedSymbols: []
}

const BLOCKLIST = new Set(CONFIG.blockedSymbols.map(sym => sym.toUpperCase()))
const COMPACT_CURRENCY_FMT = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  notation: 'compact',
  maximumFractionDigits: 2
})

type BookEntry = {
  shares: number
  cost: number
}

type CapitalSnapshot = {
  reserveTarget: number
  spendableCash: number
  maxPositionValue: number
}

const SCRIPT_START = Date.now()
const positionBook = new Map<string, BookEntry>()
let realizedProfit = 0
let lastMetricsTime = SCRIPT_START
let lastNetProfit = 0

type Signal = {
  sym: string
  forecast: number
  volatility: number
  ask: number
  bid: number
  score: number
  expectedEdgePerShare: number
  minSharesForEdge: number
}

function formatMoney(_: NS, value: number) {
  if (!isFinite(value)) return 'NaN'
  const abs = Math.abs(value)
  if (abs < 1_000) {
    const prefix = value < 0 ? '-$' : '$'
    return `${prefix}${abs.toFixed(2)}`
  }
  return COMPACT_CURRENCY_FMT.format(value)
}

function formatRate(ns: NS, value: number) {
  return `${formatMoney(ns, value)}/s`
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function log(ns: NS, ...parts: Array<string | number>) {
  ns.print(parts.map(String).join(' | '))
}

function positionStats(ns: NS) {
  const stock = ns.stock
  let unrealized = 0
  let exposure = 0
  for (const [sym, { shares, cost }] of positionBook) {
    if (shares <= 0) continue
    const exit = stock.getSaleGain(sym, shares, 'Long')
    exposure += exit
    unrealized += exit - cost
  }
  return { unrealized, exposure }
}

function ensureEntry(ns: NS, sym: string, shares: number): BookEntry | undefined {
  const stock = ns.stock
  if (shares <= 0) {
    positionBook.delete(sym)
    return undefined
  }
  const entry = positionBook.get(sym)
  if (!entry || entry.shares <= 0) {
    const seeded = { shares, cost: stock.getSaleGain(sym, shares, 'Long') }
    positionBook.set(sym, seeded)
    return seeded
  }
  if (entry.shares !== shares) {
    const avgCost = entry.cost / entry.shares
    entry.shares = shares
    entry.cost = avgCost * shares
  }
  return entry
}

function seedPositions(ns: NS, symbols: string[]) {
  const stock = ns.stock
  positionBook.clear()
  for (const sym of symbols) {
    const [shares] = stock.getPosition(sym)
    if (shares <= 0) continue
    const exit = stock.getSaleGain(sym, shares, 'Long')
    positionBook.set(sym, { shares, cost: exit })
  }
  realizedProfit = 0
  lastNetProfit = 0
  lastMetricsTime = SCRIPT_START
}

function logPerformance(ns: NS) {
  const { unrealized, exposure } = positionStats(ns)
  const net = realizedProfit + unrealized
  const now = Date.now()
  const elapsedSeconds = Math.max((now - SCRIPT_START) / 1000, 1e-6)
  const avgRate = net / elapsedSeconds
  const intervalSeconds = Math.max((now - lastMetricsTime) / 1000, 1e-6)
  const intervalRate = (net - lastNetProfit) / intervalSeconds
  const capital = capitalSnapshot(ns, CONFIG)

  log(
    ns,
    `[PnL] net ${formatMoney(ns, net)}`,
    `avg ${formatRate(ns, avgRate)}`,
    `recent ${formatRate(ns, intervalRate)}`,
    `realized ${formatMoney(ns, realizedProfit)}`,
    `unrealized ${formatMoney(ns, unrealized)}`,
    `exposure ${formatMoney(ns, exposure)}`,
    `reserve ${formatMoney(ns, capital.reserveTarget)}`,
    `cash ${formatMoney(ns, capital.spendableCash)}`
  )

  lastMetricsTime = now
  lastNetProfit = net
}

function capitalSnapshot(ns: NS, config: Config): CapitalSnapshot {
  const totalCash = ns.getServerMoneyAvailable('home')
  const reserveTarget = clamp(totalCash * config.reserveFraction, config.minReserve, totalCash)
  const spendableCash = Math.max(0, totalCash - reserveTarget)
  const maxPositionValue = clamp(
    totalCash * config.maxPositionFraction,
    config.minPositionValue,
    totalCash
  )
  return { reserveTarget, spendableCash, maxPositionValue }
}

function sellUnfavorableLongs(ns: NS, symbols: string[], config: Config) {
  const stock = ns.stock
  for (const sym of symbols) {
    const [shares, avgPrice] = stock.getPosition(sym)
    if (shares <= 0) continue

    const forecast = stock.getForecast(sym)
    const volatility = stock.getVolatility(sym)
    if (forecast > config.sellForecast && volatility >= config.minVolatility) continue

    const entry = ensureEntry(ns, sym, shares)
    if (!entry || entry.shares <= 0) continue
    const costPerShare = entry.cost / entry.shares
    const costPortion = Math.min(entry.cost, costPerShare * shares)

    const salePricePerShare = stock.sellStock(sym, shares)
    if (salePricePerShare <= 0) continue

    const actualProceeds = shares * salePricePerShare - COMMISSION_PER_ORDER
    const tradeProfit = actualProceeds - costPortion
    realizedProfit += tradeProfit

    entry.shares -= shares
    entry.cost = Math.max(0, entry.cost - costPortion)
    if (entry.shares <= 0 || entry.cost <= 1) positionBook.delete(sym)

    log(
      ns,
      `Sold ${shares.toLocaleString()} ${sym}`,
      `@ ${salePricePerShare.toFixed(2)}`,
      `cash ${formatMoney(ns, actualProceeds)}`,
      `profit ${formatMoney(ns, tradeProfit)}`,
      `forecast ${forecast.toFixed(3)}`,
      `vol ${volatility.toFixed(3)}`,
      `avg ${avgPrice.toFixed(2)}`,
      `cost/share ${costPerShare.toFixed(2)}`
    )
  }
}

function buildSignals(ns: NS, symbols: string[], config: Config): Signal[] {
  const stock = ns.stock
  const signals: Signal[] = []

  for (const sym of symbols) {
    if (BLOCKLIST.has(sym.toUpperCase())) continue

    const forecast = stock.getForecast(sym)
    if (forecast < config.buyForecast) continue

    const volatility = stock.getVolatility(sym)
    if (volatility < config.minVolatility) continue

    const ask = stock.getAskPrice(sym)
    const bid = stock.getBidPrice(sym)
    if (!isFinite(ask) || ask <= 0 || !isFinite(bid) || bid <= 0) continue

    const expectedEdgePerShare = Math.max(0, forecast - 0.5) * volatility * ask
    if (expectedEdgePerShare <= 0) continue

    const score = expectedEdgePerShare - Math.max(0, ask - bid)
    if (score <= 0) continue

    const minSharesForEdge = Math.ceil(COMMISSION_ROUND_TRIP / expectedEdgePerShare)

    signals.push({
      sym,
      forecast,
      volatility,
      ask,
      bid,
      score,
      expectedEdgePerShare,
      minSharesForEdge
    })
  }

  return signals
    .sort((a, b) => b.score - a.score)
    .slice(0, config.maxPositions)
}

function buyOrRebalance(ns: NS, signals: Signal[], capital: CapitalSnapshot, config: Config) {
  const stock = ns.stock
  let cash = capital.spendableCash
  const targetCap = capital.maxPositionValue

  for (let i = 0; i < signals.length && cash > 0; i++) {
    const signal = signals[i]
    const slotsLeft = Math.max(signals.length - i, 1)

    const [longShares] = stock.getPosition(signal.sym)
    const freeShares = stock.getMaxShares(signal.sym) - longShares
    if (freeShares <= 0) continue

    const currentValue = longShares * signal.ask
    const maxAdditionalValue = Math.max(0, targetCap - currentValue)
    if (maxAdditionalValue < signal.ask) continue

    const budget = Math.min(maxAdditionalValue, cash / slotsLeft)
    let sharesToBuy = Math.min(freeShares, Math.floor(budget / signal.ask))
    if (sharesToBuy <= 0) continue

    const minBatch = longShares > 0 ? 1 : Math.max(config.minShares, signal.minSharesForEdge)
    if (sharesToBuy < minBatch) continue

    let cost = NaN
    for (; sharesToBuy >= minBatch; sharesToBuy--) {
      cost = stock.getPurchaseCost(signal.sym, sharesToBuy, 'Long')
      if (isFinite(cost) && cost > 0 && cost <= cash) break
    }
    if (sharesToBuy < minBatch || !isFinite(cost) || cost <= 0 || cost > cash) continue

    const fillPrice = stock.buyStock(signal.sym, sharesToBuy)
    if (fillPrice <= 0) continue

    const actualCost = sharesToBuy * fillPrice + COMMISSION_PER_ORDER
    cash = Math.max(0, cash - actualCost)

    const entry = positionBook.get(signal.sym) ?? { shares: 0, cost: 0 }
    entry.shares += sharesToBuy
    entry.cost += actualCost
    positionBook.set(signal.sym, entry)

    log(
      ns,
      `Bought ${sharesToBuy.toLocaleString()} ${signal.sym} @ ${fillPrice.toFixed(2)}`,
      `forecast ${signal.forecast.toFixed(3)}`,
      `vol ${signal.volatility.toFixed(3)}`,
      `edge/share ${signal.expectedEdgePerShare.toFixed(2)}`,
      `cost ${formatMoney(ns, actualCost)}`,
      `pos ${entry.shares.toLocaleString()}`
    )
  }
}

export async function main(ns: NS) {
  const symbols = ns.stock.getSymbols()
  seedPositions(ns, symbols)
  for (const fn of ['sleep', 'stock.nextUpdate']) ns.disableLog(fn)

  while (true) {
    sellUnfavorableLongs(ns, symbols, CONFIG)

    const signals = buildSignals(ns, symbols, CONFIG)
    if (signals.length) {
      const capital = capitalSnapshot(ns, CONFIG)
      if (capital.spendableCash) {
        buyOrRebalance(ns, signals, capital, CONFIG)
      }
    }

    logPerformance(ns)

    await ns.stock.nextUpdate()
  }
}
