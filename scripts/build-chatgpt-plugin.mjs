#!/usr/bin/env node
// Builds the ZIP that is uploaded at https://platform.openai.com/plugins to
// list the hosted server in the ChatGPT directory (docs/mcp/directory-listing.md).
//
//   node scripts/build-chatgpt-plugin.mjs            check, then write releases/testingbot-chatgpt-<version>.zip
//   node scripts/build-chatgpt-plugin.mjs --check    check only
//   node scripts/build-chatgpt-plugin.mjs --submit   also fail on what the upload accepts but the review
//                                                    needs (the demo video URL)
//
// This package is separate from plugins/testingbot, which runs the local
// server with an API key. OpenAI takes only a hosted server with OAuth.
//
// The limits are OpenAI's (developers.openai.com/plugins/deploy/submission,
// read 2026-12-24). Reviewer credentials never go in here: OpenAI rejects them,
// and they are typed into the dashboard.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { zipSync } from "fflate";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_DIR = resolve(repoRoot, "plugins/chatgpt");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

const ajv = new Ajv2020({ strict: false, allErrors: true });
const schema = (name) =>
  ajv.compile(readJson(resolve(repoRoot, `scripts/schemas/agent-plugins-${name}.schema.json`)));
const validatePlugin = schema("plugin");
const validateMcp = schema("mcp");

const FORBIDDEN_KEYS = [
  "headers",
  "apps",
  "hooks",
  "test_credentials",
  "reviewer_instructions",
  "clientSecret",
  "client_secret",
];

function isHttps(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

function walkKeys(value, path, visit) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    visit(key, `${path}.${key}`);
    walkKeys(child, `${path}.${key}`, visit);
  }
}

function pngSize(buffer) {
  const isPng = buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47;
  return isPng ? [buffer.readUInt32BE(16), buffer.readUInt32BE(20)] : null;
}

// Everything wrong with the package. `errors` fail the build; `todo` is what
// can wait until the submission.
export function checkPackage(plugin, mcp, readAsset) {
  const errors = [];
  const todo = [];
  const need = (ok, message) => ok || errors.push(message);
  const text = (value, max, name) =>
    need(
      typeof value === "string" && value.trim() && value.length <= max,
      `${name}: 1-${max} characters, has ${value?.length ?? 0}`
    );

  if (!validatePlugin(plugin)) errors.push(`plugin.json: ${ajv.errorsText(validatePlugin.errors)}`);

  // OpenAI requires `extensions` on the server entry, which the published
  // Agent Plugins 1.0.0 schema doesn't allow; validate the rest without it.
  const portable = structuredClone(mcp);
  for (const server of Object.values(portable.mcpServers ?? {})) delete server.extensions;
  if (!validateMcp(portable)) errors.push(`mcp.json: ${ajv.errorsText(validateMcp.errors)}`);

  for (const [file, data] of [
    ["plugin.json", plugin],
    ["mcp.json", mcp],
  ])
    walkKeys(data, file, (key, path) =>
      need(!FORBIDDEN_KEYS.includes(key), `${path} is not allowed in the ZIP`)
    );

  need(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(plugin.name), "name: lowercase letters, digits, hyphens");
  need(/^\d+\.\d+\.\d+$/.test(plugin.version), "version: must be semver");
  text(plugin.description, 4000, "description");
  need((plugin.keywords ?? []).length <= 25, "keywords: at most 25");

  const openai = plugin.extensions?.["com.openai"] ?? {};
  const ui = openai.interface ?? {};
  text(ui.displayName, 30, "displayName");
  need(!/\b(mcp|plugin)\b/i.test(ui.displayName), "displayName: no 'MCP' or 'plugin'");
  text(ui.shortDescription, 30, "shortDescription");
  text(ui.longDescription, 4000, "longDescription");
  text(ui.developerName, 80, "developerName");
  text(ui.category, 80, "category");
  for (const key of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) {
    text(ui[key], 1024, key);
    need(isHttps(ui[key]), `${key}: must be an HTTPS URL`);
  }
  const prompts = [ui.defaultPrompt ?? []].flat();
  need(
    prompts.length <= 3 && new Set(prompts).size === prompts.length,
    "defaultPrompt: at most 3, unique"
  );
  prompts.forEach((p, i) => text(p, 128, `defaultPrompt[${i}]`));

  for (const key of ["logo", "composerIcon"]) {
    if (!/^\.\/assets\/[^.][^/]*\.png$/.test(ui[key] ?? "")) {
      errors.push(`${key}: a ./assets/<name>.png path in the package`);
      continue;
    }
    let file;
    try {
      file = readAsset(ui[key]);
    } catch {
      errors.push(`${key}: ${ui[key]} is not in the package`);
      continue;
    }
    const size = pngSize(file);
    need(
      size && size[0] === size[1] && size[0] >= 48 && size[0] <= 4096 && file.length <= 5 << 20,
      `${key}: must be a square PNG, 48-4096 px, at most 5 MiB`
    );
  }

  const servers = Object.values(mcp.mcpServers ?? {});
  need(servers.length === 1, "mcp.json: exactly one server");
  for (const server of servers) {
    need(isHttps(server.url), "mcp.json url: must be HTTPS");
    const auth = server.extensions?.["com.openai"]?.auth ?? {};
    need(["oauth", "mixed"].includes(auth.type), "auth.type: oauth or mixed");
    need(isHttps(auth.authorizationUrl), "auth.authorizationUrl: must be HTTPS");
    need(isHttps(auth.tokenUrl), "auth.tokenUrl: must be HTTPS");
    need(
      auth.client?.mode === "cimd" && Object.keys(auth.client).length === 1,
      "auth.client: only { mode: 'cimd' }"
    );
  }

  const review = openai.review ?? {};
  const { positive = [], negative = [] } = review.test_cases ?? {};
  need(positive.length === 5, `review: 5 positive cases, has ${positive.length}`);
  need(negative.length === 3, `review: 3 negative cases, has ${negative.length}`);
  for (const [i, c] of positive.entries())
    for (const key of ["description", "prompt", "tools_triggered", "expected_behavior"])
      text(c[key], 4000, `positive[${i}].${key}`);
  for (const [i, c] of negative.entries())
    for (const key of ["description", "prompt", "expected_behavior"])
      text(c[key], 4000, `negative[${i}].${key}`);
  text(openai.publication?.release_notes, 4000, "release_notes");
  if (review.demo_recording_url === undefined)
    todo.push("review.demo_recording_url is missing: the review needs a video");
  else need(isHttps(review.demo_recording_url), "demo_recording_url: must be an HTTPS URL");

  return { errors, todo };
}

export function loadPackage(dir = PLUGIN_DIR) {
  return {
    plugin: readJson(join(dir, "plugin.json")),
    mcp: readJson(join(dir, "mcp.json")),
    readAsset: (assetPath) => {
      const resolved = resolve(dir, assetPath);
      const base = resolve(dir);
      if (!resolved.startsWith(base + sep)) {
        throw new Error(`Asset path escapes plugin directory: ${assetPath}`);
      }
      return readFileSync(resolved);
    },
  };
}

// Only what OpenAI reads. The README in the folder is for us.
export function packageFiles(dir = PLUGIN_DIR) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .filter((f) => ["plugin.json", "mcp.json"].includes(f) || /^assets\/[^.][^/]*$/.test(f))
    .sort();
}

function main(argv) {
  const { plugin, mcp, readAsset } = loadPackage();
  const { errors, todo } = checkPackage(plugin, mcp, readAsset);
  if (argv.includes("--submit")) errors.push(...todo.splice(0));
  for (const t of todo) console.warn(`before submitting: ${t}`);
  for (const e of errors) console.error(`error: ${e}`);
  if (errors.length) process.exit(1);
  if (argv.includes("--check")) return console.log("ChatGPT package: OK");

  const files = packageFiles();
  const zip = zipSync(
    Object.fromEntries(files.map((f) => [f, new Uint8Array(readFileSync(join(PLUGIN_DIR, f)))]))
  );
  const out = resolve(repoRoot, "releases", `testingbot-chatgpt-${plugin.version}.zip`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, zip);
  console.log(`${out} (${zip.length} bytes): ${files.join(", ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
