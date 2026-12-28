// The logger reads LOG_LEVEL when it is first loaded, so .env has to be read
// before that. config.ts is the module index.ts loads first.
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, expect, it, vi } from "vitest";

const cwd = process.cwd();
const saved = process.env.LOG_LEVEL;
let dir: string | undefined;

afterEach(() => {
  process.chdir(cwd);
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = saved;
  vi.resetModules();
});

it("applies LOG_LEVEL from .env to the logger", async () => {
  dir = mkdtempSync(join(tmpdir(), "tb-env-"));
  writeFileSync(join(dir, ".env"), "LOG_LEVEL=debug\n");
  delete process.env.LOG_LEVEL;
  process.chdir(dir);
  vi.resetModules();

  await import("../src/config.js");
  const { default: logger } = await import("../src/lib/logger.js");
  expect(logger.level).toBe("debug");
});
