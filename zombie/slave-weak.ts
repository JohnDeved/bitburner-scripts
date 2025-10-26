const FEEDBACK_PORT = 20

async function emitFeedback(ns: NS, data: Record<string, unknown>) {
  const payload = JSON.stringify(data)
  for (let attempt = 0; attempt < 3; attempt++) {
    if (ns.tryWritePort(FEEDBACK_PORT, payload)) return
    await ns.sleep(5)
  }
  ns.writePort(FEEDBACK_PORT, payload)
}

export async function main(ns: NS) {
  if (ns.args.length < 1) {
    console.log('missing args')
    return
  }

  const [target, intentMaybe] = ns.args
  if (typeof target !== 'string') {
    console.log('wrong param type')
    return
  }

  const intent = typeof intentMaybe === 'string' ? intentMaybe : undefined

  const start = Date.now()
  const result = await ns.weaken(target)
  const runtimeMs = Date.now() - start
  const threads = ns.getRunningScript()?.threads ?? 1

  await emitFeedback(ns, {
    kind: 'weak',
    target,
    amount: typeof result === 'number' ? result : Number(result) || 0,
    threads,
    runtimeMs,
    host: ns.getHostname(),
    timestamp: Date.now(),
    intent,
  })

  console.log('weak', target, result)
}
