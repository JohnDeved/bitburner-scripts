const TIME_SLOT_MS = 5

function scheduleJITTasks(ns: NS) {

}

export async function main (ns: NS) {
  ns.tprint('Master JIT is deprecated. Use Master Juggle instead.')

  while (true) {
    scheduleJITTasks(ns)
    await ns.sleep(TIME_SLOT_MS)
  }
}