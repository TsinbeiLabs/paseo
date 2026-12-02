import { OpenCode, type OpenCodeEvent, type SessionInfo } from "@opencode/client";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomic } from "../atomic-file.js";
import { importProviderSession, type ImportProviderSessionInput } from "./import-sessions.js";
import { selectOpenCodeService } from "./providers/opencode/v2/service-selection.js";
import { resolveExternalOpenCodeServer } from "./providers/opencode/v2/external-server.js";

/** Opt-in registration of new native main sessions, never a historical transcript scan. */
export async function startOpenCodeAutoImport(
  input: Omit<ImportProviderSessionInput, "request"> & {
    paseoHome: string;
    env?: Record<string, string | undefined>;
  },
) {
  const marker = path.join(input.paseoHome, "opencode-auto-import.json");
  let since: number;
  try {
    since = JSON.parse(await readFile(marker, "utf8")).since;
    if (!Number.isFinite(since)) throw new Error("Invalid OpenCode auto-import activation time");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    since = Date.now();
    await writeFileAtomic(marker, JSON.stringify({ since }));
  }
  const abort = new AbortController();
  const pending = new Set<string>();
  let connected = false;
  let scanning = false;
  let processing = false;
  let tasks: Promise<void>[] = [];

  function track(task: Promise<void>) {
    tasks.push(task);
    void task.finally(() => {
      tasks = tasks.filter((other) => other !== task);
    });
  }
  function candidate(info: SessionInfo) {
    return info.time.created >= since && !info.parentID && !info.time.archived;
  }
  async function run() {
    while (!abort.signal.aborted) {
      try {
        const selection = await selectOpenCodeService({
          explicit: resolveExternalOpenCodeServer({ ...process.env, ...input.env }),
          env: input.env,
        });
        if (selection.kind === "owned") {
          await delay(5_000, undefined, { signal: abort.signal });
          continue;
        }
        const server = selection.server;
        const connection = new AbortController();
        const signal = AbortSignal.any([abort.signal, connection.signal]);
        const client = OpenCode.make({
          baseUrl: server.url,
          headers: server.password
            ? {
                Authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`,
              }
            : {},
          fetch: (request, init) =>
            fetch(request, {
              ...init,
              signal: init?.signal
                ? AbortSignal.any([init.signal, signal])
                : AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            }),
        });
        async function scan() {
          if (scanning) return;
          scanning = true;
          try {
            let cursor: string | undefined;
            do {
              // Only metadata is read, one page at a time. Creation times cannot
              // terminate an updated-time ordered listing: an old chat may be active.
              const page = await client.session.list({ limit: 50, parentID: null, cursor });
              for (const info of page.data) if (candidate(info)) pending.add(info.id);
              cursor = page.cursor.next ?? undefined;
            } while (cursor && !abort.signal.aborted);
          } finally {
            scanning = false;
          }
        }
        async function flush() {
          if (processing || !connected) return;
          processing = true;
          try {
            const active = await client.session.active();
            for (const id of pending) {
              if (abort.signal.aborted) return;
              if (id in active) continue;
              try {
                const info = await client.session.get({ sessionID: id });
                if (
                  !candidate(info) ||
                  (
                    await input.agentStorage.listByProviderSession("opencode", id, {
                      includePreviousSessions: true,
                    })
                  ).length
                ) {
                  pending.delete(id);
                  continue;
                }
                // Model selections and system records do not make an empty tab
                // a conversation. Stop reading as soon as its first user prompt is found.
                let cursor: string | undefined;
                let conversation = false;
                do {
                  const page = await client.message.list({
                    sessionID: id,
                    order: "asc",
                    limit: 10,
                    cursor,
                  });
                  conversation = page.data.some((message) => message.type === "user");
                  cursor = page.cursor.next ?? undefined;
                } while (cursor && !conversation && !abort.signal.aborted);
                if (!conversation) {
                  pending.delete(id);
                  continue;
                }
                if (id in (await client.session.active())) continue;
                const result = await importProviderSession({
                  ...input,
                  request: {
                    provider: "opencode",
                    providerHandleId: id,
                    cwd: info.location.directory,
                    requestId: `auto-import-${id}`,
                  },
                });
                pending.delete(id);
                input.logger.info(
                  { nativeSessionId: id, agentId: result.snapshot.id },
                  "Imported new OpenCode session",
                );
              } catch (error) {
                input.logger.warn(
                  { err: error, nativeSessionId: id },
                  "OpenCode auto-import failed; pending for retry",
                );
              }
            }
          } finally {
            processing = false;
          }
        }
        const timer = setInterval(
          () =>
            track(
              flush().catch((err) => {
                input.logger.warn({ err }, "OpenCode auto-import readiness check failed");
                connection.abort(err);
              }),
            ),
          5_000,
        );
        timer.unref();
        function observe(event: OpenCodeEvent) {
          if (event.type === "server.connected") {
            connected = true;
            track(
              scan().catch((err) => {
                input.logger.warn({ err }, "OpenCode auto-import catch-up failed");
                connection.abort(err);
              }),
            );
          } else if (
            event.type === "session.created" ||
            event.type === "session.execution.started"
          ) {
            pending.add(event.data.sessionID);
          } else if (event.type === "session.deleted") {
            pending.delete(event.data.sessionID);
          }
        }
        try {
          for await (const event of client.event.subscribe({ signal })) observe(event);
        } finally {
          clearInterval(timer);
          connected = false;
          await Promise.all(tasks);
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        input.logger.warn({ err: error }, "OpenCode auto-import connection failed");
      }
      await delay(5_000, undefined, { signal: abort.signal }).catch(() => undefined);
    }
  }
  const running = run();
  return {
    close: async () => {
      abort.abort();
      await running;
      await Promise.all(tasks);
    },
  };
}
