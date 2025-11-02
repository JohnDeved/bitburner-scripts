import { deepScanServers } from '../code/lib'

export async function main(ns: NS) {
  const servers = deepScanServers(ns)
  const stockDatas = ns.stock.getSymbols()
    .map(sym => ({sym, org: ns.stock.getOrganization(sym)}))
    .map(stockData => {
      console.log(stockData.org)
      const server = servers.find(s => s.organizationName === stockData.org)
      return {
        ...stockData,
        backdoored: server?.backdoorInstalled,
        admin: server?.hasAdminRights
      }
    })

  console.log(stockDatas)
}