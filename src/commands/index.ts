import type { CommandSpec } from "../context.js";
import { authCommands } from "./auth.js";
import { exportCommand } from "./export.js";
import { infoCommands } from "./info.js";
import { runCommands } from "./runs.js";
import { scenarioCommands } from "./scenarios.js";
import { screenCommands } from "./screens.js";
import { skillCommand } from "./skill.js";
import { updateCommand } from "./update.js";

/** Every command in the order help lists them. A new command module adds its list here. */
export function buildRegistry(): readonly CommandSpec[] {
  return [
    ...authCommands,
    ...infoCommands,
    ...scenarioCommands,
    screenCommands,
    ...runCommands,
    exportCommand,
    updateCommand,
    skillCommand,
  ];
}
