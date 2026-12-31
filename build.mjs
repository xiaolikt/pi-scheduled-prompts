import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Node cannot strip TypeScript in node_modules. Ship JS for standalone workers.
mkdirSync("dist", { recursive: true });
for (const module of ["worker", "restore", "background", "ledger", "schedule", "verify"]) {
	const source = readFileSync(module + ".ts", "utf8");
	const js = stripTypeScriptTypes(source).replace(/"(\.\/\w+)\.ts"/g, '"$1.js"');
	writeFileSync("dist/" + module + ".js", js);
}
