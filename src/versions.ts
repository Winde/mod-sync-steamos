/**
 * Generic version reading and matching.
 *
 * The precondition engine uses this module for `component-version` checks:
 * game drivers choose *which* files to inspect and what version is required,
 * while this module only knows how to read a version and compare it.
 *
 * Supported readers:
 * - `file`: the Windows PE VS_VERSIONINFO resource (DLL/EXE file version).
 * - `text`: a regular expression over the file's ASCII or UTF-16LE text.
 * - `auto`: the PE version, then the text pattern when one is configured.
 *
 * None of the readers need Windows or Wine; they work on the bytes on disk,
 * so the same check runs on Windows, SteamOS, and a Linux server.
 */

import fs from "node:fs";

export type VersionSource = "auto" | "file" | "text";

export interface VersionReadOptions {
  source?: VersionSource;
  /** Regular expression with an optional capture group for the version. */
  pattern?: string;
}

export interface VersionReadResult {
  version: string;
  source: "file" | "text";
}

interface ParsedVersion {
  parts: number[];
  prerelease: string[];
}

const MAX_TEXT_BYTES = 64 * 1024 * 1024;

function parseVersion(value: unknown): ParsedVersion | null {
  const text = String(value == null ? "" : value).trim().replace(/^[vV]/, "");
  const match = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?/.exec(text);
  if (!match) return null;
  const parts = match[1].split(".").map((part) => Number(part));
  if (parts.some((part) => !Number.isSafeInteger(part) || part < 0)) return null;
  return {
    parts,
    prerelease: match[2] ? match[2].split(".") : [],
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const left = a[i];
    const right = b[i];
    if (left == null) return -1;
    if (right == null) return 1;
    const leftNumber = /^\d+$/.test(left) ? Number(left) : null;
    const rightNumber = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNumber != null && rightNumber != null) {
      if (leftNumber !== rightNumber) return leftNumber < rightNumber ? -1 : 1;
    } else if (leftNumber != null) {
      return -1;
    } else if (rightNumber != null) {
      return 1;
    } else if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

/** Compare two version strings numerically. Missing parts count as zero. */
export function compareVersions(a: unknown, b: unknown): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;
  const length = Math.max(left.parts.length, right.parts.length);
  for (let i = 0; i < length; i++) {
    const l = left.parts[i] || 0;
    const r = right.parts[i] || 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

interface Constraint {
  op: "" | "=" | "==" | "===" | "!=" | ">" | ">=" | "<" | "<=" | "^" | "~";
  version: string;
  wildcard: boolean;
}

function parseConstraint(text: string): Constraint | null {
  const match = /^\s*(>=|<=|!=|===|==|=|>|<|\^|~)?\s*[vV]?(\d+(?:\.(?:\d+|[xX*]))*)(-[0-9A-Za-z.-]+)?\s*$/.exec(text);
  if (!match) return null;
  const op = (match[1] || "") as Constraint["op"];
  const version = match[2];
  return {
    op,
    version,
    wildcard: /(?:^|\.)(?:[xX*])(?:$|\.)/.test(version),
  };
}

function clampParts(parts: number[], length: number): number[] {
  const out = parts.slice(0, length);
  while (out.length < length) out.push(0);
  return out;
}

function wildcardBounds(version: string): { lower: string; upper: string } | null {
  const pieces = version.split(".");
  const first = pieces.findIndex((piece) => /^[xX*]$/.test(piece));
  if (first < 0) return null;
  const fixed = pieces.slice(0, first).map(Number);
  if (!fixed.length) return null;
  const lower = fixed.concat(Array(pieces.length - fixed.length).fill(0)).join(".");
  const upperParts = fixed.slice();
  upperParts[upperParts.length - 1] += 1;
  return { lower, upper: upperParts.join(".") };
}

/** Caret upper bound follows semver's 0.x rules. */
function caretUpper(version: string): string | null {
  const parsed = parseVersion(version);
  if (!parsed) return null;
  const [major, minor, patch] = parsed.parts;
  if (major > 0) return `${major + 1}.0.0`;
  if ((minor || 0) > 0) return `0.${(minor || 0) + 1}.0`;
  return `0.0.${(patch || 0) + 1}`;
}

/** Tilde upper bound: a single component bumps the major, more bump the minor. */
function tildeUpper(version: string): string | null {
  const parsed = parseVersion(version);
  if (!parsed) return null;
  if (parsed.parts.length <= 1) return `${parsed.parts[0] + 1}.0.0`;
  return `${parsed.parts[0]}.${(parsed.parts[1] || 0) + 1}.0`;
}

function requirementTokens(alternative: string): string[] {
  return alternative
    .replace(/(>=|<=|!=|===|==|=|>|<|\^|~)\s+/g, "$1")
    .replace(/\s*&&\s*/g, " ")
    .split(/[,\s]+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function satisfiesConstraint(actual: unknown, constraint: Constraint): boolean {
  const comparison = compareVersions(actual, constraint.version);
  if (constraint.wildcard) {
    const bounds = wildcardBounds(constraint.version);
    if (!bounds) return false;
    const lower = compareVersions(actual, bounds.lower) >= 0;
    const upper = compareVersions(actual, bounds.upper) < 0;
    return lower && upper;
  }
  switch (constraint.op) {
    case "!=": return comparison !== 0;
    case ">": return comparison > 0;
    case ">=": return comparison >= 0;
    case "<": return comparison < 0;
    case "<=": return comparison <= 0;
    case "^": {
      const upper = caretUpper(constraint.version);
      return comparison >= 0 && (!upper || compareVersions(actual, upper) < 0);
    }
    case "~": {
      const upper = tildeUpper(constraint.version);
      return comparison >= 0 && (!upper || compareVersions(actual, upper) < 0);
    }
    case "":
    case "=":
    case "==":
    case "===":
    default:
      return comparison === 0;
  }
}

/**
 * Does `actual` satisfy `requirement`?
 *
 * A requirement is one or more constraints, separated by commas or whitespace,
 * and alternatives separated by `||`. Examples:
 * `>=5.4.19`, `=4.6.57`, `>=2020.3.26 <2021.0.0`, `^1.2.3`, `1.2.x`.
 * A bare version means an exact match.
 */
export function satisfiesVersion(actual: unknown, requirement: unknown): boolean {
  const value = String(requirement == null ? "" : requirement).trim();
  if (!value) return false;
  for (const alternative of value.split("||")) {
    const tokens = requirementTokens(alternative);
    if (!tokens.length) continue;
    let matched = true;
    for (const token of tokens) {
      const constraint = parseConstraint(token);
      if (!constraint || !satisfiesConstraint(actual, constraint)) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** True when every token in at least one alternative is a valid constraint. */
export function isVersionRequirement(requirement: unknown): boolean {
  const value = String(requirement == null ? "" : requirement).trim();
  if (!value) return false;
  return value.split("||").some((alternative) => {
    const tokens = requirementTokens(alternative);
    return tokens.length > 0 && tokens.every((token) => !!parseConstraint(token));
  });
}

/** Return the first three numeric parts, useful for a stable minimum. */
export function shortVersion(value: unknown): string {
  const parsed = parseVersion(value);
  if (!parsed) return "";
  return clampParts(parsed.parts, 3).join(".");
}

function readU16(buffer: Buffer, offset: number): number {
  return offset >= 0 && offset + 2 <= buffer.length ? buffer.readUInt16LE(offset) : 0;
}

function readU32(buffer: Buffer, offset: number): number {
  return offset >= 0 && offset + 4 <= buffer.length ? buffer.readUInt32LE(offset) : 0;
}

interface Section {
  virtualAddress: number;
  virtualSize: number;
  rawPointer: number;
  rawSize: number;
}

function rvaToOffset(rva: number, sections: Section[]): number | null {
  for (const section of sections) {
    const size = Math.max(section.virtualSize, section.rawSize);
    if (rva >= section.virtualAddress && rva < section.virtualAddress + size) {
      return section.rawPointer + (rva - section.virtualAddress);
    }
  }
  return null;
}

interface ResourceEntry {
  id: number;
  offset: number;
}

function resourceEntries(buffer: Buffer, base: number, offset: number): ResourceEntry[] | null {
  const header = base + offset;
  if (header + 16 > buffer.length) return null;
  const named = readU16(buffer, header + 12);
  const ids = readU16(buffer, header + 14);
  const total = named + ids;
  if (total < 0 || total > 4096) return null;
  const entries: ResourceEntry[] = [];
  for (let i = 0; i < total; i++) {
    const entry = header + 16 + i * 8;
    if (entry + 8 > buffer.length) return null;
    entries.push({ id: readU32(buffer, entry), offset: readU32(buffer, entry + 4) });
  }
  return entries;
}

/**
 * Read the FileVersion from a PE VS_VERSIONINFO resource. Returns null for
 * non-PE files and for PE files without a version resource.
 */
export function parseFileVersion(buffer: Buffer): string | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 0x40) return null;
  if (buffer.toString("latin1", 0, 2) !== "MZ") return null;
  const peHeader = readU32(buffer, 0x3c);
  if (peHeader + 24 > buffer.length) return null;
  if (buffer.toString("latin1", peHeader, peHeader + 4) !== "PE\u0000\u0000") return null;

  const coff = peHeader + 4;
  const sectionCount = readU16(buffer, coff + 2);
  const optionalSize = readU16(buffer, coff + 16);
  const optional = coff + 20;
  const magic = readU16(buffer, optional);
  if (magic !== 0x10b && magic !== 0x20b) return null;

  const directoriesOffset = magic === 0x10b ? 92 : 108;
  const directoryCount = readU32(buffer, optional + directoriesOffset);
  if (directoryCount < 3) return null;
  const resourceRva = readU32(buffer, optional + directoriesOffset + 4 + 16);
  const resourceSize = readU32(buffer, optional + directoriesOffset + 4 + 20);
  if (!resourceRva || !resourceSize) return null;

  const sectionTable = optional + optionalSize;
  if (sectionTable + sectionCount * 40 > buffer.length) return null;
  const sections: Section[] = [];
  for (let i = 0; i < sectionCount; i++) {
    const entry = sectionTable + i * 40;
    sections.push({
      virtualAddress: readU32(buffer, entry + 12),
      virtualSize: readU32(buffer, entry + 8),
      rawPointer: readU32(buffer, entry + 20),
      rawSize: readU32(buffer, entry + 16),
    });
  }
  const resourceBase = rvaToOffset(resourceRva, sections);
  if (resourceBase == null) return null;

  const types = resourceEntries(buffer, resourceBase, 0);
  const versionType = types?.find((entry) => entry.id === 16);
  if (!versionType || !(versionType.offset & 0x80000000)) return null;
  const names = resourceEntries(buffer, resourceBase, versionType.offset & 0x7fffffff);
  if (!names?.length) return null;
  const name = names[0];
  if (!(name.offset & 0x80000000)) return null;
  const languages = resourceEntries(buffer, resourceBase, name.offset & 0x7fffffff);
  if (!languages?.length) return null;
  const language = languages[0];
  if (language.offset & 0x80000000) return null;

  const dataEntry = resourceBase + language.offset;
  if (dataEntry + 16 > buffer.length) return null;
  const dataRva = readU32(buffer, dataEntry);
  const dataSize = readU32(buffer, dataEntry + 4);
  const dataOffset = rvaToOffset(dataRva, sections);
  if (dataOffset == null) return null;
  const end = Math.min(buffer.length, dataOffset + dataSize);
  const signature = Buffer.from([0xbd, 0x04, 0xef, 0xfe]);
  for (let i = dataOffset; i + 20 <= end; i++) {
    if (buffer[i] !== signature[0] || buffer[i + 1] !== signature[1]
      || buffer[i + 2] !== signature[2] || buffer[i + 3] !== signature[3]) continue;
    const fileMS = readU32(buffer, i + 8);
    const fileLS = readU32(buffer, i + 12);
    return `${fileMS >>> 16}.${fileMS & 0xffff}.${fileLS >>> 16}.${fileLS & 0xffff}`;
  }
  return null;
}

export function readFileVersion(file: string): string | null {
  try {
    return parseFileVersion(fs.readFileSync(file));
  } catch {
    return null;
  }
}

/**
 * Read a version with a regular expression. The first capture group is used
 * when present; otherwise the whole match is. Both ASCII and UTF-16LE text are
 * searched, because Windows resources mix the two.
 */
export function readTextVersion(file: string, pattern: string): string | null {
  if (!pattern) return null;
  let expression: RegExp;
  try {
    expression = new RegExp(pattern);
  } catch {
    return null;
  }
  let buffer: Buffer;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    const limit = Math.min(stat.size, MAX_TEXT_BYTES);
    if (limit === stat.size) {
      buffer = fs.readFileSync(file);
    } else {
      const fd = fs.openSync(file, "r");
      try {
        buffer = Buffer.alloc(limit);
        fs.readSync(fd, buffer, 0, limit, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return null;
  }
  for (const text of [buffer.toString("latin1"), buffer.toString("utf16le")]) {
    const match = expression.exec(text);
    if (match) {
      const value = String(match[1] || match[0] || "").trim();
      if (value) return value;
    }
  }
  return null;
}

export function readVersion(file: string, options: VersionReadOptions = {}): VersionReadResult | null {
  const source = options.source || "auto";
  if (source !== "text") {
    const version = readFileVersion(file);
    if (version) return { version, source: "file" };
  }
  if (options.pattern && source !== "file") {
    const version = readTextVersion(file, options.pattern);
    if (version) return { version, source: "text" };
  }
  return null;
}
