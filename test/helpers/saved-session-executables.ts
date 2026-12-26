import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.resolve("tsx/package.json"));
const { build } = require("esbuild") as typeof import("esbuild");

export interface SessionExecutables {
  holderPath: string;
  adapterChildPath: string;
}

export const testHolderSource = `
  import { ownTestHolder } from "./test/helpers/test-slot-holders.mjs";
  ownTestHolder();
  await import("./packages/bridge/src/slot-holder.ts");
`;

// Bundle current source before the tests start their process deadlines.
export async function bundleTestExecutables(entries: Record<string, string>) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const cache = path.join(root, "cache");
  await fs.mkdir(cache, { recursive: true });
  // Node resolves the bundled entries' external packages from the checkout.
  const directory = await fs.mkdtemp(path.join(cache, "test-executables-"));
  const close = () => fs.rm(directory, { recursive: true, force: true });
  const results = await Promise.allSettled(Object.entries(entries).map(([name, contents]) => build({
    stdin: { contents, resolveDir: root, sourcefile: name, loader: "js" },
    outfile: path.join(directory, name), bundle: true, platform: "node", format: "esm", target: "node22",
    packages: "external", alias: { "@seam/adapters": path.join(root, "packages/adapters/src") },
    sourcemap: "inline", logLevel: "silent",
  })));
  const failures = results.filter(result => result.status === "rejected");
  if (failures.length) {
    await close();
    throw new AggregateError(failures.map(result => result.reason), "could not bundle test executables");
  }
  return { directory, close };
}

export async function prepareSessionExecutables() {
  const { directory, close } = await bundleTestExecutables({
    "slot-holder-source.mjs": testHolderSource,
    "adapter-child-source.mjs": 'await import("./packages/bridge/src/adapter-child.ts");',
    "adapter-child-legacy.mjs": String.raw`
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, ...args) => {
        const text = String(chunk).replace(/,"reconcileSupported":true/g, "");
        return write(text, ...args);
      };
      await import("./packages/bridge/src/adapter-child.ts");`,
  });
  return {
    holderPath: path.join(directory, "slot-holder-source.mjs"),
    adapterChildPath: path.join(directory, "adapter-child-source.mjs"),
    legacyAdapterChildPath: path.join(directory, "adapter-child-legacy.mjs"),
    close,
  };
}
