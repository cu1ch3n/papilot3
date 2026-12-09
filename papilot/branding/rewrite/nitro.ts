/** Nitro's `bundler.plugins` entry: the Rolldown brand plugins in Papilot builds, none otherwise. */
import { papilotBrandPack } from "./plugin.ts";

export default function papilotBrandNitro() {
  return papilotBrandPack();
}
