#!/usr/bin/env node
import { resolve } from "node:path";
import { startLocalWorkspaceServer } from "./server.ts";

interface CliArgs {
  workspaceDir: string;
  host: string;
  port: number;
  socketPath?: string;
  stateDir?: string;
  proxyPort: number;
  autoCommit: boolean;
  help: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {
    workspaceDir: resolve(process.cwd()),
    host: "127.0.0.1",
    port: 8787,
    proxyPort: 0,
    autoCommit: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "--workspace" && argv[i + 1]) {
      out.workspaceDir = resolve(argv[++i]!);
    } else if (arg === "--host" && argv[i + 1]) {
      out.host = argv[++i]!;
    } else if (arg === "--port" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`invalid --port value: ${parsed}`);
      }
      out.port = parsed;
    } else if (arg === "--socket" && argv[i + 1]) {
      out.socketPath = resolve(argv[++i]!);
    } else if (arg === "--state-dir" && argv[i + 1]) {
      out.stateDir = resolve(argv[++i]!);
    } else if (arg === "--proxy-port" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`invalid --proxy-port value: ${parsed}`);
      }
      out.proxyPort = parsed;
    } else if (arg === "--auto-commit") {
      out.autoCommit = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: agent-workspace-local [options]",
      "",
      "Start a local agent workspace HTTP/SSE server with an auto-started",
      "credential-isolating loopback model proxy and SQLite WAL persistence.",
      "",
      "Options:",
      "  --workspace <dir>   Workspace directory with workspace.json (default: cwd)",
      "  --host <host>       Loopback bind host (default: 127.0.0.1)",
      "  --port <port>       TCP port (default: 8787)",
      "  --socket <path>     Listen on a Unix domain socket instead of TCP",
      "  --state-dir <dir>   Override SQLite state directory",
      "  --proxy-port <port> Model proxy loopback port (default: 0, ephemeral)",
      "  --auto-commit       Auto-commit vault writes when inside a Git repo",
      "  -h, --help          Show this help message",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const server = await startLocalWorkspaceServer({
    workspaceDir: args.workspaceDir,
    host: args.host,
    port: args.port,
    socketPath: args.socketPath,
    stateDir: args.stateDir,
    proxyPort: args.proxyPort,
    autoCommit: args.autoCommit,
  });

  const listenDisplay = server.socketPath
    ? `unix://${server.socketPath}`
    : (server.url ?? "");
  process.stdout.write(
    [
      `[agent-workspace-local] workspace=${server.config.workspace} adapter=${server.adapter.runtimeAdapterName}`,
      `[agent-workspace-local] listening=${listenDisplay}`,
      `[agent-workspace-local] model-proxy=${server.proxy?.url ?? "external"} allowedProviders=${server.config.providerPolicy.allowedProviders.join(",")}`,
      `[agent-workspace-local] vault=${server.vault.rootDir} state=${server.config.stateDir}`,
      "",
    ].join("\n"),
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[agent-workspace-local] received ${signal}, shutting down...\n`);
    void server
      .close()
      .then(() => process.exit(0))
      .catch((err) => {
        process.stderr.write(
          `[agent-workspace-local] shutdown error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exit(1);
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/cli.ts") ||
    process.argv[1].endsWith("/cli.js") ||
    process.argv[1].endsWith("agent-workspace-local"));

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(
      `[agent-workspace-local] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
