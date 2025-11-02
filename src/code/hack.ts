import {
  deepScan,
  ensureHackingCheap,
  sortBestHackingServersCheap,
} from './lib'

export async function runScript(ns: NS) {
  const hosts = sortBestHackingServersCheap(ns, deepScan(ns))

  for (const host of hosts) {
    const hackRes = await ensureHackingCheap(ns, host)

    if (hackRes) {
      console.log("hacked", host, hackRes)
      break
    }
  }
}

export async function main(ns: NS) {
  while (true) {
    await runScript(ns)
    await ns.sleep(100)
  }
}