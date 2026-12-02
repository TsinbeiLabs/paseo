import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { materializeOpenCodeV2Plugin } from "../bridge.js";
import { hasManagedBridge, provisionLocalBridge } from "./bridge-provisioning.js";

test("installs a watched plugin without changing existing OpenCode configuration", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-provision-"));
  const source = path.join(root, "source.js");
  const config = path.join(root, "opencode.json");
  await writeFile(source, "export default { id: 'paseo' };");
  await writeFile(path.join(root, "state.mjs"), "export const state = new Map();");
  await writeFile(config, '{"plugins":["existing"]}\n');
  try {
    expect(await hasManagedBridge(root)).toBe(false);
    await Promise.all([
      provisionLocalBridge({ configDirectory: root, artifact: source }),
      provisionLocalBridge({ configDirectory: root, artifact: source }),
    ]);
    expect(await hasManagedBridge(root)).toBe(true);
    const manifest = path.join(root, "plugins/paseo-managed-bridge/package.json");
    const formatted = `${JSON.stringify(JSON.parse(await readFile(manifest, "utf8")), null, 2)}\n`;
    await writeFile(manifest, formatted);
    expect(await hasManagedBridge(root)).toBe(true);
    await provisionLocalBridge({ configDirectory: root, artifact: source });
    expect(await readFile(manifest, "utf8")).toBe(formatted);
    expect(await readFile(config, "utf8")).toBe('{"plugins":["existing"]}\n');
    expect(await readFile(path.join(root, "plugins/paseo-managed-bridge/state.mjs"), "utf8")).toBe(
      "export const state = new Map();",
    );
    expect(
      await readFile(path.join(root, "plugins/paseo-managed-bridge/server.js"), "utf8"),
    ).toContain("id: 'paseo'");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a materialized upgrade preserves the live state from an LF-built installation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-state-upgrade-"));
  try {
    const source = fileURLToPath(await materializeOpenCodeV2Plugin(root));
    const state = path.join(source, "state.mjs");
    // Published packages were built with LF; this checkout may use CRLF.
    await writeFile(state, (await readFile(state, "utf8")).replaceAll("\r\n", "\n"));
    const input = { configDirectory: root, artifact: path.join(source, "server.js") };
    await provisionLocalBridge(input);
    const target = pathToFileURL(path.join(root, "plugins/paseo-managed-bridge/state.mjs")).href;
    const installed = await import(target);
    const location = { directory: root };
    const binding = { baseUrl: "http://127.0.0.1:1", token: "fixture-token" };
    installed.stateFor(location).bindings.set("live-session", binding);

    await materializeOpenCodeV2Plugin(root);
    await expect(provisionLocalBridge(input)).resolves.toBeUndefined();
    const upgraded = await import(target);
    expect(upgraded.stateFor(location).bindings.get("live-session")).toBe(binding);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
