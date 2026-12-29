import path from "path";
import fs from "fs";
import { zipSync } from "fflate";

const ALLOWED_APP_EXTENSIONS = new Set([".apk", ".aab", ".ipa", ".zip"]);
// Never part of a flow workspace. Other folder names (build, dist, ...) can
// hold flows, so they are read like any other folder.
const IGNORED_FLOW_DIRS = new Set([".git", "node_modules"]);
// Guards against a flowsPath that points at a whole repository or disk, set
// far above any real flow workspace.
const MAX_FLOW_DEPTH = 25;
const MAX_FLOW_FILES = 2000;
const MAX_FLOW_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_BYTES = 200 * 1024 * 1024;

export function validateAppPath(input: string): string {
  const resolved = path.resolve(input);
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_APP_EXTENSIONS.has(ext)) {
    throw new Error(
      `Only ${[...ALLOWED_APP_EXTENSIONS].join(", ")} files may be uploaded (got "${ext || "no extension"}")`
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`File not found or not readable: ${resolved}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Path is not a regular file: ${resolved}`);
  }
  return resolved;
}

// Collect all .yaml/.yml files under a directory (recursively), preserving
// relative paths so runFlow/runScript references between flows keep working.
export function collectYamlFiles(
  dir: string,
  baseDir: string,
  out: Record<string, Uint8Array>,
  state = { count: 0, bytes: 0 },
  depth = 0
) {
  if (depth > MAX_FLOW_DEPTH) {
    throw new Error(
      `Folders under ${baseDir} are nested more than ${MAX_FLOW_DEPTH} levels deep. Point flowsPath at your Maestro flows directory.`
    );
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_FLOW_DIRS.has(entry.name)) continue;
      collectYamlFiles(full, baseDir, out, state, depth + 1);
    } else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
      state.count++;
      if (state.count > MAX_FLOW_FILES) {
        throw new Error(
          `Too many YAML files in ${baseDir} (limit ${MAX_FLOW_FILES}). Point flowsPath at your Maestro flows directory, not the entire repository.`
        );
      }
      const stat = fs.statSync(full);
      state.bytes += stat.size;
      if (state.bytes > MAX_FLOW_BYTES) {
        throw new Error(
          `Total YAML flow size in ${baseDir} exceeds ${MAX_FLOW_BYTES / (1024 * 1024)} MB limit.`
        );
      }
      out[path.relative(baseDir, full).split(path.sep).join("/")] = fs.readFileSync(full);
    }
  }
}

export function buildFlowsZip(args: {
  flowsPath?: string;
  flows?: Array<{ fileName: string; content: string }>;
}): Buffer {
  if (args.flows && args.flows.length > 0) {
    const files: Record<string, Uint8Array> = {};
    for (const flow of args.flows) {
      const name = flow.fileName.replace(/\\/g, "/").replace(/^\/+/, "");
      if (name.includes("..") || !/\.ya?ml$/i.test(name)) {
        throw new Error(
          `Invalid flow file name "${flow.fileName}" — must be a relative .yaml/.yml path`
        );
      }
      files[name] = new TextEncoder().encode(flow.content);
    }
    return Buffer.from(zipSync(files));
  }

  if (!args.flowsPath) {
    throw new Error("Provide either flowsPath (a directory or .zip) or inline flows");
  }
  const resolved = path.resolve(args.flowsPath);
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    if (path.extname(resolved).toLowerCase() !== ".zip") {
      throw new Error("flowsPath must be a directory of YAML flows or a .zip file");
    }
    if (stat.size > MAX_ZIP_BYTES) {
      throw new Error(`Flow archive exceeds ${MAX_ZIP_BYTES / (1024 * 1024)} MB limit`);
    }
    return fs.readFileSync(resolved);
  }
  if (!stat.isDirectory()) {
    throw new Error("flowsPath must be a directory of YAML flows or a .zip file");
  }
  const files: Record<string, Uint8Array> = {};
  collectYamlFiles(resolved, resolved, files);
  if (Object.keys(files).length === 0) {
    throw new Error(`No .yaml/.yml flow files found in ${resolved}`);
  }
  return Buffer.from(zipSync(files));
}
