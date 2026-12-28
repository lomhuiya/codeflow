import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
const exec = promisify(execFile);

export async function git(cwd, ...args) {
  const { stdout } = await exec("git", args, {
    cwd,
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trimEnd();
}

// 先固定共同基线。保留失败现场，不自动删除用户或 Agent 的未提交文件。
export async function prepareGroup(cwd, steps, notify, signal) {
  const root = await realpath(await git(cwd, "rev-parse", "--show-toplevel"));
  if (root !== (await realpath(cwd))) throw Error("请选择 Git 仓库根目录");
  if (await git(root, "status", "--porcelain"))
    throw Error("工作区存在未提交变更，请先处理再隔离执行");
  const base = await git(root, "rev-parse", "--verify", "HEAD");
  const runId = randomUUID().slice(0, 12);
  const result = [];
  for (const [i, step] of steps.entries()) {
    signal?.throwIfAborted();
    const name = runId + "-" + (i + 1);
    const branch = "byoa/" + name;
    const path = join(dirname(root), "byoa-" + name);
    await git(root, "worktree", "add", "-b", branch, path, base);
    const info = { branch, path, base };
    result.push(info);
    notify({
      message: step.role + " · " + branch + " · " + path + " · " + base,
    });
  }
  return result;
}
