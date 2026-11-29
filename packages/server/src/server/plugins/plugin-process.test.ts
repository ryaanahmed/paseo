import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it, test, vi } from "vitest";
import { createPluginWorker } from "./plugin-process.js";
import type { PluginProcessRequest } from "./plugin-process-protocol.js";

it("keeps React out of the plugin host's runtime dependency graph", async () => {
  await expect(
    build({
      entryPoints: [
        fileURLToPath(new URL("./plugin-process.ts", import.meta.url)),
        "@getpaseo/plugin",
        "@getpaseo/plugin/server",
        "@getpaseo/plugin/server/provider",
        "@getpaseo/plugin/server/acp",
      ],
      outdir: "unused",
      conditions: ["source"],
      bundle: true,
      platform: "node",
      format: "esm",
      // Node evaluates re-exports even when the host only imports one helper.
      treeShaking: false,
      write: false,
      logLevel: "silent",
      plugins: [
        {
          name: "no-react",
          setup(context) {
            context.onResolve(
              { filter: /^(react|react-dom|react-native|use-sync-external-store)(\/|$)/ },
              ({ path, importer }) => ({
                errors: [{ text: `React dependency ${path} imported by ${importer}` }],
              }),
            );
          },
        },
      ],
    }),
  ).resolves.toMatchObject({ errors: [] });
});

it("exposes CLI probes through the plugin host's server SDK", async () => {
  const { evaluateBundle } = await import("./bundle-evaluator.js");
  const setup = evaluateBundle(`(require) => ({ default: async () => {
    const { execCommand } = require("@getpaseo/plugin/server");
    const { stdout } = await execCommand(${JSON.stringify(process.execPath)}, ["-e", "process.stdout.write('plugin CLI ready')"]);
    if (stdout !== "plugin CLI ready") throw new Error("CLI output was lost");
  } })`);
  // This contribution uses no server context APIs; it exercises the host's real SDK binding.
  await expect(setup(undefined as never)).resolves.toBeUndefined();
});

test("readiness starts once after publication and stops with the plugin", async () => {
  const listeners = new Set<(message: PluginProcessRequest) => void>();
  function dispatch(message: PluginProcessRequest): void {
    for (const listener of listeners) listener(message);
  }

  const { resolve: ready, promise: registered } = Promise.withResolvers<void>();
  const run = vi.fn();
  const removed = vi.fn();
  const cleanup = vi.fn();
  const worker = createPluginWorker({
    contribute(server) {
      expect(server.dataDirectory).toBe("/isolated/plugin-data/fixture");
      expect(server.onReady).toBeDefined();
      server.onReady!(run);
      server.onReady!(removed)();
      return cleanup;
    },
    channel: {
      onMessage(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      send(message, callback) {
        if (message.type === "ready") ready();
        if (
          message.type === "paseo_frame" &&
          typeof message.data === "string" &&
          JSON.parse(message.data).type === "hello"
        ) {
          queueMicrotask(() =>
            dispatch({
              type: "paseo_frame",
              isBinary: false,
              data: JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    status: "server_info",
                    serverId: "srv_plugin_test",
                    hostname: null,
                    version: null,
                  },
                },
              }),
            }),
          );
        }
        callback?.();
      },
      disconnect() {
        listeners.clear();
      },
    },
  });

  try {
    dispatch({
      type: "initialize",
      pluginId: "fixture",
      appVersion: "0.18.1",
      pluginDirectory: "/fixture",
      dataDirectory: "/isolated/plugin-data/fixture",
      bundle: "",
    });
    await registered;
    expect(run).not.toHaveBeenCalled();
    dispatch({ type: "activate" });
    dispatch({ type: "activate" });
    await Promise.resolve();
    expect(run).toHaveBeenCalledOnce();
    expect(removed).not.toHaveBeenCalled();
    const { signal, paseo } = run.mock.calls[0][0];
    expect(signal.aborted).toBe(false);
    expect(paseo.plugins.invoke).toBeTypeOf("function");
    await worker.shutdown();
    expect(signal.aborted).toBe(true);
    expect(cleanup).toHaveBeenCalledOnce();
  } finally {
    await worker.shutdown();
  }
});
