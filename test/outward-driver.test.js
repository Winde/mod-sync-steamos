const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildPack, contentsFor } = require("../dist/src/drivers/outward");
const { loadRecipe } = require("../dist/src/recipes");
const { loadPack } = require("../dist/src/manifest");
const { evaluatePreconditions } = require("../dist/src/preconditions");
const { apply, revert } = require("../dist/src/installers/outward");
const { auditPackRoot } = require("../scripts/audit-packs");
const { buildPe } = require("../test-support/pe");

function write(file, body, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  if (mode != null) fs.chmodSync(file, mode);
}

function pe(version) {
  return buildPe({ fileVersion: version });
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-outward-src-"));
  const defed = path.join(root, "Outward_Defed");
  write(path.join(defed, "Outward Definitive Edition.exe"), "GAME");
  write(path.join(defed, "UnityPlayer.dll"), pe("2020.3.26.1234"));
  write(path.join(defed, "Outward Definitive Edition_Data", "Managed", "mscorlib.dll"), pe("4.6.57.0"));
  write(path.join(defed, "MonoBleedingEdge", "EmbedRuntime", "mono-2.0-bdwgc.dll"), "Visual Studio built mono\u0000\u0000\u0000\u00005.11.0\u0000");
  write(path.join(defed, "BepInEx", "core", "BepInEx.dll"), pe("5.4.19.0"));
  write(path.join(defed, "BepInEx", "core", "BepInEx.Preloader.dll"), pe("5.4.19.0"));
  write(path.join(defed, "BepInEx", "plugins", "Author-ModA", "ModA.dll"), pe("1.2.3.0"));
  write(path.join(defed, "BepInEx", "plugins", "Author-ModA", "manifest.txt"), "pack: Author-ModA\n");
  write(path.join(defed, "BepInEx", "plugins", "Author-ModB", "ModB.dll"), pe("2.0.0.0"));
  write(path.join(defed, "BepInEx", "plugins", "loose.dll"), pe("3.0.0.0"));
  write(path.join(defed, "BepInEx", "config", "Author-ModA.cfg"), "[General]\nEnabled = true\n");
  write(path.join(defed, "BepInEx", "patchers", "Patcher.dll"), pe("1.0.0.0"));
  write(path.join(defed, "BepInEx", "cache", "chainloader.dat"), "CACHE");
  write(path.join(defed, "BepInEx", "plugins.merged-backup-20260101", "README.txt"), "BACKUP");
  write(path.join(defed, "BepInEx", "LogOutput.log"), "LOG");
  write(path.join(defed, "winhttp.dll"), "WINHTTP");
  write(path.join(defed, "doorstop_config.ini"), "[UnityDoorstop]\nenabled=true\n");
  write(path.join(defed, "SaveGames", "save.dat"), "SAVE");
  return root;
}

function gameRootWithRuntime(runtime = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-outward-game-"));
  const defed = path.join(root, "Outward_Defed");
  write(path.join(defed, "Outward Definitive Edition.exe"), "GAME");
  write(path.join(defed, "UnityPlayer.dll"), pe(runtime.unity || "2020.3.26.1234"));
  write(path.join(defed, "Outward Definitive Edition_Data", "Managed", "mscorlib.dll"), pe(runtime.mono || "4.6.57.0"));
  write(path.join(defed, "MonoBleedingEdge", "EmbedRuntime", "mono-2.0-bdwgc.dll"), "Visual Studio built mono\u0000\u0000\u0000\u00005.11.0\u0000");
  return root;
}

test("the Outward driver packs one folder per plugin and emits runtime requirements", async (t) => {
  const src = fixture();
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-outward-out-"));
  t.after(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(outRoot, { recursive: true, force: true });
  });

  const out = path.join(outRoot, "outward-aetherial");
  const built = await buildPack({
    recipe: loadRecipe("outward-aetherial"),
    source: src,
    out,
    version: "2026.12.02",
  });

  assert.equal(built.pack.id, "outward-aetherial");
  assert.equal(built.pack.install.type, "outward");
  assert.equal(built.pack.launch.exe, "Outward_Defed/Outward Definitive Edition.exe");
  assert.equal(built.pack.loader.type, "bepinex");
  assert.equal(built.pack.contents.count, 3);
  assert.equal(built.pack.contents.itemsLabel, "Included plugins");
  assert.ok(built.pack.contents.items.some((item) => item.label === "Author-ModA" && item.version === "1.2.3.0"));

  const mono = built.pack.preconditions.find((check) => check.id === "outward-mono");
  assert.equal(mono.type, "path-exists");
  assert.equal(mono.expect, "=4.6.57");
  const unity = built.pack.preconditions.find((check) => check.id === "outward-unity");
  assert.equal(unity.expect, ">=2020.3.26");
  const monoRuntime = built.pack.preconditions.find((check) => check.id === "outward-mono-runtime");
  assert.equal(monoRuntime.type, "path-exists");
  assert.equal(monoRuntime.source, "text");
  assert.equal(monoRuntime.expect, "=5.11.0");

  const files = loadPack(out).files.files.map((file) => file.target);
  assert.ok(files.some((target) => target.endsWith("/BepInEx/plugins/Author-ModA/manifest.txt")));
  assert.ok(files.some((target) => target.endsWith("/BepInEx/plugins/Author-ModB/ModB.dll")));
  assert.ok(files.some((target) => target.endsWith("/BepInEx/core/BepInEx.dll")));
  assert.ok(files.some((target) => target.endsWith("/winhttp.dll")));
  assert.ok(files.some((target) => target.endsWith("/doorstop_config.ini")));
  assert.ok(!files.some((target) => /\/cache\//.test(target)));
  assert.ok(!files.some((target) => /plugins\.merged-backup/.test(target)));
  assert.ok(!files.some((target) => /LogOutput\.log$/.test(target)));
  assert.ok(!files.some((target) => /SaveGames/.test(target)));

  const audit = auditPackRoot(out);
  assert.deepEqual(audit.errors, []);

  const contents = contentsFor({ recipe: loadRecipe("outward-aetherial"), source: src, version: "2026.12.02" });
  assert.equal(contents.count, 3);
  assert.equal(contents.items.find((item) => item.label === "Author-ModA").author, "Author");
});

test("Outward runtime requirements pass on the matching game and block a wrong Mono profile", (t) => {
  const src = fixture();
  const gameRoot = gameRootWithRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-outward-pre-"));
  t.after(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(gameRoot, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  return buildPack({
    recipe: loadRecipe("outward-aetherial"),
    source: src,
    out: path.join(root, "pack"),
    version: "2026.12.02",
  }).then(({ pack }) => {
    const game = {
      root: gameRoot,
      appId: 794260,
      library: gameRoot,
      build: pack.game.build || "20305679",
      mode: "windows",
      native: false,
      prefix: null,
      prefixReady: true,
      platform: process.platform,
    };
    const passing = evaluatePreconditions({ pack, game, root, totalBytes: 1 });
    assert.equal(passing.blocked, false);
    assert.equal(passing.checks.find((check) => check.id === "outward-mono").status, "pass");

    write(
      path.join(gameRoot, "Outward_Defed", "Outward Definitive Edition_Data", "Managed", "mscorlib.dll"),
      pe("4.6.50.0"),
    );
    const failing = evaluatePreconditions({ pack, game, root, totalBytes: 1 });
    assert.equal(failing.blocked, true);
    const blocked = failing.failedRequired.find((check) => check.id === "outward-mono");
    assert.ok(blocked);
    assert.match(blocked.detail, /4\.6\.50/);
    assert.match(blocked.detail, /=4\.6\.57/);
  });
});

test("the Outward adapter applies, backs up, and reverts the Definitive Edition folder", async (t) => {
  const src = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-outward-root-"));
  const gameRoot = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-outward-apply-"));
  t.after(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(gameRoot, { recursive: true, force: true });
  });

  const built = await buildPack({
    recipe: loadRecipe("outward-aetherial"),
    source: src,
    out: path.join(root, "build"),
    version: "2026.12.02",
  });
  const packRoot = path.join(root, "packs", built.pack.id);
  fs.cpSync(path.join(root, "build", "payload", "versions", "2026.12.02"), path.join(packRoot, "mods", "aetherial", "versions", "2026.12.02"), { recursive: true });
  write(path.join(gameRoot, "Outward_Defed", "Outward Definitive Edition.exe"), "GAME");
  write(path.join(gameRoot, "Outward_Defed", "winhttp.dll"), "OLD-WINHTTP");

  const game = {
    root: gameRoot,
    appId: 794260,
    library: gameRoot,
    build: "20305679",
    mode: "windows",
    native: false,
    prefix: null,
    prefixReady: true,
    platform: process.platform,
  };
  apply({
    pack: built.pack,
    root,
    game,
    version: "2026.12.02",
    platform: "win32",
    log: () => {},
  });

  assert.equal(fs.readFileSync(path.join(gameRoot, "Outward_Defed", "winhttp.dll"), "utf8"), "WINHTTP");
  assert.equal(fs.readFileSync(path.join(gameRoot, "Outward_Defed", "BepInEx", "plugins", "Author-ModA", "manifest.txt"), "utf8"), "pack: Author-ModA\n");
  assert.ok(fs.existsSync(path.join(packRoot, "applied.json")));

  revert({ pack: built.pack, root, platform: "win32", log: () => {} });
  assert.equal(fs.readFileSync(path.join(gameRoot, "Outward_Defed", "winhttp.dll"), "utf8"), "OLD-WINHTTP");
  assert.ok(!fs.existsSync(path.join(gameRoot, "Outward_Defed", "BepInEx", "plugins", "Author-ModA")));
  assert.ok(!fs.existsSync(path.join(packRoot, "applied.json")));
});
