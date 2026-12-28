import { design } from "./supervisor.mjs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { localSettings } from "./local.mjs";
import { plan, run } from "./engine.mjs";

// 仅由经过原桌面来源校验的主进程调用。执行路径来自本机选择器，渲染器仅回传用于一致性检查的路径。
export function createLocalRunner({ app, dialog, shell, window, send }) {
  const { home, config, profiles } = localSettings(app);
  let busy = false,
    active,
    db,
    cwd,
    closed = false;
  function dispose() {
    closed = true;
    active?.abort();
    db?.close();
    db = null;
  }
  async function invoke(data) {
    if (closed) throw Error("面板已关闭");
    if (data.action === "stop") {
      if (!active?.owner || active.owner === data.key) active?.abort();
      return;
    }
    if (busy) throw Error("本机已有任务在执行");
    busy = true;
    try {
      if (data.action === "config") return shell.showItemInFolder(config);
      const local = profiles();
      if (data.action === "list") return Object.keys(local);
      if (data.action === "choose") {
        const result = await dialog.showOpenDialog(window, {
          properties: ["openDirectory"],
        });
        if (result.canceled) return;
        cwd = result.filePaths[0];
        return cwd;
      }
      if (!cwd || data.cwd !== cwd) throw Error("请先选择执行目录");
      if (!["run", "design", "chat", "restore", "clear"].includes(data.action))
        throw Error("无效操作");
      if (typeof data.key !== "string" || !data.key || data.key.length > 500)
        throw Error("缺少工作流标识");
      if (!db) {
        db = new DatabaseSync(join(home, "sessions.sqlite"));
        db.exec(
          "CREATE TABLE IF NOT EXISTS canvas_sessions(cwd TEXT,key TEXT,turns TEXT, PRIMARY KEY(cwd,key))",
        );
      }
      const approve = async (message) =>
        (
          await dialog.showMessageBox(window, {
            message,
            detail: cwd,
            buttons: ["取消", "允许"],
            defaultId: 0,
            cancelId: 0,
          })
        ).response === 1;
      const history = () =>
        JSON.parse(
          db
            .prepare("SELECT turns FROM canvas_sessions WHERE cwd=? AND key=?")
            .get(cwd, data.key)?.turns ?? "[]",
        );
      if (data.action === "restore") {
        if (!(await approve("将本机记录载入当前面板？")))
          throw Error("取消读取");
        return history();
      }
      if (data.action === "clear") {
        if (!(await approve("删除此目录和画布对应的本机记录？")))
          throw Error("取消删除");
        db.prepare("DELETE FROM canvas_sessions WHERE cwd=? AND key=?").run(
          cwd,
          data.key,
        );
        return;
      }
      const controller = (active = new AbortController());
      controller.owner = data.key;
      if (data.action === "design")
        return await design({
          profiles: local,
          profile: data.profile,
          model: data.model,
          effort: data.effort,
          cwd,
          task: data.task,
          signal: controller.signal,
          approve,
        });
      const chat = data.action === "chat";
      const flow = chat
        ? JSON.stringify({
            steps: [
              {
                role: "本机助手",
                profile: data.profile,
                model: data.model,
                effort: data.effort,
                prompt: "按用户要求处理当前项目，区分已验证结果和假设。",
              },
            ],
          })
        : data.flow;
      const steps = plan(flow, local);
      const targets = steps
        .map(
          (s) =>
            s.role + " → " + [s.profile, ...(s.fallback ?? [])].join(" / "),
        )
        .join("\n");
      if (
        !(await approve(
          "将任务、角色指令" +
            (data.resume ? "和本机历史" : "") +
            "发送至下列配置，并将输出显示在当前面板？\n" +
            targets,
        ))
      )
        throw Error("取消执行");
      controller.signal.throwIfAborted();
      await run({
        text: flow,
        nativeChat: chat,
        task: data.task,
        cwd,
        profiles: local,
        history: data.resume ? history() : [],
        signal: controller.signal,
        approve,
        notify: (value) => send({ ...value, key: data.key }),
        save: (turns) => {
          controller.signal.throwIfAborted();
          db.prepare(
            "INSERT OR REPLACE INTO canvas_sessions VALUES(?,?,?)",
          ).run(cwd, data.key, JSON.stringify(turns.slice(-50)));
        },
      });
    } finally {
      active = null;
      busy = false;
    }
  }
  return { invoke, dispose };
}
