import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";

import { expect, it } from "@effect/vitest";
import packageJson from "../package.json" with { type: "json" };

it("device-mcp: runs the built CLI on Node", () => {
  const bin = join(import.meta.dirname, "..", packageJson.bin["device-mcp"]);
  accessSync(bin, constants.X_OK);
  const result = spawnSync(process.execPath, [bin], {
    encoding: "utf8",
  });
  expect(result.stderr).toBe("Usage: device-mcp serve --base-dir <dir>\n");
  expect(result.status).toBe(1);
});
