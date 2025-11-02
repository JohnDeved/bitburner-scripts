const SCRIPT_NAMES = [
  'zombie/slave-hack.ts',
  'zombie/slave-grow.ts',
  'zombie/slave-weak.ts',
] as const
type ScriptName = (typeof SCRIPT_NAMES)[number]

function getNeededThreads(ns: NS, server: Server) {
  server = ns.getServer(server.hostname)
  return {
    hack: Math.max(1, Math.ceil(ns.hackAnalyzeThreads(server.hostname, server.moneyMax!))),
    grow: Math.max(
      1,
      Math.ceil(ns.formulas.hacking.growThreads(server, ns.getPlayer(), server.moneyMax!))
    ),
    weak: Math.max(1, Math.ceil(server.hackDifficulty! / ns.weakenAnalyze(1))),
  }
}

function getNeedeRam(ns: NS, neededThreads: ReturnType<typeof getNeededThreads>) {
  let ram = 0
  for (const [kind, threads] of Object.entries(neededThreads)) {
    const script = SCRIPT_NAMES.find(s => s.includes(kind))
    if (!script) continue
    ram += ns.getScriptRam(script, 'home') * threads
  }
  return ram
}

function printStats(ns: NS) {
  ns.clearLog()

  const {
    onlineMoneyMade = 0,
    onlineExpGained = 0,
    onlineRunningTime = 0,
  } = ns.getRunningScript() ?? {}

  ns.print(`\$${ns.formatNumber(onlineMoneyMade)}`)
  ns.print(`\$${ns.formatNumber(onlineMoneyMade / onlineRunningTime)} / s`)
  ns.print(`${ns.formatNumber(onlineExpGained / onlineRunningTime)} xp / s`)
}

export async function main(ns: NS) {
  ns.clearLog()
  ns.disableLog('ALL')
  ns.ui.openTail()
  const srv = ns.getServer('n00dles')

  // Hack should finish when security is minimum and money is maximum.
  // Grow should finish when security is minimum and money is minimum.
  // Weaken should finish when security is not at a minimum

  let neededThreads = getNeededThreads(ns, srv)
  function buildSchedule() {
    // console.log(neededThreads)
    // console.log('ram:', ns.formatRam(getNeedeRam(ns, neededThreads)))

    // const [hackTime, growthTime, weakenTime] = [
    //   ns.getHackTime(srv.hostname), // allways smalles
    //   ns.getGrowTime(srv.hostname), // allways mid
    //   ns.getWeakenTime(srv.hostname), // allways last
    // ]

    const shedule: [ScriptName, threads: number][] = [
      ['zombie/slave-weak.ts', neededThreads.weak],
      ['zombie/slave-hack.ts', neededThreads.hack],
      ['zombie/slave-grow.ts', neededThreads.grow],
    ]

    return shedule
  }

  let time = Date.now()
  while (true) {
    await ns.sleep(1)
    for (let i = 0; i < 10; i++) {
      for (let [script, threads] of buildSchedule()) {
        if (threads <= 0) threads = 1

        const last = ns.getRecentScripts()[0].filename

        const needed = getNeededThreads(ns, srv)
        if (last.includes('weak')) {
          if (needed.hack > 1) {
            // console.log('weak -> hack threads', needed.hack)
            neededThreads.hack = needed.hack
          }
        }
        if (last.includes('hack')) {
          if (needed.grow > 1) {
            // console.log('hack -> grow threads', needed.grow)
            neededThreads.grow = needed.grow
          }
        }
        if (last.includes('grow')) {
          if (needed.weak > 1) {
            // console.log('grow -> weak threads', needed.weak)
            neededThreads.weak = needed.weak
          }
        }

        ns.exec(script, 'home', threads, srv.hostname)
      }

      if (time + 1000 < Date.now()) {
        time = Date.now()
        printStats(ns)
      }
    }
  }
}
