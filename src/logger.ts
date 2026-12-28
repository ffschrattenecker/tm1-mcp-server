import pino from "pino";
import type { TM1Config } from "./config.js";
import { traceLogBindings } from "./lib/trace-context.js";

// "Cookie"/"cookie" are defensive: the TM1SessionId travels as a Cookie header
// VALUE, which path-based redaction of the field name would miss. No code logs
// headers today, but a future logger.debug({ headers }) must not leak the session.
const SENSITIVE_FIELDS = [
  "password",
  "Authorization",
  "authorization",
  "TM1SessionId",
  "Cookie",
  "cookie",
  "clientSecret",
  "accessToken",
  "refreshToken",
  "httpToken",
  "apiKey",
  "camPassport",
  "proxy",
];
const MASK_VALUE = "***";

function redactPaths(): string[] {
  const paths: string[] = [];
  for (const field of SENSITIVE_FIELDS) {
    paths.push(field);
    paths.push(`*.${field}`);
    paths.push(`headers.${field}`);
    paths.push(`*.headers.${field}`);
    paths.push(`err.cause.${field}`);
  }
  return paths;
}

const FLUSH_TIMEOUT_MS = 2000;

type Sink = pino.DestinationStream & { flush(cb: () => void): void };

// Direct fd/file destination, no worker thread. sync:false keeps a stalled
// pipe from blocking the event loop. minLength:1 makes flush() wait for the
// pending write (with the default 0 it returns at once). A failed open or
// write disables only this sink; the server keeps running.
function sink(dest: number | string, onError: (err: Error) => void): Sink {
  const stream = pino.destination({ dest, sync: false, minLength: 1 });
  // pino's exit hook calls flushSync, which blocks on a full pipe. Shutdown
  // uses the bounded flushLogs() instead. On Windows a parent that keeps stderr
  // open but never reads it still stalls process.exit: Node waits for the
  // pending write.
  stream.flushSync = () => undefined;
  let disabled = false;
  stream.on("error", (err: Error) => {
    if (disabled) return;
    disabled = true;
    onError(err);
  });
  return {
    write(msg: string) {
      if (!disabled) stream.write(msg);
    },
    flush(cb: () => void) {
      if (disabled) cb();
      else stream.flush(() => cb());
    },
  };
}

// Waits for buffered lines to reach stderr and the log file, for at most
// timeoutMs. Call before process.exit. Never rejects.
export function flushLogs(
  logger: pino.Logger,
  timeoutMs = FLUSH_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    try {
      logger.flush(() => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export function createLogger(
  config: Pick<TM1Config, "logLevel" | "logFile">,
  // Test-only: inject an in-memory destination to assert on real output. When
  // omitted (production), logs go to stderr (+ optional file) directly.
  // Redaction is configured on the pino instance itself, so it applies to any
  // destination — tests that drive this function exercise the real mask config.
  destination?: pino.DestinationStream,
): pino.Logger {
  const options: pino.LoggerOptions = {
    level: config.logLevel,
    redact: {
      paths: redactPaths(),
      censor: MASK_VALUE,
    },
    mixin: () => traceLogBindings(),
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  if (destination) {
    return pino(options, destination);
  }

  // Always log to stderr so stdout stays clean for MCP stdio transport
  const stderr = sink(2, () => undefined); // fd 2 = stderr
  if (!config.logFile) {
    return pino(options, stderr);
  }

  const file = sink(config.logFile, (err) => {
    logger.warn({ err }, "TM1_LOG_FILE unusable, file logging disabled");
  });
  const streams = Object.assign(
    pino.multistream([
      { level: config.logLevel, stream: stderr },
      { level: config.logLevel, stream: file },
    ]),
    {
      // pino's logger.flush() needs flush() on the stream it writes to.
      flush(cb: () => void) {
        let pending = 2;
        const done = () => {
          if (--pending === 0) cb();
        };
        stderr.flush(done);
        file.flush(done);
      },
    },
  );
  const logger = pino(options, streams);
  return logger;
}
