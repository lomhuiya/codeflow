import { plan, run } from "./engine.mjs";
import YAML from "yaml";

// 计划生成与任务执行分成两次用户操作。模型只返回声明式步骤，不能配置程序或地址。
export async function design({
  profiles,
  profile,
  model,
  effort,
  cwd,
  task,
  signal,
  approve,
}) {
  const chosen = profiles[profile];
  if (
    !Object.hasOwn(profiles, profile) ||
    chosen.write ||
    !["claude", "codex", "gemini", "api"].includes(chosen.type)
  )
    throw Error("请选择未开启 write 的官方 CLI 或 API 作为调度器");
  const prompt = [
    '你是本机 Super Agent。只规划，不运行工具、不修改文件。仅输出 JSON 对象 {"steps":[{"role":"角色名","profile":"配置名","prompt":"具体任务"}]}。',
    "最多 8 步，简单任务只用一步。复杂开发安排实现、测试和独立评审。只使用这些配置：",
    JSON.stringify(
      Object.entries(profiles).map(([name, p]) => ({
        name,
        type: p.type,
        write: p.write === true,
      })),
    ),
    "如需并行编码，流程末尾 2 至 4 个 CLI 步骤必须使用同一个 parallel 字符串和 isolate:true。它们是独立分支，不能自动合并。",
    "其他步骤串行。需要返工时在紧随实现的评审步骤设置 review:1。不要输出可执行命令、凭据或 Markdown。",
  ].join("\n");
  const [turn] = await run({
    profiles,
    cwd,
    task,
    signal,
    approve,
    text: JSON.stringify({
      steps: [
        { role: "Super Agent", profile, model, effort, prompt, confirm: true },
      ],
    }),
  });
  let doc;
  try {
    doc = JSON.parse(
      turn.output
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, ""),
    );
  } catch {
    throw Error("调度器未返回有效 JSON，没有执行任何计划步骤");
  }
  if (
    !Array.isArray(doc?.steps) ||
    doc.steps.length > 8 ||
    Object.keys(doc).length !== 1
  )
    throw Error("计划须包含 1–8 个步骤");
  const steps = plan(JSON.stringify(doc), profiles);
  return YAML.stringify({
    steps: steps.map((step) => ({ ...step, confirm: true })),
  });
}
