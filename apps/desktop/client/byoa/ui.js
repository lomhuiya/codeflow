const $ = (id) => document.getElementById(id);
const { call, listen } = window.localAgent;
const append = (text) => {
  $("log").append(document.createTextNode(text));
  $("log").scrollTop = $("log").scrollHeight;
};
const statusOf = (s) => {
  $("status").textContent = s;
  $("status").title = s;
};
const bind = (id, fn) =>
  ($(id).onclick = () =>
    Promise.resolve()
      .then(fn)
      .catch((e) => {
        statusOf("操作失败");
        append("\n" + e.message + "\n");
      }));
const preview = async () => {
  $("steps").replaceChildren();
  const { steps, names } = await call("preview", $("flow").value);
  steps.forEach((s, i) => {
    const row = document.createElement("div");
    row.textContent = [
      i + 1,
      s.role,
      s.when && "条件 " + s.when,
      s.routes && "分流 " + s.routes.join(" / "),
      s.parallel && "并行 " + s.parallel,
      s.review && "返工上限 " + s.review,
      "→",
      s.profile,
      s.model,
      s.effort,
      s.confirm ? "需确认" : "",
      ...(s.fallback || []).map((f) => "备用 " + f),
    ]
      .filter(Boolean)
      .join("  ");
    const picker = document.createElement("select");
    picker.setAttribute("aria-label", s.role + " 的配置");
    for (const name of names)
      picker.add(new Option(name, name, false, name === s.profile));
    picker.disabled = $("flow").disabled;
    picker.onchange = async () => {
      const flow = $("flow").value;
      try {
        const changed = await call("assign", {
          flow,
          index: i,
          name: picker.value,
        });
        if (flow !== $("flow").value || $("flow").disabled) return;
        $("flow").value = changed;
        await preview();
      } catch (e) {
        statusOf(e.message);
      }
    };
    row.prepend(picker);
    $("steps").append(row);
  });
  statusOf("流程有效");
};
$("flow").oninput = () => {
  $("steps").replaceChildren();
  statusOf("待检查");
};
bind("preview", preview);
bind("profiles", () => call("profiles"));
let initial, team;
bind("team", async () => {
  if (confirm("使用三人模板替换编辑区的流程？")) {
    $("flow").value = team;
    await preview();
  }
});
bind("choose", async () => {
  const result = await call("choose");
  if (!result) return;
  $("path").textContent = result.cwd;
  $("log").textContent = "";
  for (const t of result.turns)
    append(
      "\n" +
        t.task +
        "\n" +
        t.role +
        " · " +
        t.id +
        "\n" +
        t.output +
        "\n" +
        JSON.stringify(t.stats) +
        "\n",
    );
  $("flow").value = result.flow || initial;
  await preview();
});
bind("clear", async () => {
  if (window.confirm("删除该项目的本地上下文和流程记录？")) {
    await call("clear");
    $("log").textContent = "";
  }
});
bind("load", () => $("file").click());
$("file").onchange = async () => {
  const file = $("file").files[0];
  if (!file) return;
  $("file").value = "";
  if (file.size > 512000) return statusOf("文件过大");
  $("flow").value = await file.text();
  $("preview").click();
};
bind("export", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([$("flow").value], { type: "application/yaml" }),
  );
  a.download = "workflow.yaml";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});
listen((e) => {
  if (e.message) append("\n" + e.message + "\n");
  if (e.role)
    append("\n\n▶ " + e.role + " · " + e.id + " / " + e.attempt + "\n");
  if (e.chunk) append(e.chunk);
  if (e.stats)
    append(
      "\n用量 " +
        (Object.keys(e.stats).length ? JSON.stringify(e.stats) : "未提供") +
        "\n",
    );
});
bind("stop", () => call("stop"));
bind("run", async () => {
  const flow = $("flow").value,
    task = $("task").value;
  if (!task.trim()) return statusOf("请填写任务");
  const busy = (value) => {
    document
      .querySelectorAll("button,textarea,input,select")
      .forEach((el) => (el.disabled = value));
    $("stop").disabled = !value;
  };
  busy(true);
  try {
    await preview();
    if (
      !confirm(
        "运行所列流程？任务和最近的项目上下文会发送到相应提供商。只执行可信的流程和项目。",
      )
    )
      return;
    statusOf("运行中…");
    append("\n\n● " + task);
    await call("run", { flow, task });
    statusOf("已完成");
    $("task").value = "";
  } finally {
    busy(false);
  }
});
call("init").then((data) => {
  team = data.team;
  initial = $("flow").value = data.flow;
  $("profiles").title = data.config;
  $("preview").click();
});
