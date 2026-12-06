import { existsSync } from "node:fs";

async function main() {
  try {
    const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
    if (!Number.isFinite(major) || major < 22) {
      return;
    }
    const entry = new URL("../dist/skills/postinstall.js", import.meta.url);
    if (!existsSync(entry)) {
      return;
    }
    const mod = await import(entry.href);
    if (typeof mod.runPostinstall === "function") {
      await mod.runPostinstall();
    }
  } catch {
    // Postinstall must never fail installation or emit uncaught errors.
  }
}

await main();
