import { type SlaveArgsArray, launchSlave, SlaveFiles, findAllSlaveServers } from '../code/lib'

const TIME_SLOT_MS = 100

type intents = 'weaken1' | 'grow' | 'weaken2' | 'hack'

interface JITTask {
  target: string
  intent: intents
  finishTime: number
}

function getDurationTime(ns: NS, target: string, intent: intents) {
  if (intent === 'weaken1' || intent === 'weaken2') {
    return ns.getWeakenTime(target)
  }

  if (intent === 'grow') {
    return ns.getGrowTime(target)
  }

  if (intent === 'hack') {
    return ns.getHackTime(target)
  }

  return 0
}

function getFinishTime(ns: NS, target: string, intent: intents) {
  return Date.now() + getDurationTime(ns, target, intent)
}

function getScriptByIntent(intent: intents) {
  if (intent === 'weaken1' || intent === 'weaken2') {
    return SlaveFiles.Weak
  }

  if (intent === 'grow') {
    return SlaveFiles.Grow
  }

  if (intent === 'hack') {
    return SlaveFiles.Hack
  }

  return ''
}

function launchJITAttack(ns: NS, target: string, intent: intents) {
  let finishTime = getFinishTime(ns, target, intent)
  let script = getScriptByIntent(intent)

  // console.log(
  //   `Launching JIT ${intent} on ${target}, finishing at ${new Date(finishTime).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 })}`
  // )
  launchSlave(ns, script, 'home', 1, target, false, intent, finishTime)
}

function getAllRunningJITTasksData(ns: NS) {
  const scripts = Object.values(SlaveFiles)
  const slaves = findAllSlaveServers(ns)
  const tasks: JITTask[] = []

  for (const slave of slaves) {
    for (const process of ns.ps(slave.hostname)) {
      if (!scripts.includes(process.filename)) continue

      const [target, , intent, finishTime] = process.args as SlaveArgsArray
      if (typeof intent !== 'string' || typeof finishTime !== 'number') continue

      tasks.push({ target, finishTime, intent: intent as intents })
    }
  }

  return tasks
}

function getTargetRunningJITTasks(ns: NS, target: string) {
  const tasks = getAllRunningJITTasksData(ns)
  return tasks.filter(task => task.target === target)
}

function hasTargetRunningJITTasks(ns: NS, target: string) {
  const tasks = getAllRunningJITTasksData(ns)
  return tasks.some(task => task.target === target)
}

function getNextFinishingJITTasks(ns: NS) {
  const tasks = getAllRunningJITTasksData(ns)
  const taskMap = new Map<string, JITTask>()
  for (const task of tasks) {
    if (!taskMap.has(task.target)) {
      taskMap.set(task.target, task)
    }

    const existing = taskMap.get(task.target)!

    if (task.finishTime < existing.finishTime) {
      taskMap.set(task.target, task)
    }
  }

  return [...taskMap.values()]
}

function getUnfilledTimeSlots(ns: NS, target: string) {
  const tasks = getTargetRunningJITTasks(ns, target)
  const unfilledTimeSlots: { before: number; intent: intents; target: string }[] = []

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
        unfilledTimeSlots.push({ before: expectedFinish, intent, target })
      }
    }
  }

  return unfilledTimeSlots
}

function getLastFinishTime(ns: NS, target: string, intent: intents) {
  const tasks = getTargetRunningJITTasks(ns, target)
  const filteredTasks = tasks.filter(task => task.intent === intent)
  if (filteredTasks.length === 0) {
    return 0
  }

  return Math.max(...filteredTasks.map(t => t.finishTime))
}

function getNextLaunchTime(ns: NS, target: string, intent: intents) {
  const lastFinishTime = getLastFinishTime(ns, target, intent)
  if (lastFinishTime === 0) {
    return Date.now()
  }

  const taskDuration = getDurationTime(ns, target, intent)
  // should launch after all time slots have passed for this intent
  return lastFinishTime + TIME_SLOT_MS * 4 - taskDuration
}

function canLaunchJITTask(ns: NS, target: string, intent: intents) {
  if (!hasTargetRunningJITTasks(ns, target)) return true

  const nextLaunchTime = getNextLaunchTime(ns, target, intent)
  return Date.now() >= nextLaunchTime
}

function scheduleJITTasks(ns: NS) {
  if (canLaunchJITTask(ns, 'n00dles', 'weaken1')) {
    // console.log('Scheduling next JIT weaken1 attack on n00dles')
    launchJITAttack(ns, 'n00dles', 'weaken1')
  }

  const unfilledTimeSlots = getUnfilledTimeSlots(ns, 'n00dles')
  for (const slot of unfilledTimeSlots) {
    // Calculate how long this task will take to complete
    let taskDuration = getDurationTime(ns, slot.target, slot.intent)

    // Calculate when we need to launch to finish by slot.before
    const now = Date.now()
    const requiredLaunchTime = slot.before - taskDuration

    // skip if launch window has passed
    if (now > requiredLaunchTime + TIME_SLOT_MS) {
      console.warn(`Skipping JIT ${slot.intent} on ${slot.target}, launch window has passed`)
      continue
    }

    // skip if it is too early to launch yet
    if (now < requiredLaunchTime - TIME_SLOT_MS) {
      // console.log(`Too early to launch JIT ${slot.intent} on n00dles, waiting for closer to launch window`) --- IGNORE ---
      continue
    }

    launchJITAttack(ns, slot.target, slot.intent)
  }
}

export async function main(ns: NS) {
  ns.ui.openTail()

  while (true) {
    scheduleJITTasks(ns)
    await ns.sleep(TIME_SLOT_MS / 2)
  }
}
