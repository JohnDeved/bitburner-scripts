type NS = import('../NetscriptDefinitions').NS

type ReactStateAction<T> = T | ((prev: T) => T)

type ReactLike = {
  useState<T>(init: T | (() => T)): [T, (value: ReactStateAction<T>) => void]
  useEffect(effect: () => void | (() => void), deps?: unknown[]): void
  createElement: (...args: unknown[]) => unknown
}

declare const React: ReactLike

const UPDATE_INTERVAL = 1000
const TEN_SECONDS_MS = 10_000
const TEN_MINUTES_MS = 10 * 60 * 1000
const HISTORY_WINDOW_MS = TEN_MINUTES_MS + TEN_SECONDS_MS

type Portfolio = ReturnType<typeof computePortfolio>
type Snapshot = {
  timestamp: number
  portfolio: Portfolio
}

function computePortfolio(ns: NS) {
  const cash = ns.getServerMoneyAvailable('home')
  const stock = ns.stock as {
    hasTIXAPIAccess?: () => boolean
    hasTixApiAccess?: () => boolean
    getSymbols: () => string[]
    getPosition: (sym: string) => [number, number, number, number]
    getSaleGain: (sym: string, shares: number, positionType: string) => number
  }

  const hasAccess = stock.hasTIXAPIAccess?.() ?? stock.hasTixApiAccess?.() ?? false
  if (!hasAccess) return { cash, stockValue: 0, total: cash }

  const stockValue = stock.getSymbols().reduce((sum, sym) => {
    const [shares] = stock.getPosition(sym)
    return shares ? sum + stock.getSaleGain(sym, shares, 'Long') : sum
  }, 0)

  return { cash, stockValue, total: cash + stockValue }
}

const formatCurrency = (value: number) =>
  value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    notation: 'compact',
    minimumFractionDigits: 2,
  })

type TrendDescriptor = {
  text: string
  color: string
}

const describeTrend = (current: number, baseline?: number): TrendDescriptor => {
  if (baseline === undefined) return { text: '(n/a)', color: '#aaa' }
  const denom = Math.abs(baseline)
  if (denom < 1e-6) {
    return Math.abs(current) < 1e-6
      ? { text: '(+0.00%)', color: 'white' }
      : { text: '(n/a)', color: '#aaa' }
  }

  const percent = ((current - baseline) / baseline) * 100
  let rounded = Number(percent.toFixed(2))
  if (Object.is(rounded, -0)) rounded = 0
  const percentText = rounded.toFixed(2)
  const sign = rounded > 0 ? '+' : rounded < 0 ? '' : '+'
  const color = rounded > 0 ? 'lime' : rounded < 0 ? '#ff6b6b' : 'white'
  return { text: `(${sign}${percentText}%)`, color }
}

const findBaseline = (
  snapshots: Snapshot[],
  currentTimestamp: number,
  offsetMs: number,
): Portfolio | undefined => {
  if (!snapshots.length) return undefined
  const targetTimestamp = currentTimestamp - offsetMs

  for (let i = snapshots.length - 1; i >= 0; i -= 1) {
    const snapshot = snapshots[i]
    if (snapshot.timestamp <= targetTimestamp) return snapshot.portfolio
  }

  // Fallback so the UI can still show a trend before enough history accrues.
  return snapshots[0]?.portfolio
}

function Networth({ ns }: { ns: NS }) {
  const [snapshots, setSnapshots] = React.useState<Snapshot[]>(() => {
    const initial = { timestamp: Date.now(), portfolio: computePortfolio(ns) }
    return [initial]
  })

  React.useEffect(() => {
    const update = () => {
      const nextPortfolio = computePortfolio(ns)
      const now = Date.now()
      setSnapshots((prev) => {
        const cutoff = now - HISTORY_WINDOW_MS
        const next = prev.filter(({ timestamp }) => timestamp >= cutoff)
        next.push({ timestamp: now, portfolio: nextPortfolio })
        return next
      })
    }

    update()
    const interval = setInterval(update, UPDATE_INTERVAL)
    return () => clearInterval(interval)
  }, [ns])

  const currentSnapshot = snapshots[snapshots.length - 1]
  const currentPortfolio = currentSnapshot?.portfolio ?? snapshots[0]?.portfolio ?? computePortfolio(ns)

  let tenMinuteBaselinePortfolio: Portfolio | undefined
  let tenSecondBaselinePortfolio: Portfolio | undefined
  if (currentSnapshot && snapshots.length) {
    tenSecondBaselinePortfolio = findBaseline(snapshots, currentSnapshot.timestamp, TEN_SECONDS_MS)
    tenMinuteBaselinePortfolio = findBaseline(snapshots, currentSnapshot.timestamp, TEN_MINUTES_MS)
  }

  if (!tenSecondBaselinePortfolio) tenSecondBaselinePortfolio = snapshots[0]?.portfolio
  if (!tenMinuteBaselinePortfolio) tenMinuteBaselinePortfolio = snapshots[0]?.portfolio

  const renderRow = (
    label: string,
    value: number,
    trends: { label: string; descriptor: TrendDescriptor }[],
    labelColor: string,
    style?: { [key: string]: string | number },
  ) => {
  const trendColumns = Array.from({ length: trends.length }, () => 'max-content')
  const gridTemplateColumns = ['12ch', '14ch', ...trendColumns].join(' ')
    return (
      <div
        style={{
          display: 'grid',
          gridTemplateColumns,
          columnGap: '0.75ch',
          alignItems: 'baseline',
          ...style,
        }}
      >
        <span
          style={{
            color: labelColor,
            display: 'inline-block',
            textAlign: 'left',
          }}
        >
          {label}:
        </span>
        <span
          style={{
            color: labelColor,
            textDecoration: 'underline',
            display: 'inline-block',
            textAlign: 'right',
          }}
        >
          {formatCurrency(value)}
        </span>
        {trends.map(({ label: trendLabel, descriptor }) => (
          <span
            key={trendLabel}
            style={{ display: 'inline-flex', alignItems: 'baseline', gap: '0.5ch' }}
          >
            <span style={{ color: 'white' }}>{trendLabel}:</span>
            <span style={{ color: descriptor.color }}>{descriptor.text}</span>
          </span>
        ))}
      </div>
    )
  }

  return (
    <div style={{ fontFamily: 'monospace' }}>
      {renderRow('Cash', currentPortfolio.cash, [
        { label: '10s', descriptor: describeTrend(currentPortfolio.cash, tenSecondBaselinePortfolio?.cash) },
        { label: '10m', descriptor: describeTrend(currentPortfolio.cash, tenMinuteBaselinePortfolio?.cash) },
      ], 'white')}
      {renderRow('Stocks', currentPortfolio.stockValue, [
        { label: '10s', descriptor: describeTrend(currentPortfolio.stockValue, tenSecondBaselinePortfolio?.stockValue) },
        { label: '10m', descriptor: describeTrend(currentPortfolio.stockValue, tenMinuteBaselinePortfolio?.stockValue) },
      ], 'white')}
      {renderRow(
        'Total Net Worth',
        currentPortfolio.total,
        [
          { label: '10s', descriptor: describeTrend(currentPortfolio.total, tenSecondBaselinePortfolio?.total) },
          { label: '10m', descriptor: describeTrend(currentPortfolio.total, tenMinuteBaselinePortfolio?.total) },
        ],
        'yellow',
      )}
    </div>
  )
}

export async function main(ns: NS) {
  ns.disableLog('ALL')
  ns.ui.openTail()
  ns.printRaw(<Networth ns={ns} />)

  while (true) {
    await ns.asleep(UPDATE_INTERVAL)
  }
}