import { writeFile } from "node:fs/promises";
import { openapi } from "../integrations/openapi.js";

await writeFile(new URL("../../../docs/integration-api.openapi.json", import.meta.url), JSON.stringify(openapi, null, 2) + "\n");
