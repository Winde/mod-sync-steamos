import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as util from "./util";
import * as steam from "./steam";
import * as paths from "./paths";
import * as versions from "./versions";
import type {
  CheckResult,
  CheckStatus,
  Confirmations,
  NormalizedNote,
  Note,
  NoteTone,
  Pack,
  PreconditionConfig,
  PreconditionsResult,
  ResolvedTarget,
  SteamGame,
} from "./types";

const CHECK_TYPES = new Set([
  "game-installed",
  "game-build",
  "game-not-running",
  "proton-prefix",
  "disk-free",
  "path-exists",
  "dlc-installed",
  "component-version",
  "manual",
]);

const NOTE_TONES = new Set<NoteTone>(["info", "warning", "error", "success"]);

export function normalizeNotes(notes: readonly Note[] | null | undefined): NormalizedNote[] {
  if (!Array.isArray(notes)) return [];
  return notes.map((n) => {
    if (typeof n === "string") return { title: "", body: n, tone: "info" as const };
    return { title: n.title || "", body: n.body || "", tone: n.tone || "info" };
  }).filter((n) => n.body);
}

export function validatePreconditions(list: unknown): PreconditionConfig[] {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error("pack.json.preconditions: must be an array");
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("pack.json.preconditions: check must be an object");
    }
    const check = raw as Record<string, unknown>;
    if (typeof check.id !== "string" || !check.id) throw new Error("pack.json.preconditions: missing id");
    if (seen.has(check.id)) throw new Error(`pack.json.preconditions: duplicate id ${check.id}`);
    seen.add(check.id);
    // Unknown types are kept for forward compatibility. A newer pack may use a
    // check this build does not know yet; it must not make the pack unreadable.
    if (typeof check.type !== "string" || !check.type) {
      throw new Error(`pack.json.preconditions: ${check.id} needs a type`);
    }
    if (check.required != null && typeof check.required !== "boolean") {
      throw new Error(`pack.json.preconditions: ${check.id} required must be a boolean`);
    }
    if (check.title != null && typeof check.title !== "string") {
      throw new Error(`pack.json.preconditions: ${check.id} title must be a string`);
    }
    if (check.hint != null && typeof check.hint !== "string") {
      throw new Error(`pack.json.preconditions: ${check.id} hint must be a string`);
    }
    if (check.component != null && typeof check.component !== "string") {
      throw new Error(`pack.json.preconditions: ${check.id} component must be a string`);
    }
    if (check.platforms != null) {
      if (!Array.isArray(check.platforms) || !check.platforms.length) {
        throw new Error(`pack.json.preconditions: ${check.id} platforms must be a non-empty array`);
      }
      for (const variant of check.platforms) {
        if (typeof variant !== "string" || !(paths.VARIANTS as readonly string[]).includes(variant)) {
          throw new Error(`pack.json.preconditions: ${check.id} unknown platform ${String(variant)}`);
        }
      }
    }
    if ((check.type === "path-exists" || check.type === "component-version")
      && check.scope != null && !["home", "game", "tv", "target"].includes(String(check.scope))) {
      throw new Error(`pack.json.preconditions: ${check.id} scope must be home, game, tv, or target`);
    }
    if (check.type === "game-build" && check.build != null && typeof check.build !== "string") {
      throw new Error(`pack.json.preconditions: ${check.id} build must be a string`);
    }
    if (check.type === "disk-free" && check.bytes != null && !Number.isFinite(check.bytes)) {
      throw new Error(`pack.json.preconditions: ${check.id} bytes must be a number`);
    }
    if (check.type === "disk-free" && check.scope != null && !["tv", "game", "target"].includes(String(check.scope))) {
      throw new Error(`pack.json.preconditions: ${check.id} scope must be tv, game, or target`);
    }
    const hasVersion = check.type === "component-version"
      || (check.type === "path-exists"
        && (check.expect != null || check.source != null || check.pattern != null));
    if (check.type === "path-exists" || hasVersion) {
      const candidates = check.paths || (check.path ? [check.path] : []);
      if (!Array.isArray(candidates) || !candidates.length) {
        throw new Error(`pack.json.preconditions: ${check.id} needs path or paths`);
      }
    }
    if (hasVersion) {
      if (typeof check.expect !== "string" || !versions.isVersionRequirement(check.expect)) {
        throw new Error(`pack.json.preconditions: ${check.id} needs a valid expect version requirement`);
      }
      if (check.source != null && !["auto", "file", "text"].includes(String(check.source))) {
        throw new Error(`pack.json.preconditions: ${check.id} source must be auto, file, or text`);
      }
      if (check.pattern != null) {
        if (typeof check.pattern !== "string" || !check.pattern) {
          throw new Error(`pack.json.preconditions: ${check.id} pattern must be a non-empty string`);
        }
        try {
          new RegExp(check.pattern);
        } catch {
          throw new Error(`pack.json.preconditions: ${check.id} pattern is not a valid regular expression`);
        }
      }
      if (check.source === "text" && !check.pattern) {
        throw new Error(`pack.json.preconditions: ${check.id} source text needs pattern`);
      }
    }
    if (check.type === "dlc-installed") {
      if (check.depotIds != null && (!Array.isArray(check.depotIds) || check.depotIds.some((n) => !Number.isInteger(n)))) {
        throw new Error(`pack.json.preconditions: ${check.id} depotIds must be integers`);
      }
      if (check.paths != null && (!Array.isArray(check.paths) || check.paths.some((p) => typeof p !== "string"))) {
        throw new Error(`pack.json.preconditions: ${check.id} paths must be strings`);
      }
    }
  }
  return list as PreconditionConfig[];
}

export function validateNotes(notes: unknown): Note[] {
  if (notes == null) return [];
  if (!Array.isArray(notes)) throw new Error("pack.json.notes: must be an array");
  for (const raw of notes) {
    if (typeof raw === "string") continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("pack.json.notes: note must be a string or object");
    const note = raw as Record<string, unknown>;
    if (typeof note.body !== "string" || !note.body) throw new Error("pack.json.notes: note body is required");
    if (note.title != null && typeof note.title !== "string") throw new Error("pack.json.notes: note title must be a string");
    if (note.tone != null && (typeof note.tone !== "string" || !NOTE_TONES.has(note.tone as NoteTone))) {
      throw new Error(`pack.json.notes: unknown tone ${String(note.tone)}`);
    }
  }
  return notes as Note[];
}

interface CheckOutcome {
  status: CheckStatus;
  detail: string;
}

function pass(detail: string): CheckOutcome { return { status: "pass", detail }; }
function fail(detail: string): CheckOutcome { return { status: "fail", detail }; }
function unknown(detail: string): CheckOutcome { return { status: "unknown", detail }; }

function installedDepots(game: SteamGame | null | undefined): number[] | null {
  if (!game || !game.library) return null;
  return steam.readInstalledDepots(game.library, game.appId);
}

function checkComponentVersion(
  check: PreconditionConfig,
  { game, root, target }: { game: SteamGame | null | undefined; root: string; target: ResolvedTarget },
): CheckOutcome {
  const candidates = check.paths || (check.path ? [check.path] : []);
  const base = check.scope === "tv"
    ? root
    : check.scope === "home" ? os.homedir()
    : check.scope === "target" ? target.dataDir
    : (game && game.root);
  if (!base) return unknown("Install target not found.");

  let found = "";
  let relative = "";
  for (const rel of candidates) {
    try {
      const file = util.safeJoin(base, rel);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        found = file;
        relative = rel;
        break;
      }
    } catch { /* an invalid candidate counts as missing */ }
  }
  if (!found) return fail(`Missing ${candidates.join(" or ")}.`);

  const read = versions.readVersion(found, { source: check.source, pattern: check.pattern });
  if (!read) return unknown(`Could not read a version from ${relative}.`);

  const label = check.component || check.title || "Required component";
  const expected = String(check.expect || "");
  if (versions.satisfiesVersion(read.version, expected)) {
    return pass(`${label} ${read.version} meets ${expected}.`);
  }
  return fail(`${label} is ${read.version} (${relative}); this pack needs ${expected}.`);
}

function checkDlc(
  check: PreconditionConfig,
  { game }: { game: SteamGame | null | undefined },
): CheckOutcome {
  const found: string[] = [];
  const tried: string[] = [];

  if (check.dlcAppId) {
    tried.push(`app ${check.dlcAppId}`);
    if (steam.findAppManifest(check.dlcAppId)) found.push("Steam manifest");
  }
  if (Array.isArray(check.depotIds) && check.depotIds.length) {
    tried.push(`depots ${check.depotIds.join(", ")}`);
    const depots = installedDepots(game);
    if (depots) {
      const hit = check.depotIds.filter((id) => depots.includes(id));
      if (hit.length) found.push(`depot ${hit[0]}`);
    }
  }
  if (Array.isArray(check.paths) && check.paths.length) {
    tried.push(check.paths.join(" or "));
    if (game) {
      const hit = check.paths.find((p) => {
        try { return fs.existsSync(util.safeJoin(game.root, p)); } catch { return false; }
      });
      if (hit) found.push(hit);
    }
  }

  if (!tried.length) return unknown("No dlcAppId, depotIds, or paths configured.");
  if (found.length) return pass(`Detected: ${found[0]}`);
  return fail(`Not detected (${tried.join("; ")}).`);
}

interface CheckContext {
  pack: Pack;
  game: SteamGame | null | undefined;
  root: string;
  totalBytes: number;
  target: ResolvedTarget;
}

function checkPathExists(
  check: PreconditionConfig,
  { game, root, target }: { game: SteamGame | null | undefined; root: string; target: ResolvedTarget },
): CheckOutcome {
  const candidates = check.paths || (check.path ? [check.path] : []);
  const base = check.scope === "tv"
    ? root
    : check.scope === "home" ? os.homedir()
    : check.scope === "target" ? target.dataDir
    : (game && game.root);
  if (!base) return unknown("Install target not found.");
  for (const rel of candidates) {
    try {
      if (fs.existsSync(util.safeJoin(base, rel))) return pass(`Found ${rel}.`);
    } catch { /* invalid path counts as missing */ }
  }
  return fail(`Missing ${candidates.join(" or ")}.`);
}

function checkOne(check: PreconditionConfig, { pack, game, root, totalBytes, target }: CheckContext): CheckOutcome {
  switch (check.type) {
    case "game-installed":
      return game
        ? pass(`${pack.game.title} at ${game.root} (${game.mode || "unknown"}).`)
        : fail(`${pack.game.title} was not found in Steam libraries (${steam.libraries().join(", ") || "none"}).`);
    case "game-build": {
      const expected = String(check.build || pack.game.build || "");
      if (!game) return unknown("Game not found.");
      if (!game.build) return unknown("Steam build id is missing.");
      return String(game.build) === expected
        ? pass(`Build ${game.build}`)
        : fail(`Build ${game.build}; this pack needs ${expected}.`);
    }
    case "game-not-running":
      return util.isGameRunning(target.processes)
        ? fail(`${pack.game.title} is running.`)
        : pass(`${pack.game.title} is closed.`);
    case "proton-prefix":
      if (process.platform === "win32") return pass("Not needed on Windows.");
      if (!game) return unknown("Game not found.");
      if (game.native) {
        return target.supported
          ? pass("Native Linux build; no Proton prefix needed.")
          : fail(`${pack.game.title} is the native Linux build, but this pack needs Proton. In Steam, open Properties, Compatibility, and force a Proton version.`);
      }
      if (game.prefixReady) return pass("Proton prefix exists.");
      {
        const checked = steam.libraries().map((lib) => path.join(lib, "steamapps", "compatdata", String(pack.game.appId), "pfx"));
        return fail(`Proton prefix is missing${checked.length ? ` (checked ${checked.join(", ")})` : ""}.`);
      }
    case "disk-free": {
      const reserve = typeof check.reserveBytes === "number" && Number.isFinite(check.reserveBytes)
        ? check.reserveBytes
        : 1024 * 1024 * 1024;
      const need = typeof check.bytes === "number" && Number.isFinite(check.bytes)
        ? check.bytes
        : (totalBytes || 0) + reserve;
      const base = check.scope === "game"
        ? (game && game.root)
        : check.scope === "target" ? target.dataDir : root;
      if (!base) return unknown("Install target not found.");
      const free = util.freeBytes(base);
      if (free == null) return unknown("Free space could not be read.");
      return free >= need
        ? pass(`${util.formatBytes(free)} free at ${base}.`)
        : fail(`${util.formatBytes(free)} free at ${base}; need ${util.formatBytes(need)}.`);
    }
    case "path-exists":
      // A path check with `expect` is the compatible form of a version check:
      // older ModSync builds validate the path and ignore the extra fields.
      return check.expect
        ? checkComponentVersion(check, { game, root, target })
        : checkPathExists(check, { game, root, target });
    case "dlc-installed":
      return checkDlc(check, { game });
    case "component-version":
      return checkComponentVersion(check, { game, root, target });
    case "manual":
      return unknown("Needs confirmation.");
    default:
      return unknown(`This ModSync version does not know the check type ${check.type}. Update ModSync to enforce it.`);
  }
}

export function evaluatePreconditions({
  pack,
  game,
  root,
  totalBytes,
  confirmed = {},
}: {
  pack: Pack;
  game: SteamGame | null | undefined;
  root: string;
  totalBytes?: number;
  confirmed?: Confirmations[string];
}): PreconditionsResult {
  const checks = Array.isArray(pack.preconditions) ? pack.preconditions : [];
  const target = paths.resolve(pack, game);
  const results: CheckResult[] = checks.map((check) => {
    let result: CheckOutcome = Array.isArray(check.platforms) && !check.platforms.includes(target.variant)
      ? pass(`Not needed for ${target.variant}.`)
      : checkOne(check, { pack, game, root, totalBytes: totalBytes || 0, target });
    const confirmable = check.type === "manual" || check.confirmable === true;
    if (result.status !== "pass" && confirmable && confirmed[check.id]) {
      result = pass("Confirmed on this TV.");
    }
    const required = check.required === true;
    // A check type this build does not know belongs to a newer pack format.
    // Keep the pack installable instead of turning a ModSync upgrade into a gate.
    const unknownType = !CHECK_TYPES.has(check.type);
    const blocked = !unknownType && required && (result.status === "fail"
      || (result.status === "unknown" && check.allowUnknown !== true));
    return {
      id: check.id,
      type: check.type,
      title: check.title || defaultTitle(check, pack),
      hint: check.hint || "",
      required,
      confirmable,
      status: result.status,
      detail: result.detail,
      blocked,
    };
  });
  return {
    checks: results,
    blocked: results.some((c) => c.blocked),
    failedRequired: results.filter((c) => c.blocked),
  };
}

function defaultTitle(check: PreconditionConfig, pack: Pack): string {
  switch (check.type) {
    case "game-installed": return `${pack.game.title} is installed`;
    case "game-build": return `${pack.game.title} build ${check.build || pack.game.build}`;
    case "game-not-running": return "Game is closed";
    case "proton-prefix": return "Game data location is ready";
    case "disk-free":
      if (check.scope === "game") return "Enough space in the game library";
      if (check.scope === "target") return "Enough space in the game data folder";
      return "Enough free space";
    case "path-exists": return check.expect ? (check.component || "Required version") : "Required files exist";
    case "dlc-installed": return "DLC is installed";
    case "component-version": return check.component ? `${check.component} version` : "Required version";
    case "manual": return "Manual check";
    default: return check.id;
  }
}

export function firstBlocker(preconditions: PreconditionsResult | null | undefined): CheckResult | null {
  if (!preconditions || !preconditions.checks) return null;
  return preconditions.checks.find((c) => c.blocked) || preconditions.checks.find((c) => c.status === "fail") || null;
}

export {
  CHECK_TYPES,
  NOTE_TONES,
};
