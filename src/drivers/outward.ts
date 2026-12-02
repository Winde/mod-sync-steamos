import fs from "node:fs";
import path from "node:path";
import { copyDefaultArt } from "../art";
import {
  ensureDir, writeJson, writeText, walkFiles, materialize,
  sha256File, formatBytes,
} from "../util";
import * as steam from "../steam";
import * as paths from "../paths";
import * as versions from "../versions";
import type {
  BuildOption,
  BuildPackOptions,
  BuildPackResult,
  ContentsInput,
  ContentsSummary,
  GameInfo,
  Note,
  Pack,
  PackFile,
  Platforms,
  PreconditionConfig,
  Recipe,
} from "../types";

/**
 * Outward (Definitive Edition) driver.
 *
 * Outward loads BepInEx 5 plugins from `Outward_Defed/BepInEx`. SideLoader
 * requires one folder per mod so each pack keeps its own `manifest.txt`; a
 * merged plugins folder makes SideLoader wait forever on packs it cannot name.
 * The builder therefore copies the plugin tree as-is instead of flattening it.
 *
 * The version checks are game-specific data produced here, but they use the
 * generic `component-version` precondition. The engine in `preconditions.ts`
 * only knows how to read and compare a version; it does not know Outward.
 */

const GAME: GameInfo = {
  id: "outward",
  title: "Outward",
  store: "steam",
  appId: 794260,
  installDir: "Outward",
  exe: "Outward_Defed/Outward Definitive Edition.exe",
  version: "Definitive Edition",
  prefix: true,
};

const DEFED_EXE = "Outward Definitive Edition.exe";
const DEFED_DATA = "Outward Definitive Edition_Data";

const DEFAULT_PLATFORMS: Platforms = {
  windows: {
    exe: GAME.exe,
    gameProcess: DEFED_EXE,
  },
  "linux-proton": {
    exe: GAME.exe,
    gameProcess: DEFED_EXE,
  },
};

export function defaultSource(): string {
  const game = steam.findGame(GAME);
  if (game) return game.root;
  const libraries = steam.libraries();
  if (libraries.length) return path.join(libraries[0], "steamapps", "common", GAME.installDir);
  return path.join(process.env.HOME || "", "Outward");
}

export function buildOptions(): BuildOption[] {
  return [
    {
      key: "deFolder",
      label: "Definitive Edition folder",
      type: "directory",
      optional: true,
      placeholder: "Detected from the source",
      help: "Folder that contains Outward Definitive Edition.exe and BepInEx. Leave empty when the source is the Steam Outward folder.",
    },
  ];
}

function defaultVersion(): string {
  return new Date().toISOString().slice(0, 10).replace(/-/g, ".");
}

interface DefedLayout {
  /** Steam library folder, for example .../common/Outward */
  root: string;
  /** Definitive Edition folder containing the exe and BepInEx */
  defed: string;
}

function isDefedFolder(folder: string): boolean {
  return fs.existsSync(path.join(folder, DEFED_EXE))
    || fs.existsSync(path.join(folder, "BepInEx", "core", "BepInEx.dll"));
}

function findDefed(source: string, requested?: string): DefedLayout | null {
  const candidates: Array<{ root: string; defed: string }> = [];
  if (requested) {
    const defed = path.resolve(requested);
    candidates.push({ defed, root: path.basename(defed) === "Outward_Defed" ? path.dirname(defed) : defed });
  }
  const src = path.resolve(source);
  if (path.basename(src).toLowerCase() === "outward_defed") {
    candidates.push({ defed: src, root: path.dirname(src) });
  }
  candidates.push({ defed: path.join(src, "Outward_Defed"), root: src });
  candidates.push({ defed: src, root: src });
  for (const candidate of candidates) {
    if (fs.existsSync(candidate.defed) && isDefedFolder(candidate.defed)) return candidate;
  }
  return null;
}

function requireLayout(source: string, requested?: string): DefedLayout {
  const layout = findDefed(source, requested);
  if (!layout) {
    throw new Error(
      `Outward Definitive Edition not found under ${path.resolve(source)}. `
      + "Point the working install at the Steam Outward folder or its Outward_Defed subfolder.",
    );
  }
  return layout;
}

function pluginRoot(layout: DefedLayout): string {
  return path.join(layout.defed, "BepInEx", "plugins");
}

function pluginVersion(dir: string): string | undefined {
  const files = walkFiles(dir).filter((file) => /\.dll$/i.test(file.rel));
  for (const file of files) {
    const read = versions.readVersion(file.abs, { source: "file" });
    if (read) return read.version;
  }
  return undefined;
}

function pluginAuthor(name: string): string {
  const index = name.indexOf("-");
  return index > 0 ? name.slice(0, index) : "";
}

export function contentsFor({ source }: ContentsInput): ContentsSummary {
  const layout = findDefed(source);
  if (!layout) {
    return {
      source: "BepInEx/plugins",
      generatedAt: new Date().toISOString(),
      count: 0,
      itemsLabel: "Included plugins",
      items: [],
      inactive: [],
    };
  }
  const root = pluginRoot(layout);
  const items = [];
  if (fs.existsSync(root)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || /^plugins\.merged-backup/i.test(entry.name)) continue;
      if (entry.isDirectory()) {
        const dir = path.join(root, entry.name);
        const author = pluginAuthor(entry.name);
        const mod = author ? entry.name.slice(author.length + 1) : entry.name;
        items.push({
          id: entry.name,
          label: entry.name,
          path: `BepInEx/plugins/${entry.name}/`,
          active: true,
          version: pluginVersion(dir),
          author: author || undefined,
          source: author ? `thunderstore:${author}/${mod}` : undefined,
          installMethod: "BepInEx plugin folder",
        });
      } else if (entry.isFile() && /\.dll$/i.test(entry.name)) {
        const abs = path.join(root, entry.name);
        const read = versions.readVersion(abs, { source: "file" });
        items.push({
          id: entry.name,
          label: entry.name.replace(/\.dll$/i, ""),
          path: `BepInEx/plugins/${entry.name}`,
          active: true,
          version: read?.version,
          installMethod: "BepInEx plugin",
        });
      }
    }
  }
  return {
    source: "BepInEx/plugins",
    generatedAt: new Date().toISOString(),
    count: items.length,
    itemsLabel: "Included plugins",
    items,
    inactive: [],
  };
}

function shouldPack(rel: string): boolean {
  const normalized = rel.replace(/\\/g, "/");
  if (/^cache\//i.test(normalized)) return false;
  if (/^plugins\.merged-backup/i.test(normalized)) return false;
  if (/(^|\/)LogOutput\.log$/i.test(normalized)) return false;
  if (/(^|\/)\.modsync/i.test(normalized)) return false;
  return true;
}

function firstFile(candidates: string[]): string | null {
  for (const file of candidates) {
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  return null;
}

function versionOf(file: string | null): string {
  if (!file) return "";
  return versions.readVersion(file, { source: "file" })?.version || "";
}

function managedFile(layout: DefedLayout, name: string): string | null {
  const direct = path.join(layout.defed, DEFED_DATA, "Managed", name);
  if (fs.existsSync(direct)) return direct;
  try {
    for (const entry of fs.readdirSync(layout.defed, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith("_Data")) continue;
      const candidate = path.join(layout.defed, entry.name, "Managed", name);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* the folder is not readable */ }
  return null;
}

const MONO_RUNTIME_PATTERN = "Visual Studio built mono[\\x00\\s]+([0-9]+\\.[0-9]+\\.[0-9]+)";

interface RuntimeInfo {
  bepInExVersion: string;
  unityVersion: string;
  monoVersion: string;
  monoRuntimeVersion: string;
}

function readRuntime(layout: DefedLayout): RuntimeInfo {
  const core = path.join(layout.defed, "BepInEx", "core");
  const bepInExVersion = versionOf(firstFile([
    path.join(core, "BepInEx.dll"),
    path.join(core, "BepInEx.Preloader.dll"),
  ]));
  const unityVersion = versionOf(firstFile([
    path.join(layout.defed, "UnityPlayer.dll"),
    path.join(layout.root, "UnityPlayer.dll"),
  ]));
  const monoVersion = versionOf(managedFile(layout, "mscorlib.dll"));
  const monoRuntimeFile = firstFile([
    path.join(layout.defed, "MonoBleedingEdge", "EmbedRuntime", "mono-2.0-bdwgc.dll"),
    path.join(layout.root, "MonoBleedingEdge", "EmbedRuntime", "mono-2.0-bdwgc.dll"),
  ]);
  const monoRuntimeVersion = monoRuntimeFile
    ? versions.readTextVersion(monoRuntimeFile, MONO_RUNTIME_PATTERN) || ""
    : "";
  return { bepInExVersion, unityVersion, monoVersion, monoRuntimeVersion };
}

function versionCheck({
  id,
  component,
  paths: candidates,
  expect,
  hint,
  source,
  pattern,
  allowUnknown,
}: {
  id: string;
  component: string;
  paths: string[];
  expect: string;
  hint?: string;
  source?: "auto" | "file" | "text";
  pattern?: string;
  allowUnknown?: boolean;
}): PreconditionConfig {
  return {
    id,
    // `path-exists` plus `expect` is readable by older ModSync builds: they
    // check that the runtime file is present and ignore the version fields.
    type: "path-exists",
    required: true,
    component,
    title: component,
    scope: "game",
    paths: candidates,
    expect,
    source,
    pattern,
    hint,
    allowUnknown,
  };
}

function runtimeChecks(info: RuntimeInfo): PreconditionConfig[] {
  const checks: PreconditionConfig[] = [];
  if (info.unityVersion) {
    checks.push(versionCheck({
      id: "outward-unity",
      component: "Outward Unity runtime",
      paths: ["Outward_Defed/UnityPlayer.dll", "UnityPlayer.dll"],
      expect: `>=${versions.shortVersion(info.unityVersion)}`,
      hint: "This pack was built for the Definitive Edition Unity runtime.",
    }));
  }
  if (info.monoVersion) {
    checks.push(versionCheck({
      id: "outward-mono",
      component: "Outward Mono profile",
      paths: [
        `Outward_Defed/${DEFED_DATA}/Managed/mscorlib.dll`,
        `${DEFED_DATA}/Managed/mscorlib.dll`,
      ],
      expect: `=${versions.shortVersion(info.monoVersion)}`,
      hint: "The pack's plugins are compiled against this Mono profile.",
    }));
  }
  const monoRuntimePaths = [
    "Outward_Defed/MonoBleedingEdge/EmbedRuntime/mono-2.0-bdwgc.dll",
    "MonoBleedingEdge/EmbedRuntime/mono-2.0-bdwgc.dll",
  ];
  if (info.monoRuntimeVersion) {
    checks.push(versionCheck({
      id: "outward-mono-runtime",
      component: "Outward Mono runtime",
      paths: monoRuntimePaths,
      expect: `=${versions.shortVersion(info.monoRuntimeVersion)}`,
      source: "text",
      pattern: MONO_RUNTIME_PATTERN,
      hint: "The game's embedded Mono runtime must match the one the pack was built for.",
      allowUnknown: true,
    }));
  } else {
    checks.push({
      id: "outward-mono-runtime",
      type: "path-exists",
      required: true,
      scope: "game",
      title: "Outward Mono runtime is present",
      paths: monoRuntimePaths,
      hint: "Repair the game with Steam if the Mono runtime is missing.",
    });
  }
  return checks;
}

function buildPreconditions({
  game,
  build,
  runtime,
  bytes,
  recipe,
}: {
  game: GameInfo;
  build: string;
  runtime: RuntimeInfo;
  bytes: number;
  recipe: Recipe;
}): PreconditionConfig[] {
  const reserve = Math.max(1024 * 1024 * 1024, bytes + 512 * 1024 * 1024);
  const auto: PreconditionConfig[] = [
    { id: "game", type: "game-installed", required: true, title: `${game.title} is installed` },
    ...(build ? [{
      id: "build",
      type: "game-build",
      required: true,
      build,
      confirmable: true,
      title: `Game build ${build}`,
    } as PreconditionConfig] : []),
    ...runtimeChecks(runtime),
    { id: "closed", type: "game-not-running", required: true, title: "Game is closed" },
    {
      id: "space-tv",
      type: "disk-free",
      required: true,
      scope: "tv",
      reserveBytes: reserve,
      title: "Enough space for the pack",
    },
    {
      id: "space-game",
      type: "disk-free",
      required: true,
      scope: "game",
      reserveBytes: reserve,
      title: "Enough space in the game folder",
    },
  ];
  const byId = new Map<string, PreconditionConfig>();
  for (const check of auto) byId.set(check.id, check);
  for (const check of recipe.preconditions || []) byId.set(check.id, check);
  return [...byId.values()];
}

function buildNotes({ runtime, recipe }: { runtime: RuntimeInfo; recipe: Recipe }): Note[] {
  const notes: Note[] = [...(recipe.notes || [])];
  const versionsText = [
    runtime.bepInExVersion ? `BepInEx ${runtime.bepInExVersion}` : "",
    runtime.unityVersion ? `Unity ${runtime.unityVersion}` : "",
    runtime.monoVersion ? `Mono profile ${runtime.monoVersion}` : "",
    runtime.monoRuntimeVersion ? `Mono runtime ${runtime.monoRuntimeVersion}` : "",
  ].filter(Boolean).join(", ");
  notes.push({
    title: "Included runtime",
    body: `${versionsText || "BepInEx"} is included in this pack. The installer checks the target game's Unity and Mono versions before it writes any files.`,
    tone: "info",
  });
  notes.push({
    title: "Plugin layout",
    body: "Each plugin keeps its own BepInEx/plugins folder. SideLoader reads the manifest.txt inside that folder; merging plugins breaks the SideLoader packs.",
    tone: "warning",
  });
  notes.push({
    title: "Other mods",
    body: "This pack manages the plugin folders it ships. Remove other BepInEx plugins from the target before installing; they still load and can conflict with the pack.",
    tone: "warning",
  });
  notes.push({
    title: "SteamOS / Proton",
    body: "Outward is a Windows game. Add WINEDLLOVERRIDES=\"winhttp=n,b\" %command% to its Steam launch options so BepInEx's winhttp doorstop loads under Proton.",
    tone: "info",
  });
  notes.push({
    title: "Saves",
    body: "Saves are not included and are not synced.",
    tone: "warning",
  });
  return notes;
}

export async function buildPack({
  recipe,
  source,
  out,
  link = true,
  version: requestedVersion,
  driverOptions,
  progress = () => {},
  log = () => {},
}: BuildPackOptions): Promise<BuildPackResult> {
  if (recipe.game !== GAME.id) throw new Error(`Recipe ${recipe.id} is not for Outward`);
  const requested = typeof driverOptions?.deFolder === "string" ? driverOptions.deFolder : "";
  const layout = requireLayout(source, requested);
  const bepInEx = path.join(layout.defed, "BepInEx");
  if (!fs.existsSync(bepInEx)) throw new Error(`BepInEx not found: ${bepInEx}`);
  const src = path.resolve(source);
  const dst = path.resolve(out);
  const version = String(requestedVersion || recipe.version || defaultVersion());
  const runtime = readRuntime(layout);
  if (!runtime.bepInExVersion) log("BepInEx version was not readable; the pack will not pin it.");
  if (!runtime.unityVersion) log("Unity version was not readable; the pack will not pin it.");
  if (!runtime.monoVersion) log("Mono profile was not readable; the pack will not pin it.");

  const game = steam.findGame(GAME);
  const build = game?.build || "";
  const platforms = paths.mergePlatforms(DEFAULT_PLATFORMS, recipe.platforms);
  paths.validatePlatforms(platforms, "pack.platforms");

  log(`Packing Outward ${version} from ${layout.defed}`);
  fs.rmSync(dst, { recursive: true, force: true });
  const payload = path.join(dst, "payload", "versions", version);
  ensureDir(payload);

  const included: Array<{ abs: string; rel: string }> = [];
  for (const file of walkFiles(bepInEx)) {
    if (!shouldPack(file.rel)) continue;
    included.push({ abs: file.abs, rel: `BepInEx/${file.rel}` });
  }
  for (const name of ["winhttp.dll", "doorstop_config.ini"]) {
    const abs = path.join(layout.defed, name);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) included.push({ abs, rel: name });
  }

  progress({ phase: "copying", done: 0, total: included.length });
  let copied = 0;
  let bytes = 0;
  for (const file of included) {
    const target = path.join(payload, file.rel);
    materialize(file.abs, target, link);
    bytes += fs.statSync(target).size;
    copied++;
    if (copied % 100 === 0 || copied === included.length) {
      progress({ phase: "copying", done: copied, total: included.length, bytesDone: bytes });
      log(`Files ${copied}/${included.length} (${formatBytes(bytes)})`);
    }
  }

  const artId = recipe.artId || GAME.id;
  copyDefaultArt(dst, artId);

  const files: PackFile[] = [];
  const byHash = new Map<string, PackFile>();
  const totalEntries = included.length + walkFiles(path.join(dst, "art", artId)).length;
  let processed = 0;
  const add = async (sourceRel: string, targetRel: string): Promise<void> => {
    const abs = path.join(dst, sourceRel);
    const size = fs.statSync(abs).size;
    const sha256 = await sha256File(abs);
    const entry: PackFile = { source: sourceRel, target: targetRel, size, sha256 };
    const shared = byHash.get(sha256);
    if (shared) {
      entry.source = shared.source;
      fs.rmSync(abs, { force: true });
    } else {
      byHash.set(sha256, entry);
    }
    files.push(entry);
    processed++;
    const step = Math.max(1, Math.ceil(totalEntries / 10));
    if (processed === totalEntries || processed % step === 0) {
      progress({ phase: "hashing", done: processed, total: totalEntries });
      log(`Hashing ${processed}/${totalEntries}`);
    }
  };

  for (const file of included) {
    await add(
      `payload/versions/${version}/${file.rel}`,
      `mods/${recipe.modId}/versions/${version}/${file.rel}`,
    );
  }
  for (const art of walkFiles(path.join(dst, "art", artId))) {
    await add(`art/${artId}/${art.rel}`, `art/${artId}/${art.rel}`);
  }

  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const notes = buildNotes({ runtime, recipe });
  const preconditions = buildPreconditions({
    game: GAME,
    build,
    runtime,
    bytes,
    recipe,
  });
  const contents = contentsFor({ recipe, source: src, version });
  const description = recipe.description
    || `Outward Definitive Edition with ${contents.count} BepInEx plugins.`;
  const gameInfo: GameInfo = { ...GAME };
  if (build) gameInfo.build = build;

  const pack: Pack = {
    schema: 1,
    id: recipe.id,
    name: recipe.name,
    description,
    game: gameInfo,
    platforms,
    mod: { id: recipe.modId, version },
    launch: {
      type: "steam",
      mode: "default",
      exe: GAME.exe,
      gameProcess: DEFED_EXE,
      steamAppId: GAME.appId,
    },
    loader: {
      type: "bepinex",
      options: {
        root: "BepInEx",
        plugins: "BepInEx/plugins",
        core: "BepInEx/core",
        mono: "BepInEx/mono_fix",
        doorstop: "winhttp.dll",
        config: "doorstop_config.ini",
      },
    },
    install: {
      type: "outward",
      label: "BepInEx plugins + config",
    },
    art: {
      grid: `art/${artId}/grid.png`,
      hero: `art/${artId}/hero.png`,
      logo: `art/${artId}/logo.png`,
      icon: `art/${artId}/icon.png`,
      header: `art/${artId}/header.png`,
      portrait: `art/${artId}/portrait.png`,
    },
    notes,
    preconditions,
    contents,
    files: "files.json",
  };

  writeJson(path.join(dst, "pack.json"), pack);
  writeJson(path.join(dst, "files.json"), { schema: 1, pack: pack.id, version, files });
  writeText(path.join(dst, "README.md"), [
    `# ${recipe.name} pack`,
    "",
    `${GAME.title} ${GAME.version}${build ? ` (Steam build ${build})` : ""}`,
    `${contents.count} plugins, pack ${version}`,
    runtime.bepInExVersion ? `BepInEx ${runtime.bepInExVersion}` : "",
    runtime.unityVersion ? `Unity ${runtime.unityVersion}` : "",
    runtime.monoVersion ? `Mono profile ${runtime.monoVersion}` : "",
    "",
    "Mods and BepInEx runtime only. No base game, no saves.",
    "",
  ].filter((line) => line !== "").join("\n"));
  log(`Wrote ${files.length} files, ${formatBytes(totalBytes)}`);
  return { packRoot: dst, pack, files: files.length, totalBytes };
}

export { GAME, DEFAULT_PLATFORMS };
