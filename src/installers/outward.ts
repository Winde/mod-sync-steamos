import fs from "node:fs";
import path from "node:path";
import { safeJoin, walkFiles } from "../util";
import * as overlay from "./overlay";
import * as paths from "../paths";
import * as steam from "../steam";
import type { Pack, SteamGame } from "../types";

/**
 * Outward install adapter.
 *
 * The pack payload is the Definitive Edition game folder's own layout
 * (`BepInEx/...`, `winhttp.dll`, `doorstop_config.ini`). The adapter resolves
 * that folder from the pack's launch executable and overlays the payload there.
 * Files that already existed are backed up by the generic overlay state, so an
 * update, rollback, or uninstall restores the user's previous files.
 */

export function gameFolderFor(
  pack: Pack,
  game: SteamGame | null | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!game || !game.root) throw new Error("Outward game root was not found.");
  const target = paths.resolve(pack, game, platform);
  const exe = target.exe || pack.launch?.exe || "";
  if (!exe) return game.root;
  return path.dirname(path.join(game.root, exe));
}

export function readApplied(packRoot: string): overlay.OverlayState | null {
  return overlay.readState(packRoot);
}

/** Remove plugin folders that only existed for the files this pack added. */
function pruneEmptyDirs(state: overlay.OverlayState): void {
  const dirs = new Set<string>();
  for (const entry of state.files || []) {
    const base = state.roots[entry.scope];
    if (!base) continue;
    const stop = path.resolve(base);
    let dir = path.dirname(safeJoin(base, entry.rel));
    while (dir.startsWith(stop + path.sep)) {
      dirs.add(dir);
      dir = path.dirname(dir);
    }
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
    } catch { /* the folder is already gone or still in use */ }
  }
}

export function applyOutward({
  pack,
  root,
  game,
  version,
  platform = process.platform,
  log = () => {},
}: {
  pack: Pack;
  root: string;
  game: SteamGame | null | undefined;
  version: string;
  platform?: NodeJS.Platform;
  log?: (message: string) => void;
}): overlay.OverlayState {
  const packRoot = path.join(root, "packs", pack.id);
  const src = path.join(packRoot, "mods", pack.mod.id, "versions", version);
  if (!fs.existsSync(src)) throw new Error(`Outward version payload is missing: ${src}`);
  const gameFolder = gameFolderFor(pack, game, platform);
  if (!fs.existsSync(gameFolder)) throw new Error(`Outward game folder not found: ${gameFolder}`);

  const previous = readApplied(packRoot);
  if (previous) {
    log(`Removing applied files for ${previous.version}...`);
    overlay.clearState(packRoot, previous);
    pruneEmptyDirs(previous);
  }

  const applied = overlay.createState({
    packId: pack.id,
    version,
    platform: paths.resolve(pack, game, platform).variant,
    roots: { game: gameFolder },
  });

  const files = walkFiles(src);
  for (const file of files) {
    overlay.applyFile({
      packRoot,
      state: applied,
      scope: "game",
      rel: file.rel,
      source: file.abs,
      link: true,
    });
  }

  overlay.writeState(packRoot, applied);
  const plugins = files.filter((file) => file.rel.startsWith("BepInEx/plugins/")).length;
  log(`Applied Outward ${version} to ${gameFolder}: ${files.length} files, ${plugins} plugin files.`);
  return applied;
}

export interface RevertPlan extends overlay.OverlayPlan {
  applied: overlay.OverlayState | null;
}

export function planRevert({
  pack,
  root,
  platform = process.platform,
}: {
  pack: Pack;
  root: string;
  platform?: NodeJS.Platform;
}): RevertPlan {
  const packRoot = path.join(root, "packs", pack.id);
  const applied = readApplied(packRoot);
  if (!applied) {
    return {
      ok: true,
      errors: [],
      warnings: [],
      actions: ["Remove the pack directory (no applied game files were recorded)"],
      applied: null,
    };
  }
  const target = paths.resolve(pack, steam.findGame(pack.game) || null, platform);
  const plan = overlay.planState({
    packRoot,
    state: applied,
    processNames: target.processes,
    processLabel: "Outward",
  });
  return { ...plan, applied };
}

export function revertOutward({
  pack,
  root,
  log = () => {},
  dryRun = false,
  platform = process.platform,
}: {
  pack: Pack;
  root: string;
  log?: (message: string) => void;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
}): { reverted: boolean; version?: string; dryRun?: boolean; [key: string]: unknown } {
  const plan = planRevert({ pack, root, platform });
  if (!plan.ok) throw new Error(`Uninstall preflight failed: ${plan.errors.join("; ")}`);
  if (dryRun) return { ...plan, reverted: false, dryRun: true };
  const applied = plan.applied;
  if (!applied) return { reverted: false };
  const packRoot = path.join(root, "packs", pack.id);
  overlay.clearState(packRoot, applied);
  pruneEmptyDirs(applied);
  log(`Reverted Outward files for ${applied.version}.`);
  return { reverted: true, version: applied.version };
}

export function rollback({
  pack,
  root,
  version,
  log = () => {},
  platform = process.platform,
}: {
  pack: Pack;
  root: string;
  version: string;
  log?: (message: string) => void;
  platform?: NodeJS.Platform;
}): overlay.OverlayState {
  const game = steam.findGame(pack.game) || null;
  if (!game) throw new Error(`${pack.game.title} was not found in the Steam libraries.`);
  return applyOutward({ pack, root, game, version, platform, log });
}

export {
  applyOutward as apply,
  revertOutward as revert,
  planRevert as plan,
};
