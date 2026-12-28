// 在独立 Electron 测试窗口挂载真实面板及预加载脚本。仅访问本机模拟服务。
const { app, BrowserWindow, ipcMain, shell } = require("electron");
const { createRequire } = require("node:module");
const {
  readFileSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
} = require("node:fs");
const { join, resolve, dirname } = require("node:path");
const { tmpdir } = require("node:os");
const { createServer } = require("node:http");
const { once } = require("node:events");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const root = resolve(__dirname, "../..");
const web = resolve(root, "../web");
const sfc = createRequire(join(web, "package.json"))("vue/compiler-sfc");
const home = mkdtempSync(join(tmpdir(), "codeflow-panel-"));
app.setPath("userData", home);
delete process.env.BYOA_HOME;
const out = (name) => join(home, name);
for (const [file, name] of [
  ["src/preloadEntry.ts", "preload.cjs"],
  ["client/byoa/native.mjs", "byoa.cjs"],
]) {
  buildSync({
    entryPoints: [join(root, file)],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"],
    outfile: out(name),
  });
}
const chat = process.argv.includes("--chat");
const filename = join(
  web,
  chat
    ? "src/features/chat/components/byoa-chat.vue"
    : "src/features/orchestration/components/byoa-panel.vue",
);
const { descriptor } = sfc.parse(readFileSync(filename, "utf8"), { filename });
const component = sfc.compileScript(descriptor, {
  id: "byoa",
  inlineTemplate: true,
  genDefaultAs: "Panel",
});
buildSync({
  stdin: {
    resolveDir: dirname(filename),
    loader: "ts",
    contents:
      component.content +
      (chat
        ? ';import {createApp} from "vue"; createApp(Panel,{session:"chat-id",disabled:false}).mount("#app")'
        : String.raw`
import {createApp} from "vue"
const nodes=["start","parallel-fork","role","role","parallel-join","role","role","end"].map((type,i)=>({id:String(i),type,label:"role"+i}))
const edges=["01","12","13","24","34","45","56","67"].map(([sourceNodeId,targetNodeId])=>({sourceNodeId,targetNodeId}))
createApp(Panel,{session:"test",snapshot:()=>({nodes,edges}),promptFor:()=>"test-brief",imported:{"6":{profile:"mock",review:1}}}).mount("#app")
`),
  },
  bundle: true,
  platform: "browser",
  outfile: out("panel.js"),
  define: {
    __VUE_OPTIONS_API__: "true",
    __VUE_PROD_DEVTOOLS__: "false",
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false",
    "process.env.NODE_ENV": '"production"',
  },
});
writeFileSync(
  out("panel.html"),
  '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="panel.js"></script>',
);
setTimeout(() => app.exit(1), 30000);
app
  .whenReady()
  .then(async () => {
    const requests = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body).messages[0].content;
      requests.push(input);
      let text = "output-" + input.split("\n")[0];
      if (input.startsWith("角色 Super Agent"))
        text = JSON.stringify({
          steps: [{ profile: "mock", role: "设计", prompt: "测试" }],
        });
      if (input.startsWith("角色 role6"))
        text = requests.length === 4 ? "fix-again\nREWORK" : "PASS";
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ choices: [{ message: { content: text } }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    mkdirSync(out("byoa"));
    writeFileSync(
      out("byoa/profiles.json"),
      JSON.stringify({
        mock: {
          type: "api",
          model: "test",
          url:
            "http://127.0.0.1:" +
            server.address().port +
            "/v1/chat/completions",
        },
      }),
    );
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: out("preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const wc = window.webContents;
    const runner = require(out("byoa.cjs")).createLocalRunner({
      app,
      window,
      shell,
      dialog: {
        showOpenDialog: async () => ({ filePaths: [home] }),
        showMessageBox: async () => ({ response: 1 }),
      },
      send: (event) => wc.send("desktop:byoa-progress", event),
    });
    ipcMain.handle("desktop:byoa", (event, data) => {
      assert.equal(event.senderFrame, wc.mainFrame);
      return runner.invoke(data);
    });
    const js = (code) =>
      wc.executeJavaScript(code).catch((e) => {
        throw Error(code + " " + e.message);
      });
    const click = async (name) =>
      js(
        'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()===' +
          JSON.stringify(name) +
          ").click()",
      );
    async function waitFor(test) {
      for (let i = 0; i < 100; i++) {
        if (await js(test)) return;
        await new Promise((done) => setTimeout(done, 50));
      }
      throw Error(test + " " + (await js("document.body.innerText")));
    }
    async function open() {
      await window.loadFile(out("panel.html"));
      await click("本机 BYOA");
      await waitFor("document.querySelectorAll('fieldset').length===4");
      await click("选择目录");
      await waitFor(
        "document.querySelector('header span').textContent!=='未选择'",
      );
    }
    if (chat) {
      await window.loadFile(out("panel.html"));
      await click("BYOA 对话");
      await waitFor(
        "document.querySelector('dialog[open] select[aria-label=执行配置]').value==='mock'",
      );
      await click("选择目录");
      await waitFor(
        "document.querySelector('header span').textContent!=='未选择'",
      );
      const task = () =>
        js(
          'var input=document.querySelector("textarea[aria-label=本机任务]");input.value="test";input.dispatchEvent(new Event("input"));true',
        );
      await task();
      await click("发送");
      await waitFor(
        "document.querySelector('pre').textContent.includes('output-角色 本机助手') && !document.querySelector('fieldset').disabled",
      );
      await js(
        'const sel=document.querySelector("select");sel.selectedIndex=1;sel.dispatchEvent(new Event("change"));true',
      );
      await task();
      await click("生成计划");
      await waitFor(
        "document.querySelector('main textarea').value.includes('设计')",
      );
      assert.equal(requests.length, 2);
      await click("确认执行计划");
      await waitFor(
        "document.querySelector('pre').textContent.includes('output-角色 设计') && !document.querySelector('fieldset').disabled",
      );
      assert.equal(requests.length, 3);
      await click("恢复");
      await waitFor(
        "document.querySelector('[role=status]').textContent.includes('已载入 2')",
      );
      runner.dispose();
      server.close();
      console.log("BYOA chat smoke passed");
      app.exit(0);
      return;
    }
    await open();
    await js(
      'const task=document.querySelector("textarea[placeholder]");task.value="smoke";task.dispatchEvent(new Event("input"));true',
    );
    await click("执行画布");
    await waitFor(
      "document.querySelector('[role=status]').textContent==='已完成'",
    );
    assert.equal(requests.length, 6);
    assert.match(requests[0], /test-brief/);
    assert.match(requests[2], /output-角色 role2.*output-角色 role3/);
    assert.match(requests[4], /fix-again/);
    await open();
    await click("恢复");
    await waitFor("document.querySelector('pre').textContent.includes('PASS')");
    await click("清空");
    await waitFor(
      "document.querySelector('[role=status]').textContent==='已清空'",
    );
    runner.dispose();
    server.close();
    console.log("BYOA panel smoke passed");
    app.exit(0);
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
