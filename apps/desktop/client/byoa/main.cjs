const YAML = require("yaml");
const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const { join } = require("node:path");
const { readFileSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { pathToFileURL } = require("node:url");
const page = join(__dirname, "index.html");
let active;

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => active?.abort());
app.whenReady().then(async () => {
  const { run, plan } = await import("./engine.mjs");
  const { localSettings } = await import("./local.mjs");
  const { home, config, profiles } = localSettings(app);
  const db = new DatabaseSync(join(home, "sessions.sqlite"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS sessions (cwd TEXT PRIMARY KEY, turns TEXT, flow TEXT)",
  );
  const win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 840,
    minHeight: 620,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(__dirname, "preload.cjs"),
    },
  });
  let cwd = "";
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.on("closed", () => active?.abort());
  const read = () => db.prepare("SELECT * FROM sessions WHERE cwd=?").get(cwd);
  const save = (turns, flow) =>
    db
      .prepare("INSERT OR REPLACE INTO sessions VALUES(?,?,?)")
      .run(cwd, JSON.stringify(turns.slice(-50)), flow);
  ipcMain.handle("byoa", async (event, action, data) => {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      event.senderFrame.url !== pathToFileURL(page).href
    )
      throw Error("来源错误");
    if (action === "stop") return active?.abort();
    if (active) throw Error("任务运行中");
    switch (action) {
      case "profiles":
        return shell.showItemInFolder(config);
      case "init":
        return {
          config,
          team: readFileSync(join(__dirname, "team.yaml"), "utf8"),
          flow: readFileSync(join(__dirname, "example.yaml"), "utf8"),
        };
      case "choose": {
        const result = await dialog.showOpenDialog(win, {
          properties: ["openDirectory"],
        });
        if (result.canceled) return;
        if (active) throw Error("任务运行中");
        cwd = result.filePaths[0];
        const row = read();
        return { cwd, flow: row?.flow, turns: JSON.parse(row?.turns || "[]") };
      }
      case "clear":
        db.prepare("DELETE FROM sessions WHERE cwd=?").run(cwd);
        return;
      case "preview": {
        const local = profiles();
        return { steps: plan(data, local), names: Object.keys(local) };
      }
      case "assign": {
        const local = profiles();
        const steps = plan(data.flow, local);
        if (!steps[data.index] || !Object.hasOwn(local, data.name))
          throw Error("配置无效");
        const doc = YAML.parseDocument(data.flow, { maxAliasCount: 0 });
        if (doc.has("steps"))
          doc.setIn(["steps", data.index, "profile"], data.name);
        else {
          const graph = doc.toJS({ maxAliasCount: 0 });
          const { compileCanvas } = await import("./graph.mjs");
          const ids = [];
          compileCanvas(graph, ids);
          const key = ids[data.index];
          const path = ["byoa", key];
          if (typeof graph.byoa?.[key] === "object") path.push("profile");
          doc.setIn(path, data.name);
        }
        return doc.toString();
      }
      case "list":
        return Object.keys(profiles());
      case "design":
      case "run": {
        if (!cwd) throw Error("请选择可信工作区");
        const controller = (active = new AbortController());
        try {
          const local = profiles();
          const previous = JSON.parse(read()?.turns || "[]");
          const approve = async (message) =>
            (
              await dialog.showMessageBox(win, {
                message,
                detail:
                  "将把任务和最近的上下文交给该配置。CLI 按本机权限运行。",
                buttons: ["取消", "允许"],
                cancelId: 0,
                defaultId: 0,
              })
            ).response === 1;
          if (action === "design") {
            const { design } = await import("./supervisor.mjs");
            return await design({
              cwd,
              profiles: local,
              profile: data.profile,
              task: data.task,
              signal: controller.signal,
              approve,
            });
          }
          await run({
            nativeChat: data.continue === true,
            text: data.flow,
            task: data.task,
            cwd,
            profiles: local,
            history: previous,
            signal: controller.signal,
            approve,
            save: (turns) => save(turns, data.flow),
            notify: (value) => {
              if (!win.isDestroyed()) win.webContents.send("progress", value);
            },
          });
        } finally {
          active = null;
        }
        return;
      }
    }
  });
  await win.loadFile(page);
});
