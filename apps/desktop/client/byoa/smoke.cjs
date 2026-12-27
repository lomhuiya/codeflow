// 使用临时数据目录和本地回声进程，不调用真实模型。
const { app, dialog } = require("electron");
const fs = require("node:fs"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const home = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "byoa-smoke-"),
);
app.setPath("userData", home);
delete process.env.BYOA_HOME;
dialog.showOpenDialog = async () => ({ filePaths: [home] });
dialog.showMessageBox = async () => ({ response: 1 });
const target = path.join(home, "byoa");
fs.mkdirSync(target);
const profile = {
  type: "custom",
  bin: process.execPath,
  env: { ELECTRON_RUN_AS_NODE: "BYOA_TEST_NODE" },
  args: [
    "-e",
    'process.stdin.resume();process.stdin.on("end",()=>console.log("smoke-ok"))',
  ],
};
process.env.BYOA_TEST_NODE = "1";
fs.writeFileSync(
  path.join(target, "profiles.json"),
  JSON.stringify({ codex: profile, second: profile }),
);
setTimeout(() => app.exit(1), 20000);
app.on("browser-window-created", (_, w) => {
  const wc = w.webContents;
  const js = (code) => wc.executeJavaScript(code);
  wc.once("did-finish-load", async () => {
    try {
      await js("window.confirm=()=>true;true");
      await js('document.querySelector("#choose").onclick()');
      await js(
        'const el=document.querySelector("select");el.value="second";el.onchange()',
      );
      assert.match(await js('document.querySelector("#flow").value'), /second/);
      await js(
        'document.querySelector("#task").value="test";document.querySelector("#run").onclick()',
      );
      assert.match(
        await js('document.querySelector("#log").textContent'),
        /smoke-ok/,
      );
      const loaded = require("node:events").once(wc, "did-finish-load");
      wc.reload();
      await loaded;
      await js('document.querySelector("#choose").onclick()');
      assert.match(
        await js('document.querySelector("#log").textContent'),
        /smoke-ok/,
      );
      console.log("BYOA desktop smoke passed");
      app.exit(0);
    } catch (e) {
      console.error(e);
      app.exit(1);
    }
  });
});
require("./main.cjs");
