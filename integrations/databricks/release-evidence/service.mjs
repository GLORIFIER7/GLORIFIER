// @ts-check
import node from "@prisma/composer/node";
import { compute } from "@prisma/composer-prisma-cloud";

export default compute({
  name: "glorifier-databricks-release-evidence",
  deps: {},
  build: node({ module: import.meta.url, entry: "server.mjs", dependencies: "external" }),
});
