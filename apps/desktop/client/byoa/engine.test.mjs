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

const parallel = (name) => ({ ...role, role: name, parallel: "checks" });
const apiReply = (res, content) =>
  res
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ choices: [{ message: { content } }] }));
async function requestPrompt(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return JSON.parse(body).messages[0].content;
}
test(
  "并行分支独立执行，统一保存并按声明顺序汇合",
  { timeout: 5000 },
  async (t) => {
    const pending = [],
      saved = [];
    const api = await server(t, async (req, res) => {
      const input = await requestPrompt(req);
      if (input.startsWith("角色 汇总")) {
        apiReply(res, input);
        return;
      }
      pending.push({ res, input });
      if (pending.length === 2)
        for (const r of pending.reverse())
          apiReply(r.res, r.input.startsWith("角色 A") ? "第一份" : "第二份");
    });
    const turns = await run({
      ...options,
      text: flow(parallel("A"), parallel("B"), { ...role, role: "汇总" }),
      profiles: { local: api },
      save: (ts) => saved.push(ts.length),
    });
    assert.deepEqual(saved, [2, 3]);
    assert.deepEqual(
      turns.slice(0, 2).map((x) => x.output),
      ["第一份", "第二份"],
    );
    assert.match(turns[2].output, /第一份.*第二份/);
  },
);
test("拒绝并行写入、可写降级和非连续分组", () => {
  const profiles = {
    local: { type: "codex" },
    write: { type: "codex", write: true },
  };
  const a = parallel("A"),
    b = parallel("B");
  for (const doc of [
    flow(a),
    flow(a, { ...b, profile: "write" }),
    flow({ ...a, fallback: ["write"] }, b),
    flow(a, b, role, a, b),
    flow(a, b, a, b, a),
  ])
    assert.throws(() => plan(doc, profiles));
});
test("并行分支失败不会保存不完整结果或执行下游", async (t) => {
  let saved = false,
    downstream = false;
  const api = await server(t, async (req, res) => {
    const input = await requestPrompt(req);
    if (input.startsWith("角色 A")) return res.writeHead(400).end();
    if (input.startsWith("角色 专家")) downstream = true;
    apiReply(res, "ok");
  });
  await assert.rejects(
    run({
      ...options,
      text: flow(parallel("A"), parallel("B"), role),
      profiles: { local: api },
      save: () => {
        saved = true;
      },
    }),
    /HTTP 400/,
  );
  assert.equal(saved || downstream, false);
});
test("原生画布并行汇合、角色提示、模型与非法环路", () => {
  const nodes = [
    "start",
    "parallel-fork",
    "role",
    "role",
    "parallel-join",
    "end",
  ].map((type, i) => ({ id: String(i), type, label: "角色" + i }));
  const edges = ["01", "12", "13", "24", "34", "45"].map(
    ([sourceNodeId, targetNodeId]) => ({ sourceNodeId, targetNodeId }),
  );
  const doc = {
    nodes,
    edges,
    byoa: { 2: { profile: "codex", prompt: "测试指令", model: "test" } },
  };
  const result = plan(JSON.stringify(doc));
  assert.equal(result[0].parallel, result[1].parallel);
  assert.equal(result[0].prompt, "测试指令");
  assert.equal(result[0].model, "test");
  edges[4].targetNodeId = "1";
  assert.throws(() => plan(JSON.stringify(doc)));
});
const review = { ...role, role: "评审", review: 1 };
test("评审返工携带上一轮意见且仅重跑实现和评审", async (t) => {
  const requests = [],
    approvals = [];
  const api = await server(t, async (req, res) => {
    requests.push(await requestPrompt(req));
    apiReply(
      res,
      ["计划", "修改", "需要幂等检查\nREWORK", "修复", "PASS", "交付"][
        requests.length - 1
      ],
    );
  });
  await run({
    ...options,
    profiles: { local: api },
    text: flow({ ...role, role: "计划" }, role, review, {
      ...role,
      role: "交付",
    }),
    approve: async (msg) => {
      approvals.push(msg);
      return true;
    },
  });
  assert.equal(requests.length, 6);
  assert.equal(approvals.length, 1);
  assert.match(requests[3], /需要幂等检查/);
});
test("返工上限、人工拒绝、缺失结论一律停止", async (t) => {
  let verdict = "REWORK";
  const api = await server(t, async (req, res) => {
    await requestPrompt(req);
    apiReply(res, verdict);
  });
  const o = { ...options, profiles: { local: api }, text: flow(role, review) };
  await assert.rejects(run(o), /返工上限/);
  await assert.rejects(run({ ...o, approve: async () => false }), /取消返工/);
  verdict = "大致通过";
  await assert.rejects(run(o), /缺少明确评审结论/);
});
test("分流模板只执行确认过的分支，未知值和拒绝都停止", async (t) => {
  const text = sample("triage.yaml");
  let reply = "ROUTE docs";
  const api = await server(t, async (req, res) => {
    await requestPrompt(req);
    apiReply(res, reply);
  });
  const o = {
    ...options,
    text,
    profiles: { claude: api, codex: api, gemini: api },
  };
  assert.deepEqual(
    (await run(o)).map((x) => x.role),
    ["需求分流", "文案", "验收"],
  );
  reply = "ROUTE code";
  assert.deepEqual(
    (await run(o)).map((x) => x.role),
    ["需求分流", "开发", "验收"],
  );
  await assert.rejects(run({ ...o, approve: async () => false }), /取消分流/);
  reply = "ROUTE other";
  await assert.rejects(run(o), /分流输出无效/);
});
test("分流与评审配置按整体预检，避免执行半个流程", () => {
  assert.equal(plan(sample("review.yaml")).length, 4);
  const a = { ...role, profile: "codex" };
  for (const doc of [
    flow({ ...a, when: "a" }),
    flow({ ...a, routes: ["a", "b"] }, { ...a, when: "a" }),
    flow({ ...a, review: 2 }),
  ])
    assert.throws(() => plan(doc));
});
