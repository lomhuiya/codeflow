import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { git } from "./worktrees.mjs";
import { run } from "./engine.mjs";

const exec = promisify(execFile);
const requireThat = (ok, msg) => {
  if (!ok) throw Error(msg);
};
const inside = (root, path) => {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
};
async function processJob(cwd, [file, ...args]) {
  const { stdout } = await exec(file, args, {
    cwd,
    windowsHide: true,
    timeout: 900000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

// 只接收由操作者指定的仓库外策略。模型的 YAML 与输出无权设置发布目标及测试程序。
export async function deliver({
  cwd,
  policy,
  profiles,
  publish = false,
  job = processJob,
  gitCommand = git,
}) {
  const git = gitCommand;
  const { repo, base, baseSha, title, files, tests, reviewer } = policy;
  requireThat(
    /^[\w.-]+\/[\w.-]+$/.test(repo) &&
      /^[a-zA-Z0-9][\w./-]*$/.test(base) &&
      /^[a-f0-9]{40}$/.test(baseSha),
    "仓库、基线分支或提交无效",
  );
  await git(cwd, "check-ref-format", "--branch", base);
  requireThat(
    typeof title === "string" && title.trim() && !/[\r\n]/.test(title),
    "请填写单行标题",
  );
  requireThat(
    Array.isArray(files) &&
      files.length &&
      files.every(
        (f) =>
          typeof f === "string" &&
          f.length > 0 &&
          !isAbsolute(f) &&
          !f.split(/[\\/]/).some((s) => [".", "..", ".git", ""].includes(s)) &&
          !/[\r\n\0]/.test(f),
      ),
    "需要明确的相对文件清单",
  );
  requireThat(
    Array.isArray(tests) &&
      tests.length &&
      tests.every(
        (t) =>
          Array.isArray(t) &&
          typeof t[0] === "string" &&
          isAbsolute(t[0]) &&
          t.every((x) => typeof x === "string"),
      ),
    "测试命令首项必须为绝对路径",
  );
  const profile = profiles[reviewer];
  requireThat(
    Object.hasOwn(profiles, reviewer) &&
      profile.type === "codex" &&
      !profile.write,
    "交付需要只读 Codex 评审配置",
  );
  requireThat(
    (await realpath(cwd)) ===
      (await realpath(await git(cwd, "rev-parse", "--show-toplevel"))),
    "请选择工作树根目录",
  );
  const branch = await git(cwd, "branch", "--show-current");
  requireThat(
    /^byoa\/[a-f0-9-]+$/.test(branch) && branch !== base,
    "仅允许 BYOA 工作分支",
  );
  const atBase = async () => {
    requireThat(
      (await git(cwd, "rev-parse", "HEAD")) === baseSha &&
        (await git(cwd, "branch", "--show-current")) === branch,
      "分支或基线提交已变动",
    );
  };
  await atBase();
  const target = async () => {
    const url = await git(
      cwd,
      "remote",
      "get-url",
      "--push",
      "--all",
      "origin",
    );
    requireThat(
      ["https://github.com/", "git@github.com:"].some((prefix) =>
        [prefix + repo, prefix + repo + ".git"].includes(url),
      ),
      "origin 推送地址与目标仓库不一致",
    );
    requireThat(
      (await git(cwd, "ls-remote", url, "refs/heads/" + base)).split(
        /\s/,
      )[0] === baseSha,
      "远端基线有变化，请重新评估",
    );
    return url;
  };
  if (publish) await target();
  const allowed = new Set(files);
  const checkFiles = async () => {
    const paths = (
      await git(cwd, "diff", "--cached", "--no-renames", "--name-only", "-z")
    )
      .split("\0")
      .filter(Boolean);
    requireThat(
      paths.length === allowed.size && paths.every((f) => allowed.has(f)),
      "暂存区必须与指定文件清单完全一致",
    );
    await git(cwd, "diff", "--cached", "--check");
    requireThat(
      !(await git(cwd, "status", "--porcelain", "-z", "--untracked-files=all"))
        .split("\0")
        .some((x) => x && x[1] !== " "),
      "检测到未暂存或额外文件，请人工检查",
    );
    return git(cwd, "write-tree");
  };
  const tree = await checkFiles();
  for (const command of tests) await job(cwd, command);
  const [review] = await run({
    cwd,
    profiles,
    task: "对当前 git diff --cached 做独立代码评审，只读检查，不修改文件。最后独占一行输出 PASS 或 REWORK。",
    text: JSON.stringify({
      steps: [
        {
          profile: reviewer,
          role: "交付评审",
          prompt: "重点检查回归、测试覆盖和敏感数据，证据不足时拒绝通过。",
        },
      ],
    }),
  });
  requireThat(
    review.output.trim().split(/\r?\n/).at(-1).trim() === "PASS",
    "评审未通过：" + review.output,
  );
  await atBase();
  requireThat((await checkFiles()) === tree, "测试或评审期间代码已变化");
  const result = { branch, tree, review: review.output, tests: tests.length };
  if (!publish) return result;
  const url = await target();
  await git(cwd, "commit", "-m", title);
  const sha = await git(cwd, "rev-parse", "HEAD");
  requireThat(
    (await git(cwd, "rev-parse", sha + "^{tree}")) === tree &&
      (await git(cwd, "show", "-s", "--format=%P", sha)) === baseSha,
    "提交内容与已评审快照不符，已停止推送",
  );
  await git(cwd, "push", url, sha + ":refs/heads/" + branch);
  const pr = await job(cwd, [
    "gh",
    "pr",
    "create",
    "--draft",
    "--repo",
    repo,
    "--base",
    base,
    "--head",
    branch,
    "--title",
    title,
    "--body",
    "BYOA · " +
      tests.length +
      " 组本机检查通过，已完成只读评审。请人工复核 " +
      sha +
      " 后合并。",
  ]);
  return { ...result, sha, pr };
}

async function main() {
  const [dir, config, flag, ...extra] = process.argv.slice(2);
  requireThat(
    dir && config && (!flag || flag === "--publish") && !extra.length,
    "用法：node delivery.mjs 工作树目录 仓库外策略.json [--publish]",
  );
  const cwd = await realpath(dir),
    file = await realpath(config);
  const common = await realpath(
    await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  requireThat(
    !inside(cwd, file) && !inside(resolve(common, ".."), file),
    "交付策略请放在仓库及工作树之外",
  );
  const policy = JSON.parse(await readFile(file, "utf8"));
  const profiles = JSON.parse(
    await readFile(
      resolve(process.env.BYOA_HOME || "", "profiles.json"),
      "utf8",
    ),
  );
  console.log(
    JSON.stringify(
      await deliver({ cwd, policy, profiles, publish: flag === "--publish" }),
      null,
      2,
    ),
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  if (!isAbsolute(process.env.BYOA_HOME || "")) {
    console.error("请设置 BYOA_HOME 为本机配置绝对路径");
    process.exitCode = 1;
  } else
    main().catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
