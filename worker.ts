import { worker } from "./background.ts";
await worker(process.argv[2]);
