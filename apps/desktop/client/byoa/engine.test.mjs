import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command, decode, plan, run } from "./engine.mjs";

const task = '修复订单 $(echo danger) "测试"';
const role = { role: "专家", profile: "local", prompt: "核查" };
const flow = (...steps) => JSON.stringify({ steps });
const sample = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const local = {
  type: "custom",
  bin: process.execPath,
  args: ["-e", "process.stdin.pipe(process.stdout)"],
};
const options = {
  task,
  text: flow(role),
  profiles: { local },
  approve: async () => true,
};

test("单人和团队模板可以读取", () => {
  assert.equal(plan(sample("example.yaml")).length, 1);
  assert.deepEqual(
    plan(sample("team.yaml")).map((s) => s.profile),
    ["claude", "codex", "gemini"],
  );
});
test("YAML 不得指定任意本地配置、重复键、别名或空流程", () => {
  for (const text of [
    flow({ ...role, profile: "__proto__" }),
    flow(),
    "steps: []\nsteps: []",
    "steps: [&a {profile: codex, role: a, prompt: b}, *a]",
    flow({ ...role, retries: 9 }),
  ])
    assert.throws(() => plan(text));
});
test("画布拓扑顺序、节点绑定和分支保护", () => {
  const doc = {
    nodes: [
      { type: "end", id: "e" },
      { type: "role", id: "r", label: "评审" },
      { type: "start", id: "s" },
    ],
    edges: [
      { sourceNodeId: "s", targetNodeId: "r" },
      { sourceNodeId: "r", targetNodeId: "e" },
    ],
    byoa: { r: "gemini" },
  };
  assert.equal(plan(JSON.stringify(doc))[0].profile, "gemini");
  doc.edges.push({ sourceNodeId: "s", targetNodeId: "e" });
  assert.throws(() => plan(JSON.stringify(doc)));
});
test("默认只读 Codex 和思考强度参数", () => {
  const args = command({ type: "codex", model: "gpt", effort: "high" });
  assert.ok(
    args.includes("read-only") &&
      args.includes('model_reasoning_effort="high"'),
  );
  assert.ok(command({ type: "claude" }).includes("--verbose"));
  assert.ok(command({ type: "gemini" }).includes("stream-json"));
});
test("不把工具调用当正文", () => {
  assert.equal(
    decode({
      type: "item.completed",
      item: { type: "command_execution", text: "hidden" },
    }),
    undefined,
  );
  assert.throws(() => decode({ type: "turn.failed" }));
});
test("标准输入保留字面量、历史上下文和每步检查点", async () => {
  const checkpoints = [];
  const turns = await run({
    ...options,
    text: flow(role, role),
    save: (ts) => checkpoints.push(ts.length),
  });
  assert.ok(turns[0].output.includes(task));
  assert.ok(turns[1].output.includes("output"));
  assert.deepEqual(checkpoints, [1, 2]);
});
test("人工拒绝后不启动", async () => {
  await assert.rejects(run({ ...options, approve: async () => false }), /取消/);
});
test("可中止运行中的子进程", async () => {
  const controller = new AbortController();
  const result = run({
    ...options,
    profiles: { local: { ...local, args: ["-e", "setInterval(()=>{},1000)"] } },
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(result, /abort/i);
});
test("缺失 CLI 在确认后切换", async () => {
  const turns = await run({
    ...options,
    profiles: {
      local,
      missing: { type: "codex", bin: join(tmpdir(), "byoa-missing-123") },
    },
    text: flow({ ...role, profile: "missing", fallback: ["local"] }),
  });
  assert.equal(turns[0].id, "local");
});
for (const [type, event] of Object.entries({
  codex: {
    type: "item.completed",
    item: { type: "agent_message", text: "通过" },
  },
  gemini: { type: "message", role: "assistant", content: "通过" },
  claude: {
    type: "assistant",
    message: { content: [{ type: "text", text: "通过" }] },
  },
}))
  test(
    type + " 模拟 CLI 子进程协议",
    { skip: process.platform === "win32" },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "byoa-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const bin = join(dir, "fake");
      writeFileSync(
        bin,
        "#!/usr/bin/env node\nprocess.stdin.resume();console.log(" +
          JSON.stringify(JSON.stringify(event)) +
          ")",
        { mode: 0o700 },
      );
      const [turn] = await run({
        ...options,
        profiles: { local: { type, bin } },
      });
      assert.equal(turn.output, "通过");
    },
  );
async function server(t, handler) {
  const s = createServer(handler);
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(() => s.close());
  return {
    type: "api",
    model: "demo",
    url: "http://127.0.0.1:" + s.address().port + "/v1/chat/completions",
  };
}
test("429 后重试、SSE 分片、用量与限额", async (t) => {
  let calls = 0;
  const api = await server(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.ok(JSON.parse(body).messages[0].content.includes(task));
    if (++calls === 1) return res.writeHead(429).end();
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "x-ratelimit-remaining-tokens": "87",
    });
    res.write('data: {"choices":[{"delta":');
    res.end(
      '{"content":"通过"}}]}\r\n\r\ndata: {"usage":{"total_tokens":13}}\n\ndata: [DONE]\n\n',
    );
  });
  const [turn] = await run({
    ...options,
    profiles: { local: api },
    text: flow({ ...role, retries: 1 }),
  });
  assert.equal(calls, 2);
  assert.equal(turn.output, "通过");
  assert.equal(turn.stats.usage.total_tokens, 13);
  assert.equal(turn.stats.remainingTokens, "87");
});
test("已输出后断流禁止自动重试", async (t) => {
  let calls = 0;
  const api = await server(t, (_, res) => {
    calls++;
    res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  });
  await assert.rejects(
    run({
      ...options,
      profiles: { local: api },
      text: flow({ ...role, retries: 2 }),
    }),
    /中断/,
  );
  assert.equal(calls, 1);
});
test("API 返回普通 JSON", async (t) => {
  const api = await server(t, (_, res) =>
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end('{"choices":[{"message":{"content":"OK"}}]}'),
  );
  assert.equal(
    (await run({ ...options, profiles: { local: api } }))[0].output,
    "OK",
  );
});
