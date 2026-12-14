import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "vitest";

import { distFiles } from "./build-dist.ts";
import packageJson from "./package.json" with { type: "json" };

const root = import.meta.dirname;
const dist = NodePath.join(root, "dist");

it("holds dist/ in sync with lib/ and schema/; run `npm run dist` after a change", () => {
  const onDisk = new Map(
    NodeFS.readdirSync(dist, { encoding: "utf8", recursive: true })
      .filter((file) => NodeFS.statSync(NodePath.join(dist, file)).isFile())
      .sort()
      .map((file) => [file, NodeFS.readFileSync(NodePath.join(dist, file), "utf8")]),
  );
  expect(onDisk).toEqual(distFiles(root));
});

it("points each export's types at lib/ and its runtime at the matching dist/ file", () => {
  for (const [subpath, target] of Object.entries(packageJson.exports)) {
    if (typeof target === "string") {
      expect([subpath, target]).toEqual([subpath, expect.stringMatching(/^\.\/(?:lib\/.*|package)\.json$/)]);
      continue;
    }
    expect([subpath, target.default]).toEqual([
      subpath,
      `./dist/${target.types.slice(2).replace(/\.ts$/, ".js")}`,
    ]);
  }
});

it("ships prebuilt files without triggering npm's Git dependency build step", () => {
  for (const script of ["build", "prepare", "prepack", "preinstall", "install", "postinstall"]) {
    expect(packageJson.scripts).not.toHaveProperty(script);
  }
});
