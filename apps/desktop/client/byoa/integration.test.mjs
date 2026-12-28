import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { run, plan, command } from "./engine.mjs";
import { git, prepareGroup } from "./worktrees.mjs";
import { deliver } from "./delivery.mjs";
import { design } from "./supervisor.mjs";
import { sessionId, previousId, identity } from "./sessions.mjs";

const uuid = "12345678-abcd-4000-abcd-123456789abc";
const posix = { skip: process.platform === "win32" };
const approve = async () => true;
async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), "byoa-qa-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await git(cwd, "init", "-b", "main");
  await git(cwd, "config", "user.name", "BYOA test");
  await git(cwd, "config", "user.email", "byoa@example.invalid");
  await writeFile(join(cwd, "sample.txt"), "original\n");
  await git(cwd, "add", "sample.txt");
  await git(cwd, "commit", "-m", "initial");
  return { dir, cwd, baseSha: await git(cwd, "rev-parse", "HEAD") };
}
const flow = (steps) => JSON.stringify({ steps });
const step = {
  role: "A",
  profile: "worker",
  prompt: "task",
  parallel: "feature",
  isolate: true,
};
test("并行修改同名文件仍隔离，两个分支保留且主工作区无变更", async (t) => {
  const { cwd, baseSha } = await repo(t);
  const worker = {
    type: "custom",
    bin: process.execPath,
    args: [
      "-e",
      'process.stdin.once("data",d=>{require("fs").writeFileSync("sample.txt",String(d).split("\\n")[0]);console.log("done")})',
    ],
  };
  const turns = await run({
    cwd,
    task: "test",
    profiles: { worker },
    text: flow([step, { ...step, role: "B" }]),
    approve,
  });
  assert.notEqual(turns[0].worktree.path, turns[1].worktree.path);
  for (const turn of turns) {
    assert.equal(turn.worktree.base, baseSha);
    assert.equal(
      await git(turn.worktree.path, "branch", "--show-current"),
      turn.worktree.branch,
    );
    assert.equal(
      await readFile(join(turn.worktree.path, "sample.txt"), "utf8"),
      "角色 " + turn.role,
    );
  }
  assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "original\n");
  assert.equal(await git(cwd, "status", "--porcelain"), "");
});
test("拒绝未提交的基线、混合隔离、未授权创建和隐式汇合", async (t) => {
  const { cwd } = await repo(t);
  const profiles = { worker: { type: "codex", write: true } };
  assert.throws(() =>
    plan(flow([step, { ...step, isolate: false }]), profiles),
  );
  assert.throws(() =>
    plan(
      flow([step, step, { role: "C", profile: "worker", prompt: "review" }]),
      profiles,
    ),
  );
  await assert.rejects(
    run({ cwd, task: "test", profiles, text: flow([step, step]) }),
    /取消隔离/,
  );
  await writeFile(join(cwd, "pending"), "pending");
  await assert.rejects(
    prepareGroup(cwd, [step], () => {}),
    /未提交/,
  );
  assert.equal(await git(cwd, "branch", "--list", "byoa/*"), "");
});
test("会话 ID 与账号配置及目录绑定，拒绝任意路径和最近会话", () => {
  for (const [type, event] of Object.entries({
    codex: { type: "thread.started", thread_id: uuid },
    claude: { type: "system", subtype: "init", session_id: uuid },
    gemini: { type: "init", session_id: uuid },
  })) {
    const p = { type, model: "x" };
    assert.equal(sessionId(type, event), uuid);
    const key = identity("a", "one", p);
    const last = { session: { key, id: uuid } };
    assert.equal(previousId(last, key), uuid);
    assert.equal(
      previousId({ session: { key, id: "../../tmp" } }, key),
      undefined,
    );
    for (const change of [
      identity("b", "one", p),
      identity("a", "two", p),
      identity("a", "one", { ...p, write: true }),
    ])
      assert.equal(previousId(last, change), undefined);
    const args = command({ ...p, resumeId: uuid });
    assert.ok(args.includes(uuid) && !args.includes("--last"));
  }
});
async function fake(dir, code) {
  const bin = join(dir, "mock");
  await writeFile(
    bin,
    "#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{" +
      code +
      "})\n",
    { mode: 0o700 },
  );
  return { type: "codex", bin };
}
const reply = (output) =>
  "console.log(" +
  JSON.stringify(
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: output },
    }),
  ) +
  ")";
test(
  "模拟 CLI 连续两轮只在同一配置续接，有效 UUID 写入参数",
  posix,
  async (t) => {
    const { dir, cwd } = await repo(t);
    const mock = await fake(
      dir,
      'console.log(JSON.stringify({type:"thread.started",thread_id:"' +
        uuid +
        '"}));console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:process.argv.slice(2).join(" ")}}))',
    );
    const options = {
      cwd,
      profiles: { mock },
      nativeChat: true,
      task: "test",
      text: flow([{ role: "chat", profile: "mock", prompt: "hello" }]),
    };
    const history = await run(options);
    assert.equal(history[0].session.id, uuid);
    const next = await run({ ...options, history });
    assert.match(next[1].output, /exec resume/);
    assert.ok(next[1].output.includes(uuid));
    assert.doesNotMatch(
      (await run({ ...options, history, nativeChat: false }))[1].output,
      /exec resume/,
    );
  },
);
test("调度器仅生成计划，拒绝任意命令或未知配置", posix, async (t) => {
  const { cwd, dir } = await repo(t);
  const make = async (s) =>
    design({
      cwd,
      profile: "mock",
      task: "test",
      approve,
      profiles: { mock: await fake(dir, reply(flow([s]))) },
    });
  const safe = { role: "test", profile: "mock", prompt: "ok" };
  assert.equal(
    plan(await make(safe), { mock: { type: "codex" } })[0].confirm,
    true,
  );
  await assert.rejects(make({ ...safe, bin: "other" }), /未知步骤字段/);
  await assert.rejects(make({ ...safe, profile: "none" }), /未知本地配置/);
});
async function fixture(t) {
  const { cwd, dir, baseSha } = await repo(t);
  const [wt] = await prepareGroup(cwd, [step], () => {});
  await writeFile(join(wt.path, "sample.txt"), "edited\n");
  await git(wt.path, "add", "sample.txt");
  const policy = {
    title: "test",
    repo: "org/project",
    base: "main",
    baseSha,
    tests: [[process.execPath, "-e", "process.exit(0)"]],
    files: ["sample.txt"],
    reviewer: "review",
  };
  const profiles = { review: await fake(dir, reply("PASS")) };
  return { cwd: wt.path, profiles, policy };
}
test(
  "本地交付预检不提交，额外文件、评审拒绝和失败测试阻止交付",
  posix,
  async (t) => {
    const args = await fixture(t);
    const { cwd, policy, profiles } = args;
    assert.equal((await deliver(args)).tests, 1);
    assert.equal(await git(cwd, "rev-parse", "HEAD"), policy.baseSha);
    await assert.rejects(
      deliver({
        ...args,
        policy: {
          ...policy,
          tests: [[process.execPath, "-e", "process.exit(1)"]],
        },
      }),
    );
    await assert.rejects(
      deliver({ ...args, policy: { ...policy, files: ["unknown"] } }),
      /文件清单/,
    );
    await writeFile(
      profiles.review.bin,
      "#!/usr/bin/env node\n" + reply("REWORK"),
    );
    await assert.rejects(deliver(args), /未通过/);
    await writeFile(join(cwd, "extra"), "unexpected");
    await assert.rejects(deliver(args), /额外文件/);
  },
);
test("模拟远端交付只推已评审提交并创建草稿 PR，不合并", posix, async (t) => {
  const args = await fixture(t);
  const events = [];
  const gitCommand = async (cwd, ...cmd) => {
    if (cmd[0] === "remote") return "https://github.com/org/project.git";
    if (cmd[0] === "ls-remote")
      return args.policy.baseSha + "\trefs/heads/main";
    if (cmd[0] === "push") {
      events.push(cmd);
      return "";
    }
    return git(cwd, ...cmd);
  };
  const job = async (cwd, cmd) => {
    events.push(cmd);
    return "mock-pr";
  };
  const result = await deliver({ ...args, gitCommand, job, publish: true });
  assert.equal(result.pr, "mock-pr");
  assert.equal(events.length, 3);
  assert.equal(events[1][2], result.sha + ":refs/heads/" + result.branch);
  assert.deepEqual(events[2].slice(0, 4), ["gh", "pr", "create", "--draft"]);
  assert.equal(await git(args.cwd, "rev-parse", "main"), args.policy.baseSha);
});
