import type * as bitburner from "./NetscriptDefinitions.d.ts";

declare global {
  type NS = bitburner.NS
  type Server = bitburner.Server
}

export {}