// Child process for tests/unit/logger.test.ts. Logs a fixed number of lines
// the way src/index.ts does on shutdown (last line, then flush, then exit).
import { createLogger, flushLogs } from "../../../src/logger.js";

const logFile = process.env.LOG_CHILD_FILE || undefined;
const lines = Number(process.env.LOG_CHILD_LINES ?? "3");

const logger = createLogger({ logLevel: "info", logFile });
for (let i = 0; i < lines; i++) {
  logger.info({ i }, `line ${i}`);
}
logger.info({ signal: "test" }, "Shutting down TM1 MCP Server");
await flushLogs(logger);
process.exit(0);
