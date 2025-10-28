export async function main(ns: NS) {
  const locations = ns.infiltration.getPossibleLocations()

  for (const _location of locations) {
    const infiltration = ns.infiltration.getInfiltration(_location.name)
    // infiltration
  }

  ns.
}