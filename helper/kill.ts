import {
  deepScanServers,
} from 'code/lib'

export async function main(ns: NS) {
  const servers = deepScanServers(ns)
  
  for (const server of servers) {
    ns.killall(server.hostname)
  }
}