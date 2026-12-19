/**
 * vibe-plugin-bridle
 *
 * Cross-harness configuration management via Bridle CLI.
 * Exposes REST routes for profile management, skill installation,
 * and config editing across Claude Code, OpenCode, Goose, Amp, Copilot, and Crush.
 */

import { readFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Elysia, t } from "elysia";
import type {
  HostServices,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk";
import {
  BoundLogger,
  TelemetryEmitter,
  createLifecycleHooks,
} from "@vibecontrols/plugin-sdk";

// ── Helper: run bridle CLI ───────────────────────────────────────────────

function resolveBridleEnv(
  dataDir?: string,
): Record<string, string | undefined> {
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  const trimmed = dataDir?.trim();
  if (!trimmed) return baseEnv;

  const bridleConfigDir = join(trimmed, "bridle");
  mkdirSync(bridleConfigDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(bridleConfigDir, 0o700);
  } catch {
    // Non-POSIX filesystems may ignore chmod.
  }

  return {
    ...baseEnv,
    XDG_CONFIG_HOME: bridleConfigDir,
    BRIDLE_CONFIG_DIR: bridleConfigDir,
  };
}

async function runBridle(
  args: string[],
  jsonOutput = true,
  dataDir?: string,
): Promise<{ ok: boolean; output: string; parsed?: unknown }> {
  const fullArgs = [...args];
  if (jsonOutput) fullArgs.push("-o", "json");

  try {
    const proc = Bun.spawn(["bridle", ...fullArgs], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      env: resolveBridleEnv(dataDir),
    });

    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    if (exitCode !== 0) {
      return {
        ok: false,
        output: stderr.trim() || stdout.trim() || `Exit code ${exitCode}`,
      };
    }

    const output = stdout.trim();
    if (jsonOutput) {
      try {
        return { ok: true, output, parsed: JSON.parse(output) };
      } catch {
        return { ok: true, output };
      }
    }
    return { ok: true, output };
  } catch (err) {
    return {
      ok: false,
      output: err instanceof Error ? err.message : "Failed to run bridle",
    };
  }
}

// ── Routes ───────────────────────────────────────────────────────────────

function createBridleRoutes(dataDir?: string) {
  const exec = (args: string[], jsonOutput = true) =>
    runBridle(args, jsonOutput, dataDir);

  return (
    new Elysia()
      // Status
      .get("/status", async () => {
        const result = await exec(["status"]);
        return result.ok
          ? { status: "ok", data: result.parsed ?? result.output }
          : { status: "error", error: result.output };
      })

      // Init
      .post("/init", async () => {
        const result = await exec(["init"], false);
        return result.ok
          ? { status: "ok", message: result.output }
          : { status: "error", error: result.output };
      })

      // List profiles
      .get(
        "/profiles/:harness",
        async ({ params }) => {
          const result = await exec(["profile", "list", params.harness]);
          return result.ok
            ? { profiles: result.parsed ?? result.output }
            : { error: result.output };
        },
        { params: t.Object({ harness: t.String() }) },
      )

      // Show profile
      .get(
        "/profiles/:harness/:name",
        async ({ params }) => {
          const result = await exec([
            "profile",
            "show",
            params.harness,
            params.name,
          ]);
          return result.ok
            ? { profile: result.parsed ?? result.output }
            : { error: result.output };
        },
        { params: t.Object({ harness: t.String(), name: t.String() }) },
      )

      // Create profile
      .post(
        "/profiles/:harness",
        async ({ params, body }) => {
          const args = ["profile", "create", params.harness, body.name];
          if (body.fromCurrent) args.push("--from-current");
          const result = await exec(args, false);
          return result.ok
            ? { status: "ok", message: result.output }
            : { error: result.output };
        },
        {
          params: t.Object({ harness: t.String() }),
          body: t.Object({
            name: t.String({ minLength: 1 }),
            fromCurrent: t.Optional(t.Boolean()),
          }),
        },
      )

      // Switch profile
      .put(
        "/profiles/:harness/:name/switch",
        async ({ params }) => {
          const result = await exec(
            ["profile", "switch", params.harness, params.name],
            false,
          );
          return result.ok
            ? { status: "ok", message: result.output }
            : { error: result.output };
        },
        { params: t.Object({ harness: t.String(), name: t.String() }) },
      )

      // Delete profile
      .delete(
        "/profiles/:harness/:name",
        async ({ params }) => {
          const result = await exec(
            ["profile", "delete", params.harness, params.name],
            false,
          );
          return result.ok ? { status: "ok" } : { error: result.output };
        },
        { params: t.Object({ harness: t.String(), name: t.String() }) },
      )

      // Diff profiles
      .get(
        "/profiles/:harness/:name/diff",
        async ({ params, query }) => {
          const args = ["profile", "diff", params.harness, params.name];
          if (query.other) args.push(query.other);
          const result = await exec(args, false);
          return result.ok ? { diff: result.output } : { error: result.output };
        },
        {
          params: t.Object({ harness: t.String(), name: t.String() }),
          query: t.Object({ other: t.Optional(t.String()) }),
        },
      )

      // Install from GitHub
      .post(
        "/install",
        async ({ body }) => {
          const args = ["install", body.source];
          if (body.force) args.push("--force");
          const result = await exec(args, false);
          return result.ok
            ? { status: "ok", message: result.output }
            : { error: result.output };
        },
        {
          body: t.Object({
            source: t.String({ minLength: 1 }),
            force: t.Optional(t.Boolean()),
          }),
        },
      )

      // Config get
      .get(
        "/config/:key",
        async ({ params }) => {
          const result = await exec(["config", "get", params.key], false);
          return result.ok
            ? { key: params.key, value: result.output }
            : { error: result.output };
        },
        { params: t.Object({ key: t.String() }) },
      )

      // Config set
      .put(
        "/config/:key",
        async ({ params, body }) => {
          const result = await exec(
            ["config", "set", params.key, body.value],
            false,
          );
          return result.ok ? { status: "ok" } : { error: result.output };
        },
        {
          params: t.Object({ key: t.String() }),
          body: t.Object({ value: t.String() }),
        },
      )

      // Health check
      .get("/health", async () => {
        try {
          const proc = Bun.spawnSync(["bridle", "--version"], {
            timeout: 5000,
            stdout: "pipe",
            stderr: "ignore",
            env: resolveBridleEnv(dataDir),
          });
          if (proc.exitCode === 0) {
            return {
              ok: true,
              version: proc.stdout.toString().trim(),
            };
          }
          return { ok: false, message: "Bridle not available" };
        } catch {
          return { ok: false, message: "Bridle not installed" };
        }
      })
  );
}

// ── Plugin Export ────────────────────────────────────────────────────────

const PLUGIN_NAME = "bridle";
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

/**
 * Plugin contract V2 factory. Builds a fresh VibePlugin (with its own
 * lifecycle/telemetry) per call. Bridle CLI invocations are stateless
 * subprocess spawns, so no module-level state is required.
 */
export const createPlugin: VibePluginFactory = (
  ctx: ProfileContext,
): VibePlugin => {
  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: `${PLUGIN_NAME}.ready`,
    onInit: (hostServices: HostServices) => {
      const log = new BoundLogger(hostServices.logger, PLUGIN_NAME);
      log.info("Bridle plugin ready");
      new TelemetryEmitter(
        PLUGIN_NAME,
        PLUGIN_VERSION,
        hostServices,
      ).emitReady();
    },
  });

  const plugin: VibePlugin = {
    capabilities: {
      storage: "rw",
      secrets: "read",
      subprocess: true,
      broadcast: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "Cross-harness configuration management via Bridle — profiles, skills, agents, commands, and MCPs",
    tags: ["backend", "cli", "integration"],
    cliCommand: PLUGIN_NAME,
    apiPrefix: "/api/bridle",

    createRoutes() {
      return createBridleRoutes(ctx.dataDir);
    },

    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
  };

  return plugin;
};
