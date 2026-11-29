import { expect, test, vi } from "vitest";
import { createPluginWorker } from "./plugin-process.js";
import type { PluginProcessRequest } from "./plugin-process-protocol.js";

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
