import { deepScanServers } from '../code/lib'

function caesarCipher(text: string, shift: number) {
  const min = 'A'.charCodeAt(0)
  const max = 'Z'.charCodeAt(0) + 1
  const size = (max - min)
  const shiftNormal = ((shift % size) + size) % size

  return text.replace(/[A-Z]/g, char => {
    let c = char.charCodeAt(0)
    c -= shiftNormal
    if (c <= min) c = max - (min - c)
    return String.fromCharCode(c)
  })
}

function sqrtBigInt (int: bigint) {
    if (int < 0n) {
        throw 'square root of negative numbers is not supported'
    }

    if (int < 2n) {
        return int;
    }

    function newtonIteration(n: bigint, x0: bigint) {
        const x1 = ((n / x0) + x0) >> 1n;
        if (x0 === x1 || x0 === (x1 - 1n)) {
            return x0;
        }
        return newtonIteration(n, x1);
    }

    return newtonIteration(int, 1n);
}

export async function main(ns: NS) {
  const servers = deepScanServers(ns)
    // .filter(s => ensureAdmin(ns, s))
  
  
  const unsupportedTypes = new Set<string>()
  for (const server of servers) {
    const files = ns.ls(server.hostname)
      .filter(f => !f.endsWith('.ts'))
      .filter(f => !ns.fileExists(f))

    const downloadable = files.filter(f => !f.endsWith('.cct'))
    if (downloadable.length) {
      ns.scp(downloadable, "home", server.hostname)
      ns.tprint(`downloaded ${downloadable}`)
    }

    const contractsFiles = files.filter(f => f.endsWith('.cct'))
    if (!contractsFiles.length) continue

    const contracts = contractsFiles
      .map(contractFile => ns.codingcontract.getContract(contractFile, server.hostname))
    
    const contractTypes = ns.codingcontract.getContractTypes()

    contracts.forEach(contract => {
      const ctype = contract.type as typeof contractTypes[number]
      if (ctype === 'Encryption I: Caesar Cipher') {
        const res = contract.submit(caesarCipher(...contract.data as [string, number]))
        if (res) ns.tprint(res)
        return 
      }

      if (ctype === 'Square Root') {
        const res = contract.submit(sqrtBigInt(contract.data as bigint).toString())
        if (res) ns.tprint(res)
        return
      }

      unsupportedTypes.add(contract.type)
    })
  }
  
  console.log(unsupportedTypes)
}