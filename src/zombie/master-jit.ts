import {
  type SlaveArgsArray,
  getTopTargets,
  findAvailableSlaveServer,
  launchSlave,
  SlaveFiles,
  findAllSlaveServers,
} from '../code/lib'

const TIME_SLOT_MS = 1000

type intents = 'weaken1' | 'grow' | 'weaken2' | 'hack'

function getDurationTime(ns: NS, target: string, intent: intents) {
  const durationMap = {
    weaken1: () => ns.getWeakenTime(target),
    weaken2: () => ns.getWeakenTime(target),
    grow: () => ns.getGrowTime(target),
    hack: () => ns.getHackTime(target),
  }
  return durationMap[intent]?.() ?? 0
}

const cache: Record<
  string,
  {
    isOptimalSec: boolean
    isOptimalMoney: boolean
  }
> = {}

function getThreadRecommendation(ns: NS, targetHost: string, intent: intents) {
  const target = ns.getServer(targetHost)
  if (!cache[targetHost]) {
    cache[targetHost] = { isOptimalSec: false, isOptimalMoney: false }
  }

  if (intent === 'weaken1') {
    if (!cache[targetHost].isOptimalSec) {
      cache[targetHost].isOptimalSec = true
      return Math.max(
        1,
        Math.ceil((target.hackDifficulty! - target.minDifficulty!) / ns.weakenAnalyze(1))
      )
    }
    const hackThreads = ns.hackAnalyzeThreads(targetHost, target.moneyMax! * 0.5)
    return Math.max(1, Math.ceil(ns.hackAnalyzeSecurity(hackThreads) / ns.weakenAnalyze(1)))
  }

  if (intent === 'grow') {
    if (!cache[targetHost].isOptimalMoney) {
      cache[targetHost].isOptimalMoney = true
      return Math.max(
        1,
        Math.ceil(
          ns.growthAnalyze(targetHost, target.moneyMax! / Math.max(1, target.moneyAvailable!))
        )
      )
    }
    return Math.max(1, Math.ceil(ns.growthAnalyze(targetHost, 2)))
  }

  if (intent === 'weaken2') {
    const growThreads = ns.growthAnalyze(targetHost, 2)
    return Math.max(1, Math.ceil(ns.growthAnalyzeSecurity(growThreads) / ns.weakenAnalyze(1)))
  }

  if (intent === 'hack') {
    return Math.max(1, Math.ceil(ns.hackAnalyzeThreads(targetHost, target.moneyMax! * 0.5)))
  }

  return 1
}

function getFinishTime(ns: NS, target: string, intent: intents) {
  return Date.now() + getDurationTime(ns, target, intent)
}

function getScriptByIntent(intent: intents) {
  const scriptMap = {
    weaken1: SlaveFiles.Weak,
    weaken2: SlaveFiles.Weak,
    grow: SlaveFiles.Grow,
    hack: SlaveFiles.Hack,
  }
  return scriptMap[intent] ?? ''
}

function launchJITAttack(ns: NS, target: string, intent: intents) {
  const finishTime = getFinishTime(ns, target, intent)
  const script = getScriptByIntent(intent)
  const host = findAvailableSlaveServer(ns, ns.getScriptRam(script))
  if (!host) {
    console.warn(`No available slave to launch JIT ${intent} on ${target}`)
    return
  }
  const threads = getThreadRecommendation(ns, target, intent)
  launchSlave(ns, script, host.hostname, threads, target, false, intent, finishTime)
}

function getAllRunningJITTasksData(ns: NS) {
  const scripts = Object.values(SlaveFiles)
  const slaves = findAllSlaveServers(ns)

  return slaves.flatMap(slave =>
    ns
      .ps(slave.hostname)
      .filter(process => {
        if (!scripts.includes(process.filename)) return false
        const [, , intent, finishTime] = process.args as SlaveArgsArray
        return typeof intent === 'string' && typeof finishTime === 'number'
      })
      .map(process => {
        const [target, , intent, finishTime] = process.args as SlaveArgsArray
        return { target, finishTime: finishTime as number, intent: intent as intents }
      })
  )
}

function getTargetRunningJITTasks(ns: NS, target: string) {
  const tasks = getAllRunningJITTasksData(ns)
  return tasks.filter(task => task.target === target)
}

function hasTargetRunningJITTasks(ns: NS, target: string) {
  return getTargetRunningJITTasks(ns, target).length > 0
}

function getUnfilledTimeSlots(ns: NS, target: string) {
  const tasks = getTargetRunningJITTasks(ns, target)
  const unfilledTimeSlots: { before: number; intent: intents }[] = []

  tasks.sort((a, b) => a.finishTime - b.finishTime)

  for (const task of tasks) {
    if (task.intent !== 'weaken1') continue

    const sequenceTasks = [
      { offset: TIME_SLOT_MS, intent: 'grow' as intents },
      { offset: TIME_SLOT_MS * 2, intent: 'weaken2' as intents },
      { offset: TIME_SLOT_MS * 3, intent: 'hack' as intents },
    ]

    for (const { offset, intent } of sequenceTasks) {
      const expectedFinish = task.finishTime + offset
      const hasTask = tasks.some(
        t => t.intent === intent && Math.abs(t.finishTime - expectedFinish) <= TIME_SLOT_MS
      )

      if (!hasTask) {
        unfilledTimeSlots.push({ before: expectedFinish, intent })
      }
    }
  }

  return unfilledTimeSlots
}

function getLastFinishTime(ns: NS, target: string, intent: intents) {
  const finishTimes = getTargetRunningJITTasks(ns, target)
    .filter(task => task.intent === intent)
    .map(t => t.finishTime)

  return finishTimes.length > 0 ? Math.max(...finishTimes) : 0
}

function getNextLaunchTime(ns: NS, target: string, intent: intents) {
  const lastFinishTime = getLastFinishTime(ns, target, intent)
  if (lastFinishTime === 0) return Date.now()

  const taskDuration = getDurationTime(ns, target, intent)
  return lastFinishTime + TIME_SLOT_MS * 4 - taskDuration
}

function canLaunchJITTask(ns: NS, target: string, intent: intents) {
  return (
    !hasTargetRunningJITTasks(ns, target) || Date.now() >= getNextLaunchTime(ns, target, intent)
  )
}

function scheduleJITTasks(ns: NS, target = 'n00dles') {
  if (canLaunchJITTask(ns, target, 'weaken1')) {
    launchJITAttack(ns, target, 'weaken1')
  }

  const unfilledTimeSlots = getUnfilledTimeSlots(ns, target)
  const now = Date.now()

  for (const slot of unfilledTimeSlots) {
    const taskDuration = getDurationTime(ns, target, slot.intent)
    const requiredLaunchTime = slot.before - taskDuration

    if (now > requiredLaunchTime + TIME_SLOT_MS) {
      console.warn(
        `Skipping JIT ${slot.intent} on ${target}, launch window has passed by`,
        now - (requiredLaunchTime + TIME_SLOT_MS)
      )
      continue
    }

    if (now < requiredLaunchTime - TIME_SLOT_MS) continue

    launchJITAttack(ns, target, slot.intent)
  }
}

export async function main(ns: NS) {
  ns.ui.openTail()

  while (true) {
    getTopTargets(ns).forEach(server => scheduleJITTasks(ns, server))
    await ns.sleep(TIME_SLOT_MS / 2)
  }
}
