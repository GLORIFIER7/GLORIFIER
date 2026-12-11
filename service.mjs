// @ts-check
import * as composerNode from "@prisma/composer/node";
import { compute, rawPostgres } from "@prisma/composer-prisma-cloud";

// The build output is a CommonJS bundle that the Compute runtime executes with
// Bun, whose `require()` of an ESM module does not set `__esModule`, so
// esbuild's interop hands back the module namespace instead of the default
// export. Pick the build adapter out of whichever shape arrives; under native
// ESM this is simply the default import.
const nodeModule = /** @type {any} */ (composerNode);
const node = nodeModule.default?.default ?? nodeModule.default;

export default compute({
  name: "glorifier",
  deps: { db: rawPostgres() },
  build: node({ module: import.meta.url, dir: "dist", entry: "server.cjs", dependencies: "external" }),
});
