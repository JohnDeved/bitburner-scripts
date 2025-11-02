import {
  deepScanServers,
  ensureScript,
  sortBestRamServers
} from './lib'

export async function runScript(ns: NS) {
  const servers = deepScanServers(ns)
  const bestRamServers = sortBestRamServers(ns, servers)

  for (const server of bestRamServers) {
    ensureScript(ns, server)
  }
}

export async function main(ns: NS) {
  while (true) {
    await runScript(ns)
    await ns.sleep(100)
  }
}