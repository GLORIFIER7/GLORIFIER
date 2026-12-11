// @ts-check
import { appRoot } from "@prisma/composer";
import { rawPostgres } from "@prisma/composer-prisma-cloud";
import glorifierService from "./service.mjs";
import glorifierDatabricksReleaseEvidenceService from "./integrations/databricks/release-evidence/service.mjs";

export default appRoot("glorifier", ({ provision }) => {
  const db = provision(rawPostgres({ name: "db" }));
  provision(glorifierService, { deps: { db } });
  provision(glorifierDatabricksReleaseEvidenceService, { id: "glorifierdatabricksreleaseevidence" });
});
