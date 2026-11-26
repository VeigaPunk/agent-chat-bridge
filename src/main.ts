/**
 * Entry point: read the configuration, start every enabled channel and keep
 * running until the process is asked to stop.
 *
 * Exit codes:
 *   0  stopped on request (Ctrl-C, SIGTERM)
 *   1  unexpected failure; restarting may help
 *   2  configuration problem (missing setting, rejected token); restarting
 *      will not help until the configuration is fixed
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { createBridge } from "./bridge.ts";
import { createTelegramChannel } from "./channels/telegram.ts";
import { createWhatsAppAgentChannel } from "./channels/whatsapp-agent.ts";
import { loadConfig } from "./config.ts";
import { createFileHistoryStore } from "./history.ts";
import { createLogger } from "./log.ts";
import { createAnthropicBackend } from "./model/anthropic.ts";
import { FatalChannelError } from "./types.ts";
import type { Channel, Config } from "./types.ts";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_CONFIG = 2;

function buildChannels(config: Config): Channel[] {
  const channels: Channel[] = [];
  if (config.whatsappAgent) {
    channels.push(
      createWhatsAppAgentChannel({
        token: config.whatsappAgent.token,
        baseUrl: config.whatsappAgent.baseUrl,
        stateDir: join(config.dataDir, "whatsapp-agent"),
        logger: createLogger("whatsapp-agent"),
      }),
    );
  }
  if (config.telegram) {
    channels.push(
      createTelegramChannel({
        token: config.telegram.token,
        baseUrl: config.telegram.baseUrl,
        allowedUserIds: config.telegram.allowedUserIds,
        logger: createLogger("telegram"),
      }),
    );
  }
  return channels;
}

async function main(): Promise<number> {
  const logger = createLogger("main");

  let config: Config;
  try {
    // Values already in the environment win over the ones in `.env`.
    if (existsSync(".env")) process.loadEnvFile(".env");
    config = loadConfig(process.env);
  } catch (error) {
    // The message lists every problem on its own line, so print it as it is.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_CONFIG;
  }

  const handler = createBridge({
    model: createAnthropicBackend(config.anthropic),
    history: createFileHistoryStore({
      dir: join(config.dataDir, "history"),
      maxTurns: config.historyMaxTurns,
    }),
    logger: createLogger("bridge"),
  });
  const channels = buildChannels(config);

  const shutdown = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    process.once(name, () => {
      logger.info("stopping", { signal: name });
      shutdown.abort();
    });
  }

  logger.info("started", {
    channels: channels.map((channel) => channel.name).join(","),
    model: config.anthropic.model,
  });

  // A channel that cannot continue stops the whole process. Running with half
  // of the configured channels silently missing is harder to notice than an exit.
  let exitCode = EXIT_OK;
  await Promise.all(
    channels.map(async (channel) => {
      try {
        await channel.run(handler, shutdown.signal);
      } catch (error) {
        const fatal = error instanceof FatalChannelError;
        logger.error("channel stopped", {
          channel: channel.name,
          reason: error instanceof Error ? error.message : String(error),
        });
        exitCode = Math.max(exitCode, fatal ? EXIT_CONFIG : EXIT_FAILURE);
        shutdown.abort();
      }
    }),
  );

  logger.info("stopped", { exitCode });
  return exitCode;
}

process.exitCode = await main();
