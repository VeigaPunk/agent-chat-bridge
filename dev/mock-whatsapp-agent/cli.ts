/**
 * Runs the mock WhatsApp agent server and connects stdin to it, so a message
 * typed here appears to the bridge as a message from the agent's creator.
 *
 * The token below is not a secret: it only works with this local mock.
 */

import { createInterface } from "node:readline";

import { startMockWhatsAppAgentServer } from "./server.ts";

const TOKEN = "mock-whatsapp-agent-dev-token";
const DEFAULT_PORT = 8787;

// Another program may already be using the default port, so it can be changed:
//   MOCK_WHATSAPP_PORT=8790 npm run mock:whatsapp
const PORT = Number(process.env.MOCK_WHATSAPP_PORT ?? DEFAULT_PORT);

async function main(): Promise<void> {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error("MOCK_WHATSAPP_PORT must be a port number between 1 and 65535.");
  }
  const server = await startMockWhatsAppAgentServer({
    token: TOKEN,
    port: PORT,
    onSent: (message) => {
      console.log(`agent> ${message.text}`);
    },
  });

  console.log(`Mock WhatsApp agent server listening on ${server.url}`);
  console.log("Put these lines in .env to point the bridge at it:");
  console.log(`WHATSAPP_AGENT_TOKEN=${TOKEN}`);
  console.log(`WHATSAPP_AGENT_BASE_URL=${server.url}`);
  console.log("The token is not a secret; it only works with this local mock.");
  console.log("Type a line to send it as the creator. Ctrl-C quits.");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let stopping = false;

  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    rl.close();
    server.close().catch((error: unknown) => {
      console.error(`Could not close the mock server: ${String(error)}`);
      process.exitCode = 1;
    });
  };

  rl.on("line", (line) => {
    if (line.trim() !== "") server.injectText(line);
  });
  rl.on("close", stop);
  rl.on("SIGINT", stop);
  process.on("SIGINT", stop);
}

main().catch((error: unknown) => {
  if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Stop the program using it, or pick another port: ` +
        "MOCK_WHATSAPP_PORT=8790 npm run mock:whatsapp",
    );
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
});
