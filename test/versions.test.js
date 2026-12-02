const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  compareVersions, isVersionRequirement, parseFileVersion, readFileVersion, readTextVersion, readVersion, shortVersion, satisfiesVersion,
} = require("../dist/src/versions");
const { buildPe } = require("../test-support/pe");

function write(file, body, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  if (mode) fs.chmodSync(file, mode);
}

test("version requirements cover exact, minimum, ranges, and wildcards", () => {
  assert.equal(satisfiesVersion("5.4.19.0", "=5.4.19"), true);
  assert.equal(satisfiesVersion("5.4.19.0", "5.4.19"), true);
  assert.equal(satisfiesVersion("5.4.20.0", "5.4.19"), false);
  assert.equal(satisfiesVersion("5.4.20.0", ">=5.4.19"), true);
  assert.equal(satisfiesVersion("5.4.20.0", ">= 5.4.19"), true);
  assert.equal(satisfiesVersion("5.4.18.0", ">=5.4.19"), false);
  assert.equal(satisfiesVersion("2020.3.26.39092", ">=2020.3.26 <2021.0.0"), true);
  assert.equal(satisfiesVersion("2021.1.1", ">=2020.3.26 <2021.0.0"), false);
  assert.equal(satisfiesVersion("1.9.0", "^1.2.3"), true);
  assert.equal(satisfiesVersion("2.0.0", "^1.2.3"), false);
  assert.equal(satisfiesVersion("1.2.9", "~1.2.3"), true);
  assert.equal(satisfiesVersion("1.3.0", "~1.2.3"), false);
  assert.equal(satisfiesVersion("1.9.0", "~1"), true);
  assert.equal(satisfiesVersion("2.0.0", "~1"), false);
  assert.equal(satisfiesVersion("0.2.5", "^0.2.3"), true);
  assert.equal(satisfiesVersion("0.3.0", "^0.2.3"), false);
  assert.equal(satisfiesVersion("0.0.3", "^0.0.3"), true);
  assert.equal(satisfiesVersion("0.0.4", "^0.0.3"), false);
  assert.equal(satisfiesVersion("5.4.9", "5.4.x"), true);
  assert.equal(satisfiesVersion("5.5.0", "5.4.x"), false);
  assert.equal(satisfiesVersion("1.2.3", "1.2.3 || 2.0.0"), true);
  assert.equal(compareVersions("4.6.57", "4.6.57.0"), 0);
  assert.equal(shortVersion("2020.3.26.39092"), "2020.3.26");
  assert.equal(isVersionRequirement(">=5.4.19"), true);
  assert.equal(isVersionRequirement("not a version"), false);
});

test("PE version resources are read without Windows or Wine", () => {
  const buffer = buildPe({ fileVersion: "2020.3.26.1234", productVersion: "2021.1.2.3" });
  assert.equal(parseFileVersion(buffer), "2020.3.26.1234");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-pe-"));
  try {
    const file = path.join(dir, "fake.dll");
    fs.writeFileSync(file, buffer);
    assert.equal(readFileVersion(file), "2020.3.26.1234");
    assert.equal(readFileVersion(path.join(dir, "missing.dll")), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("text versions search ASCII and UTF-16LE and use the capture group", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modsync-version-text-"));
  try {
    const ascii = path.join(dir, "ascii.txt");
    write(ascii, "Mono JIT compiler version 5.11.0\n");
    assert.equal(readTextVersion(ascii, "version\\s+([0-9.]+)"), "5.11.0");

    const utf16 = path.join(dir, "utf16.txt");
    write(utf16, Buffer.from("UnityPlayer 2020.3.26\0", "utf16le"));
    assert.equal(readTextVersion(utf16, "UnityPlayer\\s+([0-9.]+)"), "2020.3.26");

    assert.deepEqual(readVersion(ascii, { source: "auto", pattern: "version\\s+([0-9.]+)" }), {
      version: "5.11.0",
      source: "text",
    });
    assert.equal(readVersion(ascii, { source: "file" }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
