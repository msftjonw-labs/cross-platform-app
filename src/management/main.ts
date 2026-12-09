import { startManagement } from "./app.ts";
import { openDashboard } from "./browser.ts";

await startManagement(process.env, openDashboard);
