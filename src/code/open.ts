import {
  deepScanServers,
} from './lib'

export function runScript (ns: NS) {
  const servers = deepScanServers(ns)

  for (const server of servers) {
    if (!server.sshPortOpen) {
      ns.brutessh(server.hostname)
      console.log('opened ssh port', server.hostname)
    }
  }

}