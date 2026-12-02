"use strict";

/**
 * Build a tiny PE32 file with a VS_VERSIONINFO resource.
 *
 * The generic `component-version` reader does not need Windows or Wine; these
 * fixtures let the tests prove that on every platform. Only the bytes the
 * reader uses are filled in: DOS header, one section, resource directory, and
 * the fixed file version block.
 */

function align(value, boundary) {
  return Math.ceil(value / boundary) * boundary;
}

function subdirectory(offset) {
  return (0x80000000 | offset) >>> 0;
}

function versionParts(value) {
  const parts = String(value).split(".").map((part) => Number(part) & 0xffff);
  while (parts.length < 4) parts.push(0);
  return parts.slice(0, 4);
}

function versionBlock(fileVersion, productVersion) {
  const file = versionParts(fileVersion);
  const product = versionParts(productVersion || fileVersion);
  const buffer = Buffer.alloc(256);
  const key = "VS_VERSION_INFO";
  buffer.writeUInt16LE(256, 0);
  buffer.writeUInt16LE(52, 2);
  buffer.writeUInt16LE(0, 4);
  for (let i = 0; i < key.length; i++) buffer.writeUInt16LE(key.charCodeAt(i), 6 + i * 2);
  const fixed = align(6 + (key.length + 1) * 2, 4);
  buffer.writeUInt32LE(0xfeef04bd, fixed);
  buffer.writeUInt32LE(0x00010000, fixed + 4);
  buffer.writeUInt32LE(((file[0] << 16) | file[1]) >>> 0, fixed + 8);
  buffer.writeUInt32LE(((file[2] << 16) | file[3]) >>> 0, fixed + 12);
  buffer.writeUInt32LE(((product[0] << 16) | product[1]) >>> 0, fixed + 16);
  buffer.writeUInt32LE(((product[2] << 16) | product[3]) >>> 0, fixed + 20);
  buffer.writeUInt32LE(0x3f, fixed + 24);
  return buffer;
}

function buildPe({ fileVersion = "1.0.0.0", productVersion } = {}) {
  const data = versionBlock(fileVersion, productVersion);
  const resourceSize = 0x58 + data.length;
  const rawSize = align(resourceSize, 0x200);
  const buffer = Buffer.alloc(0x200 + rawSize);

  // DOS header.
  buffer.write("MZ", 0, "latin1");
  buffer.writeUInt32LE(0x80, 0x3c);

  // PE signature and COFF header.
  buffer.write("PE\u0000\u0000", 0x80, "latin1");
  const coff = 0x84;
  buffer.writeUInt16LE(0x014c, coff); // i386
  buffer.writeUInt16LE(1, coff + 2); // one section
  buffer.writeUInt16LE(0xe0, coff + 16); // PE32 optional header size
  buffer.writeUInt16LE(0x0102, coff + 18);

  const optional = coff + 20;
  buffer.writeUInt16LE(0x10b, optional);
  buffer.writeUInt32LE(16, optional + 92); // NumberOfRvaAndSizes
  const resourceDirectory = optional + 96 + 2 * 8;
  buffer.writeUInt32LE(0x1000, resourceDirectory);
  buffer.writeUInt32LE(resourceSize, resourceDirectory + 4);

  const section = optional + 0xe0;
  buffer.write(".rsrc", section, "latin1");
  buffer.writeUInt32LE(resourceSize, section + 8);
  buffer.writeUInt32LE(0x1000, section + 12);
  buffer.writeUInt32LE(rawSize, section + 16);
  buffer.writeUInt32LE(0x200, section + 20);
  buffer.writeUInt32LE(0x40000040, section + 36);

  // Resource directory: type 16 (RT_VERSION) -> name 1 -> language 0x409.
  const base = 0x200;
  buffer.writeUInt16LE(0, base + 12); // named entries
  buffer.writeUInt16LE(1, base + 14); // id entries
  buffer.writeUInt32LE(16, base + 16);
  buffer.writeUInt32LE(subdirectory(0x18), base + 20);

  buffer.writeUInt16LE(0, base + 0x18 + 12);
  buffer.writeUInt16LE(1, base + 0x18 + 14);
  buffer.writeUInt32LE(1, base + 0x18 + 16);
  buffer.writeUInt32LE(subdirectory(0x30), base + 0x18 + 20);

  buffer.writeUInt16LE(0, base + 0x30 + 12);
  buffer.writeUInt16LE(1, base + 0x30 + 14);
  buffer.writeUInt32LE(0x409, base + 0x30 + 16);
  buffer.writeUInt32LE(0x48, base + 0x30 + 20);

  buffer.writeUInt32LE(0x1000 + 0x58, base + 0x48);
  buffer.writeUInt32LE(data.length, base + 0x48 + 4);
  data.copy(buffer, base + 0x58);
  return buffer;
}

module.exports = { buildPe };
