import {
  deepScan
} from 'code/lib'

const SCRIPT_NAMES = ['zombie/slave-hack.ts', 'zombie/slave-grow.ts', 'zombie/slave-weak.ts'] as const

export async function main(ns: NS) {
  // const servers = deepScanServers(ns)
  
  // for (const server of servers) {
  //   ns.killall(server.hostname)
  // }

  for (const server of ['home', ...deepScan(ns)]) {
    SCRIPT_NAMES.forEach(script => ns.scriptKill(script, server))
  }
}