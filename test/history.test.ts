import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";

import { createFileHistoryStore } from "../src/history.ts";
import type { ChatTurn } from "../src/types.ts";

const user = (content: string): ChatTurn => ({ role: "user", content });
const assistant = (content: string): ChatTurn => ({ role: "assistant", content });

/** Run a test body with a fresh temporary directory, cleaned up afterwards. */
async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "agent-chat-bridge-history-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Where the store should keep a key's file. This mirrors src/history.ts so a
 * test can place a broken file exactly where the store will look for it.
 */
function historyFile(dir: string, key: string): string {
  return join(dir, `${createHash("sha256").update(key).digest("hex")}.json`);
}

test("an unknown key loads an empty history", async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 10 });
    assert.deepEqual(await store.load("telegram:42"), []);
  });
});

test("the history directory is created on first write", async () => {
  await withTempDir(async (root) => {
    // Two levels deep, so recursive creation is really needed.
    const dir = join(root, "data", "history");
    const store = createFileHistoryStore({ dir, maxTurns: 10 });

    await store.append("telegram:42", [user("hello")]);

    assert.deepEqual(await store.load("telegram:42"), [user("hello")]);
  });
});

test("history survives a restart of the process", async () => {
  await withTempDir(async (dir) => {
    const turns = [user("hello"), assistant("hi there")];
    const first = createFileHistoryStore({ dir, maxTurns: 10 });
    await first.append("telegram:42", turns);

    // A new store instance on the same directory stands in for a restart:
    // it must read the data back from disk, not from memory.
    const reopened = createFileHistoryStore({ dir, maxTurns: 10 });
    assert.deepEqual(await reopened.load("telegram:42"), turns);
  });
});

test("an odd cap keeps the newest turns and starts with a user turn", async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 3 });
    await store.append("telegram:1", [user("first"), assistant("first answer")]);
    await store.append("telegram:1", [user("second"), assistant("second answer")]);

    // Four turns were written but only three fit. Keeping the last three
    // would start with an assistant turn, so the oldest one is dropped too.
    assert.deepEqual(await store.load("telegram:1"), [
      user("second"),
      assistant("second answer"),
    ]);
  });
});

test("a cap that lines up with the stored turns keeps exactly that many", async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 4 });
    await store.append("telegram:1", [user("one"), assistant("1")]);
    await store.append("telegram:1", [user("two"), assistant("2")]);
    await store.append("telegram:1", [user("three"), assistant("3")]);

    assert.deepEqual(await store.load("telegram:1"), [
      user("two"),
      assistant("2"),
      user("three"),
      assistant("3"),
    ]);
  });
});

test("two conversations are isolated and clearing one leaves the other", async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 10 });
    const alice = [user("alice asks"), assistant("alice gets")];
    const bob = [user("bob asks"), assistant("bob gets")];
    await store.append("telegram:alice", alice);
    await store.append("telegram:bob", bob);

    await store.clear("telegram:alice");

    assert.deepEqual(await store.load("telegram:alice"), []);
    assert.deepEqual(await store.load("telegram:bob"), bob);

    // Clearing an already empty conversation is not an error.
    await store.clear("telegram:alice");
  });
});

test("keys unsafe as file names work and create files only inside the directory", async () => {
  await withTempDir(async (root) => {
    const dir = join(root, "data");
    const store = createFileHistoryStore({ dir, maxTurns: 10 });
    const keys = [
      "telegram:../../etc/passwd",
      "whatsapp:12/34",
      "telegram:user:name",
      "telegram:😀 ünïcode",
    ];

    for (const key of keys) {
      await store.append(key, [user(`hello ${key}`)]);
    }
    for (const key of keys) {
      assert.deepEqual(await store.load(key), [user(`hello ${key}`)]);
    }

    // Nothing was written next to the data directory: every key was hashed
    // into a plain file name instead of being used as a path.
    assert.deepEqual(await readdir(root), ["data"]);
    const names = await readdir(dir);
    assert.equal(names.length, keys.length);
    for (const name of names) {
      assert.match(name, /^[0-9a-f]{64}\.json$/);
      assert.equal((await stat(join(dir, name))).isFile(), true);
    }
  });
});

test("invalid JSON loads as empty, is moved aside and keeps its content", async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 10 });
    const key = "telegram:bad-json";
    const broken = "{not json";
    await mkdir(dir, { recursive: true });
    await writeFile(historyFile(dir, key), broken);

    assert.deepEqual(await store.load(key), []);

    const corruptName = (await readdir(dir)).find((name) =>
      name.startsWith(`${basename(historyFile(dir, key))}.corrupt-`),
    );
    assert.ok(corruptName, "expected the broken file to be moved aside");
    // The old file is kept for inspection, not deleted.
    assert.equal(await readFile(join(dir, corruptName), "utf8"), broken);

    // The chat can continue: an append now starts a fresh history.
    await store.append(key, [user("fresh start")]);
    assert.deepEqual(await store.load(key), [user("fresh start")]);
  });
});

test("a wrong shape loads as empty and is moved aside", async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 10 });
    const keys = ["telegram:not-array", "telegram:bad-turn"];
    await mkdir(dir, { recursive: true });
    await writeFile(historyFile(dir, keys[0]!), JSON.stringify({ key: keys[0], turns: {} }));
    await writeFile(
      historyFile(dir, keys[1]!),
      JSON.stringify({
        key: keys[1],
        // One valid turn is not enough: every item must be a valid turn.
        turns: [user("kept"), { role: "system", content: "nope" }],
      }),
    );

    for (const key of keys) {
      assert.deepEqual(await store.load(key), []);
      assert.equal((await readdir(dir)).some((name) => name.includes(".corrupt-")), true);
      // The original path is gone, so the store will look at an empty history.
      assert.equal((await readdir(dir)).includes(basename(historyFile(dir, key))), false);
    }
  });
});

test("read failures other than a missing file are reported", async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 10 });
    // A directory where the history file should be makes readFile fail with
    // something other than ENOENT.
    await mkdir(historyFile(dir, "telegram:blocked"), { recursive: true });

    await assert.rejects(store.load("telegram:blocked"));
  });
});

test("history files are readable by the owner only", { skip: process.platform === "win32" }, async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 10 });
    await store.append("telegram:42", [user("hello"), assistant("hi")]);

    const info = await stat(historyFile(dir, "telegram:42"));
    assert.equal(info.mode & 0o777, 0o600);
  });
});

test("no temporary files are left behind", async () => {
  await withTempDir(async (dir) => {
    const store = createFileHistoryStore({ dir, maxTurns: 10 });
    await store.append("telegram:1", [user("one")]);
    await store.append("telegram:1", [assistant("answer")]);
    await store.append("telegram:2", [user("two")]);

    const leftovers = (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });
});

test("maxTurns must be a positive integer", async () => {
  await withTempDir(async (dir) => {
    assert.throws(() => createFileHistoryStore({ dir, maxTurns: 0 }), RangeError);
    assert.throws(() => createFileHistoryStore({ dir, maxTurns: 1.5 }), RangeError);
    assert.throws(() => createFileHistoryStore({ dir, maxTurns: -3 }), RangeError);
  });
});
