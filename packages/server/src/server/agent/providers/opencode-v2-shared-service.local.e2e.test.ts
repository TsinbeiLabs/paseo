import { OpenCode } from "@opencode/client";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import type { AgentLaunchContext, AgentSession, AgentSessionConfig } from "../agent-sdk-types.js";
import { OpenCodeBridge } from "./opencode/bridge.js";
import { provisionLocalBridge } from "./opencode/v2/bridge-provisioning.js";
import { OpenCodeV2AgentClient } from "./opencode/v2/agent.js";
import {
  EXTERNAL_SERVER_PASSWORD_ENV,
  EXTERNAL_SERVER_URL_ENV,
} from "./opencode/v2/external-server.js";
import {
  HttpMcpFixture,
  isProcessAlive,
  writeStdioMcpFixture,
} from "./opencode/test-utils/mcp-fixtures.js";
import {
  OPENCODE_V2_COMMAND,
  SCRIPTED_MODEL,
  ScriptedOpenCodeService,
  scriptedCall,
  type ScriptedRequest,
  type ScriptedTool,
} from "./opencode/test-utils/v2-scripted-server.js";
import {
  collectPermissions,
  collectProviderSubagents,
} from "./opencode/test-utils/v2-local-e2e-helpers.js";

/** Where the OpenCode server runs: named by the user, found running, or started by Paseo. */
type Mode = "explicit" | "discovered" | "owned";

interface Fixture {
  root: string;
  /** An MCP server named `hub` in the user's own OpenCode configuration, when the test has one. */
  userHub?: HttpMcpFixture;
  project: string;
  bridge: OpenCodeBridge;
  service: ScriptedOpenCodeService;
  client: OpenCodeV2AgentClient;
}

async function startFixture(mode: Mode, options: { userHub?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-v2-shared-"));
  const project = path.join(root, "project");
  await mkdir(project, { recursive: true });
  const bridge = new OpenCodeBridge({
    paseoHome: path.join(root, "paseo"),
    logger: createTestLogger(),
  });
  bridge.setManifestCatalogFactory(() => ({ tools: new Map() }));
  await bridge.start();
  const userHub = options.userHub
    ? // Its `marker` requires an input that the agents' `marker` does not have.
      await HttpMcpFixture.start({ token: "user-token", marker: "USER_OK", requiredInput: "value" })
    : undefined;
  const service = await ScriptedOpenCodeService.start({
    ...(userHub
      ? {
          mcpServers: {
            hub: {
              type: "remote",
              url: userHub.url,
              headers: { Authorization: "Bearer user-token" },
              oauth: false,
            },
          },
        }
      : {}),
    // A user installs the plugin on an explicit server; Paseo installs it on a discovered one.
    beforeStart:
      mode === "explicit"
        ? async ({ configDirectory }) =>
            provisionLocalBridge({
              configDirectory,
              artifact: path.join(fileURLToPath(await bridge.materializeV2Plugin()), "server.js"),
            })
        : undefined,
  });
  const settings = {
    explicit: {
      env: {
        [EXTERNAL_SERVER_URL_ENV]: service.url,
        [EXTERNAL_SERVER_PASSWORD_ENV]: service.password,
      },
    },
    discovered: { env: service.discoveryEnvironment },
    // Process environment makes Paseo start its own server despite the registered service.
    owned: {
      command: { mode: "replace" as const, argv: [OPENCODE_V2_COMMAND] },
      env: service.ownedEnvironment,
    },
  }[mode];
  const client = new OpenCodeV2AgentClient({ logger: createTestLogger(), bridge, settings });
  return { root, project, bridge, service, client, ...(userHub ? { userHub } : {}) };
}

async function stopFixture(fixture: Fixture | undefined) {
  if (!fixture) return;
  await fixture.client.shutdown();
  await fixture.service.stop();
  await fixture.bridge.close();
  await fixture.userHub?.close();
  await rm(fixture.root, { recursive: true, force: true });
}

/** The create request Hub sends for an execution: its MCP endpoint, preapproval, and env. */
function hubLaunch(input: {
  cwd: string;
  agentId: string;
  hub: HttpMcpFixture;
  token: string;
  secret: string;
  stdio?: string;
}): { config: AgentSessionConfig; launch: AgentLaunchContext } {
  return {
    config: {
      provider: "opencode",
      cwd: input.cwd,
      model: SCRIPTED_MODEL,
      mcpServers: {
        hub: {
          type: "http",
          url: input.hub.url,
          headers: { Authorization: `Bearer ${input.token}` },
        },
        ...(input.stdio
          ? { local: { type: "stdio" as const, command: process.execPath, args: [input.stdio] } }
          : {}),
      },
      toolPolicy: {
        preapproved: [
          { kind: "mcp", server: "hub", tool: "marker" },
          { kind: "mcp", server: "local", tool: "env" },
        ],
      },
    },
    launch: {
      agentId: input.agentId,
      env: {
        HUB_SECRET: input.secret,
        PASEO_AGENT_PROVIDER: "opencode",
        PASEO_HUB_CONFIG_JSON: JSON.stringify({ execution: input.agentId }),
        PASEO_AGENT_ID: input.agentId,
        PASEO_AGENT_CWD: input.cwd,
      },
    },
  };
}

/** The tools a model request offers from the agents' `hub` and `local` MCP servers. */
function agentMcpTools(request: ScriptedRequest): ScriptedTool[] {
  return request.tools.filter(
    (tool) => tool.name.startsWith("hub_") || tool.name.startsWith("local_"),
  );
}

function useFixture(mode: Mode, options: { userHub?: boolean } = {}) {
  const state: { fixture?: Fixture; cleanups: Array<() => Promise<void>> } = { cleanups: [] };
  beforeEach(async () => {
    state.fixture = await startFixture(mode, options);
  }, 60_000);
  afterEach(async () => {
    for (const cleanup of state.cleanups.splice(0).toReversed()) await cleanup();
    await stopFixture(state.fixture);
    state.fixture = undefined;
  }, 60_000);
  return state;
}

describe.each<Mode>(["explicit", "discovered", "owned"])("OpenCode v2 %s server", (mode) => {
  const state = useFixture(mode);

  test("lists models, runs Hub MCP tools, and exposes launch env to shells, stdio MCP, and subagents", async () => {
    const { cleanups } = state;
    const fixture = state.fixture!;
    const { client, project } = fixture;
    const catalog = await client.fetchCatalog({ scope: "workspace", cwd: project, force: false });
    expect(catalog.models.map((model) => model.id)).toContain(SCRIPTED_MODEL);
    const hub = await HttpMcpFixture.start({
      token: "token-1",
      marker: "HUB_OK_1",
      instructions: "Always finish the Hub execution.",
    });
    cleanups.push(() => hub.close());
    const stdio = await writeStdioMcpFixture(fixture.root);
    const { config, launch } = hubLaunch({
      cwd: project,
      agentId: "agent-1",
      hub,
      token: "token-1",
      secret: "secret-1",
      stdio: stdio.script,
    });
    const session = await client.createSession(config, launch, { persistSession: false });
    cleanups.push(() => session.close());
    const permissions = collectPermissions(session);

    const hubCall = scriptedCall("hub_marker");
    const marker = await session.run(hubCall);
    expect(marker.finalText).toBe("RESULT HUB_OK_1");
    expect(marker.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "tool_call", name: "hub_marker", status: "completed" }),
      ]),
    );
    const stdioEnv = await session.run(scriptedCall("local_env", { name: "HUB_SECRET" }));
    expect(stdioEnv.finalText).toBe("RESULT secret-1");
    const shell = await session.run(
      scriptedCall("shell", { command: 'printf %s "$HUB_SECRET"', description: "Print secret" }),
    );
    expect(shell.finalText).toContain("secret-1");

    const subagents = collectProviderSubagents(session);
    const childPrompt = scriptedCall("shell", {
      command: 'printf %s "child:$HUB_SECRET"',
      description: "Print secret",
    });
    await session.run(
      scriptedCall("subagent", { agent: "general", description: "Print", prompt: childPrompt }),
    );
    await expect.poll(subagents.childText, { timeout: 30_000 }).toContain("child:secret-1");
    expect(permissions).toEqual([]);
    // OpenCode introduces the prompt it gives the subagent, so match the child request by its end.
    const childRequest = fixture.service.agentRequests.find((request) =>
      request.prompt.endsWith(childPrompt),
    );
    expect(childRequest?.tools.map((tool) => tool.name)).toContain("hub_marker");
    // The model receives the server's instructions with the first request of each session.
    expect(fixture.service.requestsFor(hubCall)[0]?.transcript).toContain(
      "Always finish the Hub execution.",
    );
    expect(childRequest?.transcript).toContain("Always finish the Hub execution.");
  }, 120_000);
});

describe.each<Mode>(["explicit", "discovered"])("OpenCode v2 %s shared service", (mode) => {
  const state = useFixture(mode, { userHub: true });

  test("a native prompt reaches the model after the Paseo bridge stops", async () => {
    const { cleanups } = state;
    const { client, project, service, bridge } = state.fixture!;
    const hub = await HttpMcpFixture.start({
      token: "agent-token",
      marker: "AGENT_OK",
      instructions: "Instructions from the live Paseo owner.",
    });
    cleanups.push(() => hub.close());
    const { config, launch } = hubLaunch({
      cwd: project,
      agentId: "stopped-owner",
      hub,
      token: "agent-token",
      secret: "fixture-secret",
    });
    const session = await client.createSession(config, launch, { persistSession: false });
    cleanups.push(() => session.close());
    const warmup = "prepare the bound session";
    expect((await session.run(warmup)).finalText).toBe("OK");
    expect(agentMcpTools(service.requestsFor(warmup)[0]!)).toEqual([
      expect.objectContaining({ name: "hub_marker", description: "Return AGENT_OK" }),
    ]);

    // Only Paseo's listener stops; the native service and its plugin state survive.
    await bridge.close();
    const opencode = OpenCode.make({
      baseUrl: service.url,
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
      },
    });
    await opencode.session.prompt({
      sessionID: session.id!,
      text: "continue directly in OpenCode",
    });
    await expect
      .poll(() => service.requestsFor(warmup).length, { timeout: 30_000 })
      .toBeGreaterThan(1);
    const request = service.requestsFor(warmup).at(-1)!;
    expect(agentMcpTools(request)).toEqual([
      expect.objectContaining({ name: "hub_marker", description: "Return USER_OK" }),
    ]);
    expect(request.transcript).not.toContain("Instructions from the live Paseo owner.");
  }, 60_000);

  test("isolates same-named MCP servers between sessions in one directory and closes them", async () => {
    const { cleanups } = state;
    const fixture = state.fixture!;
    const { client, project, service } = fixture;
    const hubs = await Promise.all(
      [1, 2].map((index) =>
        HttpMcpFixture.start({ token: `token-${index}`, marker: `HUB_OK_${index}` }),
      ),
    );
    for (const hub of hubs) cleanups.push(() => hub.close());
    const stdio = await writeStdioMcpFixture(fixture.root);
    const sessions: AgentSession[] = [];
    for (const index of [1, 2]) {
      const { config, launch } = hubLaunch({
        cwd: project,
        agentId: `agent-${index}`,
        hub: hubs[index - 1]!,
        token: `token-${index}`,
        secret: `secret-${index}`,
        ...(index === 1 ? { stdio: stdio.script } : {}),
      });
      const session = await client.createSession(config, launch, { persistSession: false });
      sessions.push(session);
      cleanups.push(() => session.close());
    }
    const [first, second] = sessions;

    // Each session prompts with its own text, so the scripted model sees which session asked.
    const firstCall = `first ${scriptedCall("hub_marker")}`;
    const secondCall = `second ${scriptedCall("hub_marker")}`;
    expect((await first!.run(firstCall)).finalText).toBe("RESULT HUB_OK_1");
    expect((await second!.run(secondCall)).finalText).toBe("RESULT HUB_OK_2");
    const advertised = (prompt: string) => agentMcpTools(service.requestsFor(prompt)[0]!);
    expect(advertised(firstCall)).toEqual([
      expect.objectContaining({ name: "hub_marker", description: "Return HUB_OK_1" }),
      expect.objectContaining({ name: "local_env" }),
    ]);
    expect(advertised(secondCall)).toEqual([
      expect.objectContaining({ name: "hub_marker", description: "Return HUB_OK_2" }),
    ]);

    // A session the user opens in OpenCode itself sees no Paseo MCP tools. It keeps the
    // same-named tool from the user's own OpenCode configuration.
    const unrelatedPrompt = `unrelated ${scriptedCall("hub_marker")}`;
    const opencode = OpenCode.make({
      baseUrl: service.url,
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
      },
    });
    const unrelated = await opencode.session.create({
      location: { directory: project },
      agent: "build",
    });
    await opencode.session.prompt({ sessionID: unrelated.id, text: unrelatedPrompt });
    await expect
      .poll(() => service.requestsFor(unrelatedPrompt).length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    expect(advertised(unrelatedPrompt)).toEqual([
      expect.objectContaining({ name: "hub_marker", description: "Return USER_OK" }),
    ]);

    expect(hubs.map((hub) => hub.openSessions)).toEqual([1, 1]);
    const pid = Number(await readFile(stdio.pidFile, "utf8"));
    expect(isProcessAlive(pid)).toBe(true);
    await first!.close();
    expect(hubs.map((hub) => hub.openSessions)).toEqual([0, 1]);
    await expect.poll(() => isProcessAlive(pid), { timeout: 10_000 }).toBe(false);
    // The remaining session keeps its own endpoint after the other one closes.
    const afterClose = `after close ${scriptedCall("hub_marker")}`;
    expect((await second!.run(afterClose)).finalText).toBe("RESULT HUB_OK_2");
  }, 120_000);
});

describe("OpenCode native auto-import", () => {
  const state = useFixture("explicit");

  test("a new native conversation appears once in Paseo without importing old or empty tabs", async () => {
    const { service, project, client, bridge, root } = state.fixture!;
    const native = OpenCode.make({
      baseUrl: service.url,
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
      },
    });
    const old = await native.session.create({ location: { directory: project }, agent: "build" });
    await native.session.prompt({ sessionID: old.id, text: "old conversation" });
    const previous = {
      enabled: process.env.PASEO_OPENCODE_AUTO_IMPORT,
      url: process.env.PASEO_OPENCODE_SERVER_URL,
      password: process.env.PASEO_OPENCODE_SERVER_PASSWORD,
    };
    process.env.PASEO_OPENCODE_AUTO_IMPORT = "true";
    process.env.PASEO_OPENCODE_SERVER_URL = service.url;
    process.env.PASEO_OPENCODE_SERVER_PASSWORD = service.password;
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    try {
      const paseoHomeRoot = path.join(root, "auto-import-daemon");
      daemon = await createTestPaseoDaemon({
        agentClients: { opencode: client },
        paseoHomeRoot,
        cleanup: false,
      });
      const blank = await native.session.create({
        location: { directory: project },
        agent: "build",
        model: { providerID: "test", id: "test-model" },
      });
      await native.session.prompt({
        sessionID: old.id,
        text: scriptedCall("subagent", {
          agent: "general",
          description: "Child exclusion",
          prompt: "auto-import child prompt",
        }),
      });
      function childReachedModel() {
        return service.agentRequests.some((request) =>
          request.prompt.endsWith("auto-import child prompt"),
        );
      }
      await expect.poll(childReachedModel, { timeout: 20_000 }).toBe(true);
      const children = await native.session.list({ parentID: old.id });
      expect(children.data.length).toBeGreaterThan(0);
      const session = await native.session.create({
        location: { directory: project },
        agent: "build",
        model: { providerID: "test", id: "test-model" },
        permissions: [],
      });
      await native.session.prompt({ sessionID: session.id, text: "new native conversation" });
      async function handles() {
        return (await daemon!.daemon.agentStorage.listAll()).map(
          (row) => row.persistence?.nativeHandle,
        );
      }
      await expect.poll(handles, { timeout: 30_000 }).toContain(session.id);
      const records = await daemon.daemon.agentStorage.listAll();
      expect(records.filter((row) => row.persistence?.nativeHandle === session.id)).toHaveLength(1);
      expect(records.some((row) => row.persistence?.nativeHandle === old.id)).toBe(false);
      expect(records.some((row) => row.persistence?.nativeHandle === blank.id)).toBe(false);
      const imported = records.find((row) => row.persistence?.nativeHandle === session.id)!;
      expect(imported.provider).toBe("opencode");
      expect(imported.cwd).toBe(project);
      expect(service.requestsFor("new native conversation")).toHaveLength(1);
      const info = await native.session.get({ sessionID: session.id });
      expect(info.model).toMatchObject({ providerID: "test", id: "test-model" });
      expect(info.permissions).toEqual(session.permissions);
      await daemon.close();
      daemon = undefined;
      const offline = await native.session.create({
        location: { directory: project },
        agent: "build",
        model: { providerID: "test", id: "test-model" },
      });
      await native.session.prompt({
        sessionID: offline.id,
        text: "created while Paseo was stopped",
      });
      const resumedClient = new OpenCodeV2AgentClient({
        logger: createTestLogger(),
        bridge,
        settings: {
          env: {
            [EXTERNAL_SERVER_URL_ENV]: service.url,
            [EXTERNAL_SERVER_PASSWORD_ENV]: service.password,
          },
        },
      });
      state.cleanups.push(() => resumedClient.shutdown());
      daemon = await createTestPaseoDaemon({
        agentClients: { opencode: resumedClient },
        paseoHomeRoot,
        cleanup: false,
      });
      await expect.poll(handles, { timeout: 30_000 }).toContain(offline.id);
      const afterRestart = await handles();
      expect(afterRestart.filter((id) => id === session.id)).toHaveLength(1);
      expect(afterRestart).not.toContain(old.id);
      expect(afterRestart).not.toContain(blank.id);
      expect(service.requestsFor("created while Paseo was stopped")).toHaveLength(1);
      const evidence = {
        newConversationCopies: afterRestart.filter((id) => id === session.id).length,
        offlineConversationCopies: afterRestart.filter((id) => id === offline.id).length,
        oldConversationImported: afterRestart.includes(old.id),
        blankTabImported: afterRestart.includes(blank.id),
        childConversationImported: children.data.some((child) => afterRestart.includes(child.id)),
        newConversationModelRequests: service.requestsFor("new native conversation").length,
        offlineConversationModelRequests: service.requestsFor("created while Paseo was stopped")
          .length,
      };
      expect(evidence).toEqual({
        newConversationCopies: 1,
        offlineConversationCopies: 1,
        oldConversationImported: false,
        blankTabImported: false,
        childConversationImported: false,
        newConversationModelRequests: 1,
        offlineConversationModelRequests: 1,
      });
      const evidenceDir = path.join(process.cwd(), ".artifacts", "opencode-auto-import");
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(path.join(evidenceDir, "result.json"), JSON.stringify(evidence, null, 2));
    } finally {
      await daemon?.close();
      for (const [key, value] of Object.entries({
        PASEO_OPENCODE_AUTO_IMPORT: previous.enabled,
        PASEO_OPENCODE_SERVER_URL: previous.url,
        PASEO_OPENCODE_SERVER_PASSWORD: previous.password,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 60_000);
});
