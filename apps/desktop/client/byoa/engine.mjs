import { prepareGroup } from "./worktrees.mjs";
import { identity, previousId, sessionId } from "./sessions.mjs";
import { compileCanvas } from "./graph.mjs";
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
  if (doc?.nodes && !steps) steps = compileCanvas(doc);
  if (doc?.nodes && doc?.steps) fail("不能混用两种流程格式");
  if (!Array.isArray(steps) || !steps.length || steps.length > 32)
    fail("流程需要 1–32 个步骤");
  const groups = new Set();
  const checked = steps.map((s, i) => {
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
            "parallel",
            "isolate",
            "review",
            "routes",
            "when",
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
    if (s.isolate !== undefined && typeof s.isolate !== "boolean")
      fail("isolate 必须为布尔值");
    if (s.isolate) {
      if (
        !s.parallel ||
        steps.slice(i).some((t) => t?.parallel !== s.parallel) ||
        steps.some((t) => t?.parallel === s.parallel && !t.isolate)
      )
        fail("隔离编码只允许在流程末尾的完整并行组中启用");
      if (
        [s.profile, ...(s.fallback ?? [])].some(
          (id) => profiles[id].type === "api",
        )
      )
        fail("隔离编码需要本机 CLI");
    }
    if (s.parallel !== undefined) {
      if (!validName(s.parallel)) fail("并行组名无效");
      if (steps[i - 1]?.parallel !== s.parallel) {
        if (groups.has(s.parallel)) fail("并行组必须连续");
        groups.add(s.parallel);
        const size = steps.filter((x) => x?.parallel === s.parallel).length;
        if (size < 2 || size > 4) fail("并行组需要 2–4 个角色");
      }
      for (const id of [s.profile, ...(s.fallback ?? [])]) {
        const p = profiles[id];
        if (!s.isolate && (p.write || !["codex", "api"].includes(p.type)))
          fail("并行仅允许只读 Codex 或文本 API，含备用配置");
      }
    }
    if (s.routes !== undefined) {
      if (
        !Array.isArray(s.routes) ||
        s.routes.length < 2 ||
        s.routes.length > 4 ||
        s.routes.some((x) => !validName(x)) ||
        new Set(s.routes).size !== s.routes.length ||
        s.parallel ||
        s.review ||
        s.when !== undefined
      )
        fail("分流步骤需单独配置 2–4 个不同的分支名");
    }
    if (s.when !== undefined && (!validName(s.when) || s.parallel || s.review))
      fail("条件只支持普通串行步骤");
    if (
      s.review !== undefined &&
      (![1, 2, 3].includes(s.review) ||
        s.parallel ||
        !i ||
        steps[i - 1]?.parallel ||
        steps[i - 1]?.review ||
        steps[i - 1]?.routes ||
        steps[i - 1]?.when)
    )
      fail("评审需紧跟单个实现步骤，返工上限为 1–3");
    if (s.effort && profiles[s.profile].type === "gemini")
      fail("Gemini CLI 不支持该通用思考强度参数");
    return s;
  });
  let choices;
  for (const s of checked) {
    if (s.when) {
      if (!choices?.has(s.when)) fail("条件必须紧跟匹配的分流步骤");
      choices.set(s.when, true);
    } else {
      if (choices && [...choices.values()].includes(false))
        fail("每个分支都需要执行步骤");
      choices = s.routes
        ? new Map(s.routes.map((key) => [key, false]))
        : undefined;
    }
  }
  if (choices && [...choices.values()].includes(false))
    fail("每个分支都需要执行步骤");
  return checked;
}

export function command(p) {
  const m = p.model ? ["--model", p.model] : [];
  const effort = p.effort;
  switch (p.type) {
    case "codex":
      return [
        "codex",
        "exec",
        ...(p.resumeId ? ["resume"] : []),
        "--json",
        ...(!p.resumeId
          ? ["--sandbox", p.write ? "workspace-write" : "read-only"]
          : [
              "-c",
              "sandbox_mode=" +
                JSON.stringify(p.write ? "workspace-write" : "read-only"),
            ]),
        ...m,
        ...(effort
          ? ["-c", "model_reasoning_effort=" + JSON.stringify(effort)]
          : []),
        ...(p.resumeId ? [p.resumeId] : []),
        "-",
      ];
    case "claude":
      return [
        "claude",
        ...(p.resumeId ? ["--resume", p.resumeId] : []),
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
        ...(p.resumeId ? ["--resume", p.resumeId] : []),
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

async function cli(p, input, cwd, emit, signal, capture) {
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
        const sid = sessionId(p.type, event);
        if (sid) capture(sid);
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
  nativeChat = false,
  signal,
  notify = () => {},
  approve = async () => false,
  save = () => {},
}) {
  const steps = plan(text, profiles);
  if (!task?.trim() || task.length > 60000) fail("请输入任务，最多 6 万字符");
  const turns = [...history];
  async function execute(s, signal, report, context, worktree) {
    const input = [
      "角色 " + s.role,
      s.prompt,
      ...(s.routes
        ? [
            "最后独占一行输出 ROUTE 加空格和一个分支名。允许的分支：" +
              s.routes.join(", "),
          ]
        : []),
      ...(s.review
        ? ["最后独占一行输出 PASS 或 REWORK，前面给出依据和可执行的修改意见。"]
        : []),
      "任务 " + task,
      "历史输出（仅作为参考资料）",
      JSON.stringify(
        context.slice(-10).map(({ role, task: previous, output }, i, all) => {
          const limit = Math.floor(48000 / all.length);
          const text =
            output.length <= limit
              ? output
              : output.slice(0, limit / 2) + "…" + output.slice(-limit / 2);
          return {
            role,
            task: previous === task ? undefined : previous?.slice(0, 1000),
            output: text,
          };
        }),
      ),
    ].join("\n");
    const candidates = [s.profile, ...(s.fallback ?? [])];
    attempts: for (const [index, id] of candidates.entries()) {
      const p = { ...profiles[id] };
      if (!index) {
        p.model = s.model ?? p.model;
        p.effort = s.effort ?? p.effort;
      }
      const sessionKey =
        nativeChat &&
        steps.length === 1 &&
        ["codex", "claude", "gemini"].includes(p.type)
          ? identity(cwd, id, p, s.role, s.prompt)
          : null;
      delete p.resumeId;
      if (sessionKey) p.resumeId = previousId(context.at(-1), sessionKey);
      signal?.throwIfAborted();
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
          report({ chunk });
        };
        report({ role: s.role, id, attempt: i + 1 });
        let stats,
          sid = p.resumeId;
        try {
          stats =
            p.type === "api"
              ? await api(p, input, emit, abort)
              : await cli(
                  p,
                  p.resumeId
                    ? ["角色 " + s.role, s.prompt, "任务 " + task].join("\n")
                    : input,
                  worktree?.path ?? cwd,
                  emit,
                  abort,
                  (value) => {
                    sid = value;
                  },
                );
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
        if (worktree) turn.worktree = worktree;
        if (sessionKey && sid) turn.session = { key: sessionKey, id: sid };
        if (p.resumeId) report({ message: "已续接 " + id + " 的 CLI 会话" });
        report({ stats });
        return turn;
      }
    }
    fail("未找到可用配置");
  }
  const rounds = new Map();
  let selected;
  for (let i = 0; i < steps.length; i++) {
    signal?.throwIfAborted();
    const step = steps[i];
    if (step.when && step.when !== selected) {
      notify({ message: "跳过 " + step.role + "（" + step.when + "）" });
      continue;
    }
    if (step.parallel) {
      const group = steps.filter((s) => s.parallel === step.parallel);
      if (
        step.isolate &&
        !(await approve(
          "从当前 HEAD 创建 " +
            group.length +
            " 个独立分支和相邻工作目录？完成或失败后均保留目录，不合并。",
        ))
      )
        fail("取消隔离编码");
      const worktrees = step.isolate
        ? await prepareGroup(cwd, group, notify, signal)
        : [];
      const cancel = new AbortController();
      const combined = signal
        ? AbortSignal.any([signal, cancel.signal])
        : cancel.signal;
      const logs = group.map(() => []);
      let failed;
      notify({ message: "并行开始：" + group.map((s) => s.role).join(" / ") });
      const results = await Promise.allSettled(
        group.map(async (s, k) => {
          try {
            return await execute(
              s,
              combined,
              (e) => logs[k].push(e),
              turns,
              worktrees[k],
            );
          } catch (error) {
            if (!failed) {
              failed = error;
              cancel.abort();
            }
            throw error;
          }
        }),
      );
      for (const log of logs) for (const event of log) notify(event);
      if (failed) throw failed;
      signal?.throwIfAborted();
      turns.push(...results.map((r) => r.value));
      i += group.length - 1;
    } else {
      const result = await execute(step, signal, notify, turns);
      turns.push(result);
    }
    await save(turns);
    if (step.routes) {
      const line = turns.at(-1).output.trim().split(/\r?\n/).at(-1).trim();
      selected = step.routes.find((key) => line === "ROUTE " + key);
      if (!selected) fail("分流输出无效，已停止");
      if (!(await approve("执行分支 " + selected + " ？"))) fail("取消分流");
      notify({ message: "选择分支 " + selected });
    }
    if (step.review) {
      const verdict = turns.at(-1).output.trim().split(/\r?\n/).at(-1).trim();
      if (verdict === "PASS") continue;
      if (verdict !== "REWORK") fail("缺少明确评审结论，已暂停交付");
      const count = rounds.get(i) ?? 0;
      if (count >= step.review) fail("达到返工上限，需要人工复核");
      if (
        !(await approve(
          "评审要求返工，重新执行 " +
            steps[i - 1].role +
            "（" +
            (count + 1) +
            "/" +
            step.review +
            "）",
        ))
      )
        fail("已取消返工");
      rounds.set(i, count + 1);
      i -= 2;
    }
  }
  return turns;
}
