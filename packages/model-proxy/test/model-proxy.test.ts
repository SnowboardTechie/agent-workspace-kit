import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isLoopbackHost,
  loadModelProxyConfig,
  ModelProxyClient,
  ModelProxyError,
  ModelProxyServer,
  redactSecrets,
  startModelProxyServer,
} from "../src/index.ts";

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: unknown;
}

async function startFakeUpstream(
  handler: (captured: CapturedRequest, res: ServerResponse) => void,
): Promise<{
  readonly url: string;
  readonly requests: CapturedRequest[];
  close(): Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        // leave as string
      }
      const captured: CapturedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: { ...req.headers },
        body,
      };
      requests.push(captured);
      handler(captured, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test("proxied completion swaps placeholder grant for real upstream keys across providers without leaking secrets", async () => {
  const realAnthropicKey = "sk-ant-real-secret-9999999999";
  const realOpenAiKey = "sk-openai-real-secret-8888888888";
  const realGeminiKey = "AIzaRealGeminiSecretKey1234567890";
  const realBedrockKey = "bedrock-gateway-real-token-777777";

  const upstream = await startFakeUpstream((req, res) => {
    if (req.url === "/v1/messages") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Anthropic review draft" }],
          usage: { input_tokens: 120, output_tokens: 45 },
        }),
      );
      return;
    }
    if (req.url === "/v1/chat/completions") {
      const auth = String(req.headers.authorization ?? "");
      const label = auth.includes(realBedrockKey) ? "Bedrock draft" : "OpenAI draft";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: (req.body as { model?: string }).model ?? "gpt-5",
          choices: [{ message: { content: label } }],
          usage: { prompt_tokens: 80, completion_tokens: 30 },
        }),
      );
      return;
    }
    if (req.url.startsWith("/v1beta/models/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Gemini review draft" }] } }],
          usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 25 },
        }),
      );
      return;
    }
    if (req.url === "/api/chat") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "qwen2.5-coder:14b",
          message: { role: "assistant", content: "Ollama local draft" },
          prompt_eval_count: 50,
          eval_count: 20,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const proxy = await startModelProxyServer({
    providers: {
      anthropic: { kind: "anthropic", baseUrl: upstream.url, apiKeyEnv: "TEST_ANTHROPIC_KEY" },
      openai: { kind: "openai", baseUrl: upstream.url, apiKeyEnv: "TEST_OPENAI_KEY" },
      gemini: { kind: "gemini", baseUrl: upstream.url, apiKeyEnv: "TEST_GEMINI_KEY" },
      bedrock: { kind: "bedrock", baseUrl: upstream.url, apiKey: realBedrockKey },
      ollama: { kind: "ollama", baseUrl: upstream.url },
    },
    env: {
      TEST_ANTHROPIC_KEY: realAnthropicKey,
      TEST_OPENAI_KEY: realOpenAiKey,
      TEST_GEMINI_KEY: realGeminiKey,
    },
  });

  try {
    const grantToken = proxy.issueGrant({
      workspace: "example-workspace",
      policy: { allowedProviders: ["anthropic", "openai", "gemini", "bedrock", "ollama"] },
    });
    assert.ok(grantToken.startsWith("awk_grant_"));

    const client = new ModelProxyClient({ baseUrl: proxy.url, grantToken });

    // 1. Anthropic
    const a = await client.complete({
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      system: "Review carefully.",
      prompt: "Check PR #1",
      agentName: "reviewer",
      taskKey: "example-org/example-repo#1@abc",
    });
    assert.equal(a.text, "Anthropic review draft");
    assert.equal(a.usage.inputTokens, 120);
    assert.equal(a.usage.outputTokens, 45);
    assert.equal(upstream.requests[0]?.headers["x-api-key"], realAnthropicKey);
    assert.equal(upstream.requests[0]?.headers.authorization, undefined);
    assert.ok(!JSON.stringify(a).includes(realAnthropicKey));

    // 2. OpenAI
    const o = await client.complete({
      model: { provider: "openai", modelId: "gpt-5" },
      system: "Review carefully.",
      prompt: "Check PR #2",
      agentName: "reviewer",
      taskKey: "example-org/example-repo#2@def",
    });
    assert.equal(o.text, "OpenAI draft");
    assert.equal(upstream.requests[1]?.headers.authorization, `Bearer ${realOpenAiKey}`);
    assert.ok(!String(upstream.requests[1]?.headers.authorization).includes(grantToken));

    // 3. Gemini
    const g = await client.complete({
      model: { provider: "gemini", modelId: "gemini-2.5-pro" },
      system: "Review carefully.",
      prompt: "Check PR #3",
      agentName: "reviewer",
      taskKey: "example-org/example-repo#3@ghi",
    });
    assert.equal(g.text, "Gemini review draft");
    assert.equal(upstream.requests[2]?.headers["x-goog-api-key"], realGeminiKey);

    // 4. Bedrock / OpenAI-compatible
    const b = await client.complete({
      model: { provider: "bedrock", modelId: "anthropic.claude-sonnet" },
      system: "Review carefully.",
      prompt: "Check PR #4",
      agentName: "reviewer",
      taskKey: "example-org/example-repo#4@jkl",
    });
    assert.equal(b.text, "Bedrock draft");
    assert.equal(upstream.requests[3]?.headers.authorization, `Bearer ${realBedrockKey}`);

    // 5. Ollama (local, no API key required)
    const l = await client.complete({
      model: { provider: "ollama", modelId: "qwen2.5-coder:14b" },
      system: "Review carefully.",
      prompt: "Check PR #5",
      agentName: "reviewer",
      taskKey: "example-org/example-repo#5@mno",
    });
    assert.equal(l.text, "Ollama local draft");
    assert.equal(l.usage.inputTokens, 50);
    assert.equal(upstream.requests[4]?.headers.authorization, undefined);

    // Health endpoint never exposes secrets
    const healthRes = await fetch(`${proxy.url}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.ok(!healthText.includes(realAnthropicKey));
    assert.ok(!healthText.includes(realOpenAiKey));
    assert.ok(!healthText.includes(grantToken));
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("returns 401 on missing, invalid, or revoked grant placeholder without echoing token", async () => {
  const proxy = await startModelProxyServer({
    providers: {
      ollama: { kind: "ollama" },
    },
    upstream: async (ctx) => ({
      text: "ok",
      model: ctx.request.model,
      usage: { inputTokens: 1, outputTokens: 1 },
    }),
  });

  try {
    const validToken = proxy.issueGrant({
      workspace: "demo",
      policy: { allowedProviders: ["ollama"] },
    });

    // Missing Authorization header
    const missingRes = await fetch(`${proxy.url}/v1/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(missingRes.status, 401);

    // Unknown placeholder token
    const bogusToken = "awk_grant_deadbeefdeadbeefdeadbeef";
    const badClient = new ModelProxyClient({ baseUrl: proxy.url, grantToken: bogusToken });
    await assert.rejects(
      badClient.complete({
        model: { provider: "ollama", modelId: "llama3" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "t1",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 401);
        assert.equal(err.code, "unauthorized");
        assert.ok(!err.message.includes(bogusToken));
        return true;
      },
    );

    // Revoked token returns 401
    assert.equal(proxy.revokeGrant(validToken), true);
    const revokedClient = new ModelProxyClient({ baseUrl: proxy.url, grantToken: validToken });
    await assert.rejects(
      revokedClient.complete({
        model: { provider: "ollama", modelId: "llama3" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "t2",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 401);
        assert.ok(!err.message.includes(validToken));
        return true;
      },
    );
  } finally {
    await proxy.close();
  }
});

test("returns 403 on disallowed or explicitly denied providers, naming policy without leaking secrets", async () => {
  const realOpenAiKey = "sk-secret-never-leak-this-value-1234";
  const upstreamCalled: string[] = [];

  const proxy = await startModelProxyServer({
    providers: {
      anthropic: { kind: "anthropic", apiKey: "sk-ant-allowed-key-12345678" },
      openai: { kind: "openai", apiKey: realOpenAiKey },
      gemini: { kind: "gemini", apiKey: "AIzaSecretGeminiKeyShouldNotLeak0000" },
    },
    upstream: async (ctx) => {
      upstreamCalled.push(ctx.providerName);
      return {
        text: "ok",
        model: ctx.request.model,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  });

  try {
    const grantToken = proxy.issueGrant({
      workspace: "restricted-ws",
      policy: {
        allowedProviders: ["anthropic", "openai"],
        deniedProviders: ["openai"],
      },
    });
    const client = new ModelProxyClient({ baseUrl: proxy.url, grantToken });

    // Not in allowedProviders
    await assert.rejects(
      client.complete({
        model: { provider: "gemini", modelId: "gemini-2.5-pro" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "t1",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 403);
        assert.equal(err.code, "provider_not_allowed");
        assert.match(err.message, /allowedProviders/);
        assert.ok(!err.message.includes("AIzaSecretGeminiKey"));
        return true;
      },
    );

    // Explicitly in deniedProviders (overrides allowedProviders)
    await assert.rejects(
      client.complete({
        model: { provider: "openai", modelId: "gpt-5" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "t2",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 403);
        assert.equal(err.code, "provider_not_allowed");
        assert.match(err.message, /explicitly denied/);
        assert.ok(!err.message.includes(realOpenAiKey));
        return true;
      },
    );

    assert.deepEqual(upstreamCalled, []);
  } finally {
    await proxy.close();
  }
});

test("scrubs credentials from upstream error bodies and refuses upstream HTTP redirects", async () => {
  const realKey = "sk-ant-super-sensitive-key-987654321";
  const upstream = await startFakeUpstream((req, res) => {
    if (req.url === "/v1/messages") {
      const body = req.body as { model?: string };
      if (body.model === "redirect-test") {
        res.writeHead(307, { location: "https://evil.example/steal" });
        res.end();
        return;
      }
      // Misbehaving upstream echoes API key and headers back in its 500 body.
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(
        `Upstream auth failure: x-api-key: ${realKey} Authorization: Bearer ${realKey} failed`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const proxy = await startModelProxyServer({
    providers: {
      anthropic: { kind: "anthropic", baseUrl: upstream.url, apiKey: realKey },
    },
  });

  try {
    const grantToken = proxy.issueGrant({
      workspace: "redaction-test",
      policy: { allowedProviders: ["anthropic"] },
    });
    const client = new ModelProxyClient({ baseUrl: proxy.url, grantToken });

    await assert.rejects(
      client.complete({
        model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "t-err",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 502);
        assert.equal(err.code, "upstream_http_error");
        assert.ok(!err.message.includes(realKey), "real API key must be redacted");
        assert.ok(!err.message.includes(grantToken), "grant token must never leak");
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    await assert.rejects(
      client.complete({
        model: { provider: "anthropic", modelId: "redirect-test" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "t-redir",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 502);
        assert.equal(err.code, "upstream_redirect_refused");
        return true;
      },
    );
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("enforces loopback-only binding by default and loads secret files from JSON config", async () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.10"), false);

  assert.throws(
    () =>
      new ModelProxyServer({
        host: "0.0.0.0",
        providers: {},
      }),
    (err: unknown) => {
      assert.ok(err instanceof ModelProxyError);
      assert.equal(err.code, "non_loopback_bind_refused");
      return true;
    },
  );

  // Verify JSON config file + apiKeyFile loading
  const tmp = mkdtempSync(join(tmpdir(), "awk-proxy-cfg-"));
  try {
    const secretFile = join(tmp, "anthropic.key");
    const cfgFile = join(tmp, "proxy.json");
    writeFileSync(secretFile, "sk-ant-from-secret-file-123456\n", "utf8");
    writeFileSync(
      cfgFile,
      JSON.stringify({
        host: "127.0.0.1",
        providers: {
          anthropic: { kind: "anthropic", apiKeyFile: "anthropic.key" },
        },
      }),
      "utf8",
    );

    const cfg = loadModelProxyConfig(cfgFile);
    let seenKey: string | undefined;
    const proxy = await startModelProxyServer({
      host: cfg.host,
      providers: cfg.providers,
      baseDir: tmp,
      upstream: async (ctx) => {
        seenKey = ctx.apiKey;
        return {
          text: "from file secret",
          model: ctx.request.model,
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    });
    try {
      const token = proxy.issueGrant({
        workspace: "cfg-test",
        policy: { allowedProviders: ["anthropic"] },
      });
      const client = new ModelProxyClient({ baseUrl: proxy.url, grantToken: token });
      const res = await client.complete({
        model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
        system: "sys",
        prompt: "hi",
        agentName: "reviewer",
        taskKey: "k1",
      });
      assert.equal(res.text, "from file secret");
      assert.equal(seenKey, "sk-ant-from-secret-file-123456");
    } finally {
      await proxy.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Direct redactSecrets sanity check
  assert.equal(
    redactSecrets("Authorization: Bearer sk-1234567890abcdef", []),
    "Authorization: Bearer [REDACTED]",
  );
});

test("L2 hardening: redacts custom provider headers, hides apiKeyFile paths, guards prototype keys, validates bedrock region, normalizes header case, and caps upstream response size", async () => {
  const customHeaderSecret = "custom-gw-token-abcdef123456";
  const realAnthropicKey = "sk-ant-real-key-87654321";
  const realOpenAiKey = "sk-openai-real-key-87654321";
  const realGeminiKey = "AIzaRealGeminiKey123456789012345";

  const upstream = await startFakeUpstream((req, res) => {
    if (req.url === "/v1/messages") {
      const body = req.body as { model?: string };
      if (body.model === "echo-custom-header-error") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`Gateway failed for header value ${customHeaderSecret}`);
        return;
      }
      if (body.model === "huge-chunked-response") {
        // Chunked response with no content-length exceeding configured cap
        res.writeHead(200, { "content-type": "application/json" });
        for (let i = 0; i < 20; i += 1) {
          res.write("a".repeat(256));
        }
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-5",
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
      return;
    }
    if (req.url.startsWith("/v1beta/models/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "ok" }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const missingSecretPath = "/nonexistent-secret-dir-999/very-private-key.txt";
  const proxy = await startModelProxyServer({
    maxUpstreamResponseBytes: 1024,
    providers: {
      anthropic: {
        kind: "anthropic",
        baseUrl: upstream.url,
        apiKey: realAnthropicKey,
        headers: {
          "X-Api-Key": "shadowed-wrong-key",
          "X-Gateway-Secret": customHeaderSecret,
        },
      },
      openai: {
        kind: "openai",
        baseUrl: upstream.url,
        apiKey: realOpenAiKey,
        headers: {
          Authorization: "Bearer shadowed-wrong-openai-key",
        },
      },
      gemini: {
        kind: "gemini",
        baseUrl: upstream.url,
        apiKey: realGeminiKey,
        headers: {
          "X-Goog-Api-Key": "shadowed-wrong-gemini-key",
        },
      },
      brokenSecret: {
        kind: "anthropic",
        baseUrl: upstream.url,
        apiKeyFile: missingSecretPath,
      },
      badBedrock: {
        kind: "bedrock",
        region: "us-east-1.attacker.invalid#",
        apiKey: "test-placeholder",
      },
    },
  });

  try {
    const token = proxy.issueGrant({
      workspace: "l2-test",
      policy: {
        allowedProviders: [
          "anthropic",
          "openai",
          "gemini",
          "brokenSecret",
          "badBedrock",
          "constructor",
          "toString",
        ],
      },
    });
    const client = new ModelProxyClient({ baseUrl: proxy.url, grantToken: token });

    // 1. Custom provider header secret is redacted on upstream errors.
    await assert.rejects(
      client.complete({
        model: { provider: "anthropic", modelId: "echo-custom-header-error" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "k-header-err",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 502);
        assert.equal(err.code, "upstream_http_error");
        assert.ok(!err.message.includes(customHeaderSecret), "custom header secret must be redacted");
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    // 2. Mixed-case extraHeaders cannot shadow/duplicate x-api-key, authorization, or x-goog-api-key.
    await client.complete({
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      system: "s",
      prompt: "p",
      agentName: "reviewer",
      taskKey: "k-anth",
    });
    await client.complete({
      model: { provider: "openai", modelId: "gpt-5" },
      system: "s",
      prompt: "p",
      agentName: "reviewer",
      taskKey: "k-oai",
    });
    await client.complete({
      model: { provider: "gemini", modelId: "gemini-2.5-pro" },
      system: "s",
      prompt: "p",
      agentName: "reviewer",
      taskKey: "k-gem",
    });

    const anthReq = upstream.requests[1]!;
    assert.equal(anthReq.headers["x-api-key"], realAnthropicKey);
    const oaiReq = upstream.requests[2]!;
    assert.equal(oaiReq.headers.authorization, `Bearer ${realOpenAiKey}`);
    const gemReq = upstream.requests[3]!;
    assert.equal(gemReq.headers["x-goog-api-key"], realGeminiKey);

    // 3. Prototype keys return 404 provider_not_configured instead of hitting Object.prototype.
    for (const protoKey of ["constructor", "toString"]) {
      await assert.rejects(
        client.complete({
          model: { provider: protoKey, modelId: "m" },
          system: "s",
          prompt: "p",
          agentName: "reviewer",
          taskKey: `k-${protoKey}`,
        }),
        (err: unknown) => {
          assert.ok(err instanceof ModelProxyError);
          assert.equal(err.status, 404);
          assert.equal(err.code, "provider_not_configured");
          return true;
        },
      );
    }

    // 4. Unreadable apiKeyFile must NOT leak host filesystem path in error message.
    await assert.rejects(
      client.complete({
        model: { provider: "brokenSecret", modelId: "claude-sonnet-4-5" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "k-missing-secret",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 502);
        assert.equal(err.code, "provider_secret_unreadable");
        assert.ok(!err.message.includes(missingSecretPath), "must not leak apiKeyFile host path");
        assert.ok(!err.message.includes("very-private-key"), "must not leak filename");
        return true;
      },
    );

    // 5. Invalid Bedrock region is rejected before any upstream fetch.
    await assert.rejects(
      client.complete({
        model: { provider: "badBedrock", modelId: "anthropic.claude-sonnet" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "k-bad-bedrock",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 502);
        assert.equal(err.code, "invalid_provider_config");
        return true;
      },
    );

    // 6. Oversized chunked upstream response is rejected cleanly with 502 upstream_response_too_large.
    await assert.rejects(
      client.complete({
        model: { provider: "anthropic", modelId: "huge-chunked-response" },
        system: "s",
        prompt: "p",
        agentName: "reviewer",
        taskKey: "k-huge",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelProxyError);
        assert.equal(err.status, 502);
        assert.equal(err.code, "upstream_response_too_large");
        return true;
      },
    );
  } finally {
    await proxy.close();
    await upstream.close();
  }
});
