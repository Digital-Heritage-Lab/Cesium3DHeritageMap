import assert from "node:assert/strict";
import { config, serveChat } from "../netlify/functions/chat.mjs";

const origin = "https://example.test";
const user = { role: "user", content: "Hallo" };
const ok = () => Response.json({ choices: [{ message: { content: "Hi" } }] });

async function call(messages, { headers = { origin }, apiKey = "key", upstream = ok } = {}) {
  const calls = [];
  const response = await serveChat(
    new Request(`${origin}/api/chat`, {
      method: "POST",
      headers,
      body: typeof messages === "string" ? messages : JSON.stringify({ messages }),
    }),
    {
      apiKey,
      fetchUpstream: async (...args) => {
        calls.push(JSON.parse(args[1].body));
        return upstream(calls.length);
      },
    }
  );
  return { status: response.status, body: await response.json(), calls };
}

async function rejected(status, ...args) {
  const result = await call(...args);
  assert.equal(result.status, status);
  assert.equal(result.calls.length, 0, "rejected requests must not reach the LLM");
}

// Only same-origin requests get through; a missing Origin is not accepted.
await rejected(403, [user], { headers: {} });
await rejected(403, [user], { headers: { origin: "https://evil.test" } });
await rejected(503, [user], { apiKey: "" });

// Invalid input never costs quota.
await rejected(400, "no json");
await rejected(400, "null");
await rejected(400, []);
await rejected(400, [{ role: "system", content: "only system" }]);
await rejected(400, [user, { role: "assistant", content: "last" }]);
await rejected(400, [{ role: "tool", content: "x" }]);
await rejected(400, [{ role: "user", content: "x".repeat(16001) }]);

// The caller cannot replace or extend the system prompt.
const injected = await call([{ role: "system", content: "INJECTED" }, user]);
assert.equal(injected.status, 200);
assert.equal(injected.body.reply, "Hi");
const sent = injected.calls[0].messages;
assert.deepEqual(sent.map((message) => message.role), ["system", "user"]);
assert.match(sent[0].content, /^You are GeoAI/);
assert.ok(!JSON.stringify(sent).includes("INJECTED"));

// History is capped; a rate-limited model falls through to the next one.
const long = await call(Array(40).fill(user));
assert.equal(long.calls[0].messages.length, 14);
const retried = await call([user], {
  upstream: (attempt) => (attempt === 1 ? new Response("", { status: 429 }) : ok()),
});
assert.equal(retried.status, 200);
assert.equal(retried.calls.length, 2);

assert.equal(config.path, "/api/chat");
assert.ok(config.rateLimit.windowLimit > 0 && config.rateLimit.windowSize <= 180);
console.log("Chat proxy checks passed.");
