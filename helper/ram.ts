import type { NS } from "../NetscriptDefinitions";
import { deepScan } from "../code/lib";

export async function main(ns: NS) {
  const home = "home";
  const purchased = new Set(ns.getPurchasedServers());
  const discovered = new Set([home, ...deepScan(ns)]);
  const network = [...discovered].filter((host) => host !== home && !purchased.has(host));

  const categories = [
    { name: "Home", hosts: [home] },
    { name: "Purchased", hosts: purchased },
    { name: "Network", hosts: network },
  ] as const;

  const summaries = categories.map(({ name, hosts }) => {
    const summary = summarize(ns, hosts);
    return { label: labelWithCount(name, summary.count), summary };
  });

  const total = summaries.reduce(
    (acc, { summary }) => combine(acc, summary),
    { max: 0, used: 0, free: 0, count: 0 },
  );

  ns.tprint("=== RAM Overview ===");
  for (const { label, summary } of summaries) ns.tprint(formatLine(ns, label, summary));
  ns.tprint("--------------------");
  ns.tprint(formatLine(ns, labelWithCount("Total", total.count), total));
}

interface CategorySummary {
  max: number;
  used: number;
  free: number;
  count: number;
}

function summarize(ns: NS, hosts: Iterable<string>): CategorySummary {
  let max = 0;
  let used = 0;
  let count = 0;

  for (const host of hosts) {
    const hostMax = ns.getServerMaxRam(host);
    max += hostMax;
    used += Math.min(ns.getServerUsedRam(host), hostMax);
    count += 1;
  }

  return { max, used, free: Math.max(0, max - used), count };
}

function combine(a: CategorySummary, b: CategorySummary): CategorySummary {
  const max = a.max + b.max;
  const used = a.used + b.used;
  return { max, used, free: Math.max(0, max - used), count: a.count + b.count };
}

function labelWithCount(name: string, count: number) {
  return `${name} (${count})`;
}

function formatLine(ns: NS, label: string, summary: CategorySummary) {
  const usedPercent = summary.max > 0 ? `${((summary.used / summary.max) * 100).toFixed(1)}%` : "—";
  return `${label.padEnd(18)} max ${formatRam(ns, summary.max).padStart(9)}  |  used ${formatRam(ns, summary.used).padStart(9)}  (${usedPercent})  |  free ${formatRam(ns, summary.free).padStart(9)}`;
}

function formatRam(ns: NS, value: number) {
  return ns.formatRam(value);
}
