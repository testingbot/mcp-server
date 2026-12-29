import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

// src/device is meant to be lifted out as its own package one day. That only
// works while it needs nothing from the MCP server around it.
const dir = new URL("../../src/device/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
const PACKAGES = ["sharp", "undici"];

describe("src/device stands alone", () => {
  it.each(files)("%s imports only its own files and a few packages", (file) => {
    const source = readFileSync(new URL(file, dir), "utf8");
    const imported = [...source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((m) => m[1]);
    const foreign = imported.filter((i) => !/^\.\/[\w-]+\.js$/.test(i) && !PACKAGES.includes(i));
    expect(foreign).toEqual([]);
  });

  it.each(files)("%s does not name MCP tools", (file) => {
    const source = readFileSync(new URL(file, dir), "utf8");
    expect(source).not.toMatch(/getSession\w+|startSession|stopSession|getStorageFiles|getDevices/);
  });
});
