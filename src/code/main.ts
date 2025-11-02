import { runScript as runHack } from './hack'
import { runScript as runWorm } from './worm'
import { runScript as runOpen } from './open'

export async function main(ns: NS) {
  while (true) {
    await runOpen(ns)
    await runWorm(ns)
    // await runHack(ns)


    await ns.sleep(1000)
  }
}