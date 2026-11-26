/**
 * Minimal line logger.
 *
 * Privacy rule for every caller: log metadata only (ids, counts, lengths,
 * status codes). Never log message text, tokens or API keys.
 */

export type LogFields = Readonly<Record<string, string | number | boolean | undefined>>;

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export type LogSink = (line: string) => void;

const stderrSink: LogSink = (line) => {
  process.stderr.write(`${line}\n`);
};

function formatFields(fields: LogFields | undefined): string {
  if (!fields) return "";
  let out = "";
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) out += ` ${key}=${String(value)}`;
  }
  return out;
}

export function createLogger(scope: string, sink: LogSink = stderrSink): Logger {
  const write = (level: string, message: string, fields?: LogFields): void => {
    sink(`${new Date().toISOString()} ${level} [${scope}] ${message}${formatFields(fields)}`);
  };
  return {
    info: (message, fields) => write("INFO ", message, fields),
    warn: (message, fields) => write("WARN ", message, fields),
    error: (message, fields) => write("ERROR", message, fields),
  };
}
