import * as NodeFS from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as NodePath from "node:path";

const sourceDirectories = ["lib", "schema"];
const relativeTypeScriptSpecifier = /(\b(?:from|import)\s*\(?\s*)(["'])(\.{1,2}\/[^"'\n]*?)\.ts\2/g;

const isRuntimeSource = (file: string) =>
  file.endsWith(".json") || (file.endsWith(".ts") && !/\.test(?:-support)?\.ts$/.test(file));

/**
 * The JavaScript that `dist/` holds: every runtime source in `lib/` and `schema/`, with types
 * stripped and relative `.ts` imports pointed at `.js`. Node strips no types under
 * `node_modules`, so a package installed from Git loads this instead of the sources.
 */
export const distFiles = (root: string): ReadonlyMap<string, string> =>
  new Map(
    sourceDirectories
      .flatMap((directory) =>
        NodeFS.readdirSync(NodePath.join(root, directory), { encoding: "utf8", recursive: true }).map(
          (file) => NodePath.join(directory, file),
        ),
      )
      .filter(isRuntimeSource)
      .sort()
      .map((file) => {
        const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
        return file.endsWith(".json")
          ? [file, source]
          : [
              file.replace(/\.ts$/, ".js"),
              stripTypeScriptTypes(source).replace(relativeTypeScriptSpecifier, "$1$2$3.js$2"),
            ];
      }),
  );

if (import.meta.main) {
  const dist = NodePath.join(import.meta.dirname, "dist");
  NodeFS.rmSync(dist, { force: true, recursive: true });
  for (const [file, text] of distFiles(import.meta.dirname)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dist, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dist, file), text, { mode: text.startsWith("#!") ? 0o755 : 0o644 });
  }
}
