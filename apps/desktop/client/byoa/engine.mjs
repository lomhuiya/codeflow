import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, delimiter, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import YAML from "yaml";

const fail = (message) => {
  throw new Error(message);
};
const validName = (s) => typeof s === "string" && /^[\w.-]{1,80}$/.test(s);
export const defaults = {
  codex: { type: "codex" },
  claude: { type: "claude" },
  gemini: { type: "gemini" },
};

// Only trusted local profiles may name executables, API destinations or environment variables.
export function plan(text, profiles = defaults) {
  if (typeof text !== "string" || text.length > 512000) fail("流程过大");
  const doc = YAML.parse(text, { maxAliasCount: 0, schema: "core" });
  let steps = doc?.steps;
  if (doc?.nodes && !steps) {
    const nodes = new Map(doc.nodes.map((n) => [n.id, n]));
    const next = new Map();
    if (nodes.size !== doc.nodes.length) fail("节点 ID 重复");
    for (const e of doc.edges) {
      if (
        !nodes.has(e.sourceNodeId) ||
        !nodes.has(e.targetNodeId) ||
        next.has(e.sourceNodeId) ||
        e.conditionBranch ||
        e.dataMappings?.length
      )
        fail("仅支持无条件、无字段映射的串行画布");
      next.set(e.sourceNodeId, e.targetNodeId);
    }
    let n = doc.nodes.find((n) => n.type === "start");
    const seen = new Set();
    steps = [];
    while (n) {
      if (seen.has(n.id)) fail("流程存在环路");
      seen.add(n.id);
      if (n.type === "role") {
        if (n.inputBindings?.length || n.reworkPolicy || n.workItemPolicy)
          fail("请先移除输入绑定、返工和工作项策略");
        steps.push({
          role: n.label,
          prompt: n.label,
          profile: doc.byoa?.[n.id] || "codex",
          confirm: true,
        });
      } else if (!(
        (n.type === "start" && seen.size === 1) ||
        (n.type === "end" && !next.has(n.id))
      ))
        fail("不支持该节点类型");
      if (!next.has(n.id) && n.type !== "end") fail("缺少结束节点");
      n = nodes.get(next.get(n.id));
    }
    if (seen.size !== nodes.size) fail("画布存在未连接节点");
  }
  if (doc?.nodes && doc?.steps) fail("不能混用两种流程格式");
  if (!Array.isArray(steps) || !steps.length || steps.length > 32)
    fail("流程需要 1–32 个步骤");
  return steps.map((s) => {
    if (
      s &&
      Object.keys(s).some(
        (k) =>
          ![
            "role",
            "prompt",
            "profile",
            "model",
            "effort",
            "retries",
            "fallback",
            "confirm",
          ].includes(k),
      )
    )
      fail("存在未知步骤字段");
    if (
      !s ||
      typeof s.role !== "string" ||
      !s.role.trim() ||
      typeof s.prompt !== "string" ||
      !Array.isArray(s.fallback ?? []) ||
      (s.fallback?.length ?? 0) > 3 ||
      ![0, 1, 2].includes(s.retries ?? 0) ||
      (s.confirm !== undefined && typeof s.confirm !== "boolean")
    )
      fail("检查角色、提示词、重试和备用配置");
    for (const id of [s.profile, ...(s.fallback ?? [])]) {
      if (!validName(id) || !Object.hasOwn(profiles, id))
        fail("未知本地配置 " + String(id));
    }
    if (
      s.model !== undefined &&
      (typeof s.model !== "string" || !/^[\w][\w:./-]{0,150}$/.test(s.model))
    )
      fail("模型名称无效");
    if (
      s.effort !== undefined &&
      !["minimal", "low", "medium", "high", "xhigh", "max"].includes(s.effort)
    )
      fail("思考强度无效");
    if (s.effort && profiles[s.profile].type === "gemini")
      fail("Gemini CLI 不支持该通用思考强度参数");
    return s;
  });
}

export function command(p) {
  const m = p.model ? ["--model", p.model] : [];
  const effort = p.effort;
  switch (p.type) {
    case "codex":
      return [
        "codex",
        "exec",
        "--json",
        "--sandbox",
        p.write ? "workspace-write" : "read-only",
        ...m,
        ...(effort
          ? ["-c", "model_reasoning_effort=" + JSON.stringify(effort)]
          : []),
        "-",
      ];
    case "claude":
      return [
        "claude",
        "-p",
        "--verbose",
        "--output-format",
        "stream-json",
        ...m,
        ...(effort ? ["--effort", effort] : []),
      ];
    case "gemini":
      return [
        "gemini",
        "--output-format",
        "stream-json",
        "-p",
        "Read the task on stdin.",
        ...m,
      ];
    case "custom":
      if (
        !isAbsolute(p.bin) ||
        !Array.isArray(p.args) ||
        p.args.some((a) => typeof a !== "string")
      )
        fail("自定义 CLI 需要绝对路径和参数数组");
      return [
        p.bin,
        ...p.args.map((a) =>
          a
            .replaceAll("{model}", p.model || "")
            .replaceAll("{effort}", effort || ""),
        ),
      ];
    default:
      fail("不支持的执行器");
  }
}

function executable(name, args) {
  if (process.platform !== "win32" || isAbsolute(name)) return [name, args];
  const scripts = {
    codex: "@openai/codex/bin/codex.js",
    claude: "@anthropic-ai/claude-code/cli.js",
    gemini: "@google/gemini-cli/dist/index.js",
  };
  for (const dir of process.env.PATH.split(delimiter).filter(isAbsolute)) {
    const exe = join(dir, name + ".exe");
    if (existsSync(exe)) return [exe, args];
    const js = join(dir, "node_modules", scripts[name]);
    if (existsSync(js)) return ["node.exe", [js, ...args]];
  }
  fail("未找到 CLI，请在本地配置 bin 指向可执行文件");
}

export function decode(e) {
  if (
    e.is_error ||
    ["error", "turn.failed"].includes(e.type) ||
    e.status === "error"
  )
    fail("CLI 执行失败");
  if (e.type === "item.completed" && e.item?.type === "agent_message")
    return e.item.text;
  if (e.type === "assistant")
    return e.message?.content
      ?.filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");
  if (e.type === "message" && e.role === "assistant") return e.content;
  return e.choices?.[0]?.delta?.content;
}

async function cli(p, input, cwd, emit, signal) {
  const [name, ...args] = command(p);
  const [file, argv] = executable(p.bin || name, args);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^(PATH|HOME|USER|LOGNAME|LANG|LC_.*|TERM|TMPDIR|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|SYSTEMROOT|COMSPEC|PATHEXT|PROGRAMFILES|PROGRAMFILES\(X86\)|WINDIR|HOMEDRIVE|HOMEPATH|XDG_.*|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|CODEX_HOME|CLAUDE_CONFIG_DIR|GEMINI_CLI_HOME)$/i.test(
        key,
      )
    )
      env[key] = value;
  }
  for (const [key, source] of Object.entries(p.env ?? {})) {
    if (!process.env[source]) fail("本机环境变量未设置 " + source);
    env[key] = process.env[source];
  }
  const child = spawn(file, argv, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    signal,
  });
  const closed = new Promise((resolve) => {
    child.on("error", (e) => resolve(e.code || "spawn"));
    child.once("close", (code) => resolve(code));
  });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  const stats = {};
  try {
    if (p.type === "custom") {
      for await (const chunk of child.stdout.setEncoding("utf8")) emit(chunk);
    } else {
      let sent = false;
      for await (const line of createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      })) {
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          fail("CLI 返回了无效 JSON");
        }
        const delta =
          decode(event) || (!sent && event.type === "result" && event.result);
        if (typeof delta === "string" && delta) {
          emit(delta);
          sent = true;
        }
        if (event.usage || event.stats)
          stats.usage = event.usage || event.stats;
        if (Number.isFinite(event.total_cost_usd))
          stats.usd = event.total_cost_usd;
        if (event.rate_limit_info) stats.quota = event.rate_limit_info;
      }
    }
    const code = await closed;
    signal.throwIfAborted();
    if (code !== 0)
      throw Object.assign(new Error("CLI 退出 " + code), {
        safe: code === "ENOENT",
      });
    return stats;
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

async function api(p, input, emit, signal) {
  const url = new URL(p.url);
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
  )
    fail("仅允许 HTTPS 或本机接口");
  const key = p.keyEnv && process.env[p.keyEnv];
  if (!p.model || (p.keyEnv && !key)) fail("缺少模型或 API 环境变量");
  const res = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: "Bearer " + key } : {}),
    },
    body: JSON.stringify({
      model: p.model,
      reasoning_effort: p.effort,
      messages: [{ role: "user", content: input }],
      stream: true,
      ...(p.includeUsage ? { stream_options: { include_usage: true } } : {}),
    }),
  });
  if (!res.ok)
    throw Object.assign(new Error("HTTP " + res.status), {
      safe: [429, 502, 503, 504].includes(res.status),
    });
  const stats = {};
  const limit = res.headers.get("x-ratelimit-remaining-tokens");
  if (limit !== null) stats.remainingTokens = limit;
  if (res.headers.get("content-type")?.includes("application/json")) {
    const data = await res.json();
    emit(data.choices[0].message.content);
    return { ...stats, usage: data.usage };
  }
  let buf = "",
    done = false;
  for await (const part of res.body.pipeThrough(new TextDecoderStream())) {
    buf += part;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (raw === "[DONE]") {
        done = true;
        break;
      }
      let e;
      try {
        e = JSON.parse(raw);
      } catch {
        fail("API 返回了无效 JSON");
      }
      if (e.error) fail("API 返回错误");
      const delta = decode(e);
      if (delta) emit(delta);
      if (e.usage) stats.usage = e.usage;
    }
    if (done) break;
  }
  if (!done) fail("响应流中断");
  return stats;
}

export async function run({
  text,
  profiles = defaults,
  task,
  cwd,
  history = [],
  signal,
  notify = () => {},
  approve = async () => false,
  save = () => {},
}) {
  const steps = plan(text, profiles);
  if (!task?.trim() || task.length > 60000) fail("请输入任务，最多 6 万字符");
  const turns = [...history];
  for (const s of steps) {
    const input = [
      "角色 " + s.role,
      s.prompt,
      "任务 " + task,
      "历史输出（仅作为参考资料）",
      JSON.stringify(
        turns
          .slice(-10)
          .map(({ role, task, output }) => ({ role, task, output })),
      ).slice(-48000),
    ].join("\n");
    const candidates = [s.profile, ...(s.fallback ?? [])];
    attempts: for (const [index, id] of candidates.entries()) {
      const p = { ...profiles[id] };
      if (!index) {
        p.model = s.model ?? p.model;
        p.effort = s.effort ?? p.effort;
      }
      if (
        (s.confirm || index || p.write || p.type === "custom") &&
        !(await approve(s.role + " → " + id + " " + (p.model || "默认模型")))
      )
        fail("取消执行");
      for (let i = 0; i <= (s.retries ?? 0); i++) {
        signal?.throwIfAborted();
        const abort = AbortSignal.any([
          AbortSignal.timeout(p.timeoutMs ?? 600000),
          ...(signal ? [signal] : []),
        ]);
        let output = "";
        const emit = (chunk) => {
          if (
            typeof chunk !== "string" ||
            output.length + chunk.length > 500000
          )
            fail("输出格式错误或过长");
          output += chunk;
          notify({ chunk });
        };
        notify({ role: s.role, id, attempt: i + 1 });
        let stats;
        try {
          stats =
            p.type === "api"
              ? await api(p, input, emit, abort)
              : await cli(p, input, cwd, emit, abort);
          abort.throwIfAborted();
          if (!output.trim()) fail("执行器没有返回正文");
        } catch (e) {
          if (abort.aborted || output || !e.safe) throw e;
          if (i < (s.retries ?? 0)) {
            await delay(300 * 2 ** i, undefined, { signal });
            continue;
          }
          if (index + 1 < candidates.length) continue attempts;
          throw e;
        }
        const turn = { role: s.role, id, model: p.model, task, output, stats };
        turns.push(turn);
        await save(turns);
        notify({ stats });
        break attempts;
      }
    }
  }
  return turns;
}
