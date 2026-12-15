import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Elysia } from "elysia";
import { createPlugin } from "../index.js";

const origPath = process.env.PATH ?? "";
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.env.PATH = origPath;
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("vibe-plugin-agent-aiconfig per-profile isolation (BOFF-17650)", () => {
  it("isolates XDG_CONFIG_HOME / BRIDLE_CONFIG_DIR per profile with 0700 permissions", async () => {
    const binDir = makeTempDir("bridle-bin-");
    const profA = makeTempDir("bridle-prof-a-");
    const profB = makeTempDir("bridle-prof-b-");

    // Synthetic bridle shim that persists config/profiles inside BRIDLE_CONFIG_DIR
    const shimPath = join(binDir, "bridle");
    writeFileSync(
      shimPath,
      `#!/usr/bin/env bash
set -euo pipefail
CFG="\${BRIDLE_CONFIG_DIR:-\${XDG_CONFIG_HOME:-$HOME/.config}/bridle}"
mkdir -p "$CFG"
case "\${1:-}" in
  --version) echo "bridle 0.0.0-synth" ;;
  status) printf '{"configDir":"%s"}' "$CFG" ;;
  config)
    if [ "\${2:-}" = "set" ]; then
      printf '%s' "\${4:-}" > "$CFG/cfg_\${3}"
      echo "ok"
    elif [ "\${2:-}" = "get" ]; then
      cat "$CFG/cfg_\${3}" 2>/dev/null || echo ""
    fi
    ;;
  profile)
    if [ "\${2:-}" = "create" ]; then
      printf '%s' "\${4}" > "$CFG/prof_\${3}_\${4}"
      echo "created"
    elif [ "\${2:-}" = "delete" ]; then
      rm -f "$CFG/prof_\${3}_\${4}"
      echo "deleted"
    elif [ "\${2:-}" = "list" ]; then
      ls "$CFG" | grep "^prof_\${3}_" || true
    fi
    ;;
  *) echo "ok" ;;
esac
`,
    );
    chmodSync(shimPath, 0o755);
    process.env.PATH = `${binDir}:${origPath}`;

    const pluginA = createPlugin({ name: "profile-a", dataDir: profA });
    const pluginB = createPlugin({ name: "profile-b", dataDir: profB });

    const routesA = pluginA.createRoutes!() as unknown as Elysia;
    const routesB = pluginB.createRoutes!() as unknown as Elysia;

    // Set distinct synthetic config values in A and B
    const setA = await routesA.handle(
      new Request("http://localhost/config/model", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "synth-model-alpha" }),
      }),
    );
    expect(setA.status).toBe(200);

    const setB = await routesB.handle(
      new Request("http://localhost/config/model", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "synth-model-beta" }),
      }),
    );
    expect(setB.status).toBe(200);

    // Verify 0700 directory permissions on both isolated config directories
    const dirA = join(profA, "bridle");
    const dirB = join(profB, "bridle");
    expect(statSync(dirA).mode & 0o777).toBe(0o700);
    expect(statSync(dirB).mode & 0o777).toBe(0o700);

    // Verify config reads stay strictly isolated
    const getA = (await (
      await routesA.handle(new Request("http://localhost/config/model"))
    ).json()) as { value: string };
    const getB = (await (
      await routesB.handle(new Request("http://localhost/config/model"))
    ).json()) as { value: string };
    expect(getA.value).toBe("synth-model-alpha");
    expect(getB.value).toBe("synth-model-beta");

    // Create profiles in A and B, delete in A -> B remains intact
    await routesA.handle(
      new Request("http://localhost/profiles/claude", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "work" }),
      }),
    );
    await routesB.handle(
      new Request("http://localhost/profiles/claude", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "work" }),
      }),
    );
    expect(existsSync(join(dirA, "prof_claude_work"))).toBe(true);
    expect(existsSync(join(dirB, "prof_claude_work"))).toBe(true);

    await routesA.handle(
      new Request("http://localhost/profiles/claude/work", {
        method: "DELETE",
      }),
    );
    expect(existsSync(join(dirA, "prof_claude_work"))).toBe(false);
    expect(existsSync(join(dirB, "prof_claude_work"))).toBe(true);
  });
});
