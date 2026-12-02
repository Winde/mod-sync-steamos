const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  validateNotes, validatePreconditions, evaluatePreconditions,
} = require("../dist/src/preconditions");
const { validatePack } = require("../dist/src/manifest");

function basePack(preconditions, notes) {
  return {
    schema: 1,
    id: "test-pack",
    name: "Test",
    game: { id: "test", title: "Test Game", installDir: "Test", appId: 1, build: "42", prefix: false },
    mod: { id: "test", version: "1.0.0" },
    launch: { type: "me3", exe: "Game/test.exe", gameProcess: "test-game-not-running.exe", profile: "p", saveFile: "s.sl2" },
    art: { grid: "g", icon: "i" },
    files: "files.json",
    notes,
    preconditions,
  };
}

test("notes accept strings and objects, reject bad tone", () => {
  assert.equal(validateNotes(["hello", { title: "T", body: "B", tone: "warning" }]).length, 2);
  assert.throws(() => validateNotes([{ body: "B", tone: "loud" }]), /tone/);
});

test("unknown check types are kept for forward compatibility", () => {
  assert.equal(validatePreconditions([{ id: "future", type: "future-check" }]).length, 1);
  assert.throws(() => validatePreconditions([{ id: "a", type: "manual" }, { id: "a", type: "manual" }]), /duplicate/);
  assert.throws(() => validatePreconditions([{ id: "d", type: "disk-free", bytes: "lots" }]), /bytes/);
});

test("an unknown required check does not block an older ModSync build", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-pre-future-"));
  try {
    const pack = basePack([{ id: "future", type: "future-check", required: true }]);
    const game = { root, build: "42", prefixReady: true, library: root };
    const out = evaluatePreconditions({ pack, game, root, totalBytes: 1 });
    assert.equal(out.checks[0].status, "unknown");
    assert.equal(out.checks[0].blocked, false);
    assert.equal(out.blocked, false);
    assert.match(out.checks[0].detail, /does not know the check type/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("validatePack accepts notes and preconditions", () => {
  const pack = basePack([
    { id: "game", type: "game-installed", required: true },
    { id: "disk", type: "disk-free", required: true, reserveBytes: 1 },
  ], [{ title: "Read me", body: "Extra steps", tone: "info" }]);
  assert.equal(validatePack(pack).preconditions.length, 2);
});

test("launch modes are explicit and validated", () => {
  const pack = basePack([], []);
  pack.launch.mode = "default";
  assert.equal(validatePack(pack).launch.mode, "default");
  pack.launch.mode = "alternate-exe";
  assert.equal(validatePack(pack).launch.mode, "alternate-exe");
  pack.launch.mode = "nope";
  assert.throws(() => validatePack(pack), /mode/);
});

test("platform-scoped checks only apply to their target", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-pre-platform-"));
  const pack = basePack([{ id: "native-only", type: "manual", required: true, platforms: ["linux-native"] }]);
  pack.platforms = {
    windows: { exe: "Game/test.exe", gameProcess: "test-game-not-running.exe" },
    "linux-proton": { exe: "Game/test.exe", gameProcess: "test-game-not-running.exe" },
  };
  const game = { root, build: "42", prefixReady: true, library: root };
  const out = evaluatePreconditions({ pack, game, root, totalBytes: 1 });
  assert.equal(out.blocked, false);
  assert.equal(out.checks[0].status, "pass");
  assert.match(out.checks[0].detail, /Not needed/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("path-exists scopes are validated", () => {
  assert.throws(
    () => validatePreconditions([{ id: "p", type: "path-exists", scope: "moon", path: "x" }]),
    /scope/,
  );
  assert.throws(
    () => validatePreconditions([{ id: "p", type: "manual", platforms: ["dos"] }]),
    /unknown platform/,
  );
});

test("path-exists with expect is the backward-compatible version check", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-pre-version-"));
  try {
    fs.writeFileSync(path.join(root, "runtime.dll"), "Version 5.11.0\n");
    const pack = basePack([{
      id: "runtime",
      type: "path-exists",
      required: true,
      path: "runtime.dll",
      expect: "=5.11.0",
      source: "text",
      pattern: "Version ([0-9.]+)",
    }]);
    const game = { root, build: "42", prefixReady: true, library: root };
    const passing = evaluatePreconditions({ pack, game, root, totalBytes: 1 });
    assert.equal(passing.blocked, false);
    assert.equal(passing.checks[0].status, "pass");

    fs.writeFileSync(path.join(root, "runtime.dll"), "Version 5.10.0\n");
    const failing = evaluatePreconditions({ pack, game, root, totalBytes: 1 });
    assert.equal(failing.blocked, true);
    assert.equal(failing.checks[0].status, "fail");
    assert.match(failing.checks[0].detail, /5\.10\.0/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("component-version validates its requirement and reader", () => {
  assert.throws(
    () => validatePreconditions([{ id: "v", type: "component-version", path: "x", expect: "nope" }]),
    /expect/,
  );
  assert.throws(
    () => validatePreconditions([{ id: "v", type: "component-version", path: "x", expect: ">=1.0", source: "text" }]),
    /pattern/,
  );
  assert.throws(
    () => validatePreconditions([{ id: "v", type: "component-version", path: "x", expect: ">=1.0", pattern: "(" }]),
    /regular expression/,
  );
  assert.equal(validatePreconditions([
    { id: "v", type: "component-version", path: "x", expect: ">=1.0", source: "text", pattern: "version\\s+([0-9.]+)" },
  ]).length, 1);
});

test("required failures block, optional failures do not", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-pre-"));
  const game = { root, build: "41", prefixReady: true, library: root };
  const pack = basePack([
    { id: "build", type: "game-build", required: true, build: "42" },
    { id: "optional", type: "path-exists", required: false, path: "missing.file" },
  ]);
  const out = evaluatePreconditions({ pack, game, root, totalBytes: 10 });
  assert.equal(out.blocked, true);
  assert.equal(out.checks[0].status, "fail");
  assert.equal(out.checks[0].blocked, true);
  assert.equal(out.checks[1].blocked, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("manual checks pass only after confirmation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-pre-"));
  const pack = basePack([{ id: "dlc", type: "manual", required: true, title: "Own the DLC" }]);
  const game = { root, build: "42", prefixReady: true, library: root };
  assert.equal(evaluatePreconditions({ pack, game, root, totalBytes: 1 }).blocked, true);
  const confirmed = evaluatePreconditions({ pack, game, root, totalBytes: 1, confirmed: { dlc: {} } });
  assert.equal(confirmed.blocked, false);
  assert.equal(confirmed.checks[0].status, "pass");
  fs.rmSync(root, { recursive: true, force: true });
});

test("unknown values can be allowed by the pack author", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-pre-"));
  const pack = basePack([{ id: "space", type: "disk-free", required: true, allowUnknown: true }]);
  const game = { root, build: "42", prefixReady: true, library: root };
  const original = fs.statfsSync;
  fs.statfsSync = () => { const err = new Error("no statfs"); err.code = "ENOSYS"; throw err; };
  try {
    const out = evaluatePreconditions({ pack, game, root, totalBytes: 1 });
    assert.equal(out.checks[0].status, "unknown");
    assert.equal(out.blocked, false);
  } finally {
    fs.statfsSync = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
