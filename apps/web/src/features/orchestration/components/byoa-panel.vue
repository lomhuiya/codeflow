<script setup lang="ts">
import { ref, onBeforeUnmount, nextTick } from "vue";
import { stringify } from "yaml";

type Binding = {
  profile: string;
  review?: number;
  model?: string;
  effort?: string;
  prompt?: string;
};
type Graph = {
  nodes: Array<{
    id: string;
    type: string;
    label: string;
    roleId?: string | null;
  }>;
  edges: unknown[];
};
type Channel = {
  invoke(data: Record<string, unknown>): Promise<unknown>;
  onProgress(
    listener: (event: {
      key?: string;
      role?: string;
      id?: string;
      chunk?: string;
      message?: string;
      stats?: unknown;
    }) => void,
  ): () => void;
};
const bridge =
  typeof window === "undefined"
    ? undefined
    : (window as Window & { codeflowByoa?: Channel }).codeflowByoa;
const props = defineProps<{
  session: string;
  snapshot: () => Graph;
  promptFor: (roleId: string) => string;
  imported: Record<string, Binding | string>;
}>();
const dialog = ref<HTMLDialogElement>(),
  output = ref<HTMLElement>();
const names = ref<string[]>([]),
  rows = ref<
    Array<Binding & { id: string; label: string; roleId?: string | null }>
  >([]);
const task = ref(""),
  cwd = ref(""),
  log = ref(""),
  status = ref(""),
  busy = ref(false),
  resume = ref(false);
let graph: Graph, off: (() => void) | undefined;
const invoke = (action: string, extra: Record<string, unknown> = {}) =>
  bridge!.invoke({ action, key: props.session, cwd: cwd.value, ...extra });
function append(s: string) {
  log.value = (log.value + s).slice(-250000);
  void nextTick(() => {
    if (output.value) output.value.scrollTop = output.value.scrollHeight;
  });
}
async function guard(fn: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  try {
    await fn();
  } catch (e) {
    status.value = "操作停止";
    append("\n" + String(e) + "\n");
  } finally {
    busy.value = false;
  }
}
async function open() {
  graph = props.snapshot();
  dialog.value?.showModal();
  await guard(async () => {
    names.value = (await invoke("list")) as string[];
    const previous = new Map(rows.value.map((row) => [row.id, row]));
    rows.value = graph.nodes
      .filter((n) => n.type === "role")
      .map((n) => {
        const source = props.imported[n.id];
        const old = previous.get(n.id);
        const config =
          (old?.roleId === n.roleId ? old : undefined) ??
          (typeof source === "string" ? { profile: source } : source);
        return {
          id: n.id,
          roleId: n.roleId,
          label: n.label,
          profile: config?.profile ?? names.value[0] ?? "codex",
          review: config?.review,
          model: config?.model,
          effort: config?.effort,
          prompt: config?.prompt || props.promptFor(n.roleId ?? "") || n.label,
        };
      });
    status.value = "请核对执行目录和各角色指令";
  });
}
function payload() {
  const byoa = Object.fromEntries(
    rows.value.map((r) => [
      r.id,
      {
        profile: r.profile,
        prompt: r.prompt,
        review: r.review || undefined,
        model: r.model || undefined,
        effort: r.effort || undefined,
      },
    ]),
  );
  return stringify({ ...graph, byoa });
}
function download() {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([payload()], { type: "application/yaml" }),
  );
  a.download = "codeflow-local.yaml";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
function choose() {
  void guard(async () => {
    const dir = (await invoke("choose")) as string | undefined;
    if (dir && dir !== cwd.value) {
      cwd.value = dir;
      resume.value = false;
      log.value = "";
      task.value = "";
    }
  });
}
function restore() {
  void guard(async () => {
    const items = (await invoke("restore")) as Array<{
      role: string;
      task: string;
      output: string;
      id: string;
    }>;
    log.value = "";
    for (const item of items)
      append(
        "\n" +
          item.task +
          "\n" +
          item.role +
          " · " +
          item.id +
          "\n" +
          item.output +
          "\n",
      );
    resume.value = items.length > 0;
    status.value = "已恢复 " + items.length + " 条记录";
  });
}
function clearHistory() {
  void guard(async () => {
    await invoke("clear");
    log.value = "";
    resume.value = false;
    status.value = "已清空";
  });
}
function start() {
  void guard(async () => {
    status.value = "执行中";
    append("\n● " + task.value + "\n");
    off = bridge!.onProgress((e) => {
      if(e.key && e.key!==props.session)return;
      if (e.message) append("\n" + e.message);
      if (e.role) append("\n▶ " + e.role + " · " + e.id + "\n");
      if (e.chunk) append(e.chunk);
      if (e.stats && Object.keys(e.stats).length)
        append("\n" + JSON.stringify(e.stats));
    });
    try {
      await invoke("run", {
        task: task.value,
        flow: payload(),
        resume: resume.value,
      });
      status.value = "已完成";
      resume.value = true;
      task.value = "";
    } finally {
      off?.();
      off = undefined;
    }
  });
}
onBeforeUnmount(() => {
  if (off) {
    off();
    void invoke("stop");
  }
});
</script>
<template>
  <button v-if="bridge" type="button" class="launch" @click="open">
    本机 BYOA
  </button>
  <Teleport to="body">
    <dialog
      ref="dialog"
      aria-label="本机 BYOA"
      @cancel="busy && $event.preventDefault()"
    >
      <header>
        <strong>本机 BYOA</strong
        ><button :disabled="busy" @click="choose">选择目录</button
        ><span>{{ cwd || "未选择" }}</span
        ><button :disabled="busy" @click="invoke('config')">本机配置</button
        ><button :disabled="busy" @click="dialog?.close()">关闭</button>
      </header>
      <main>
        <section>
          <b>角色绑定</b>
          <p>
            使用当前画布快照。仅执行列出的指令，不加载云端工具或门禁。导出文件包含角色指令。
          </p>
          <fieldset v-for="row in rows" :key="row.id" :disabled="busy">
            <legend>{{ row.label }}</legend>
            <div class="settings">
              <select v-model="row.profile" aria-label="本机配置">
                <option v-for="name in names" :key="name">{{ name }}</option>
              </select>
              <input
                v-model.trim="row.model"
                placeholder="默认模型"
                aria-label="模型"
              />
              <select v-model="row.effort" aria-label="思考强度">
                <option :value="undefined">默认强度</option>
                <option
                  v-for="v in [
                    'minimal',
                    'low',
                    'medium',
                    'high',
                    'xhigh',
                    'max',
                  ]"
                  :key="v"
                >
                  {{ v }}
                </option>
              </select>
            </div>
            <textarea v-model="row.prompt" rows="3" aria-label="角色指令" />
            <label
              >评审返工
              <select v-model="row.review" aria-label="评审返工">
                <option :value="undefined">关闭</option>
                <option v-for="n in [1, 2, 3]" :key="n" :value="n">
                  最多 {{ n }} 轮
                </option>
              </select>
              · 仅评审节点开启</label
            >
          </fieldset>
          <button :disabled="busy || !rows.length" @click="download">
            导出含绑定的 YAML
          </button>
        </section>
        <section class="results">
          <header>
            <b>本机记录</b
            ><button :disabled="busy || !cwd" @click="restore">恢复</button
            ><button :disabled="busy || !cwd" @click="clearHistory">
              清空
            </button>
          </header>
          <pre ref="output">{{ log || "执行结果将显示在这里。" }}</pre>
          <textarea
            v-model="task"
            rows="4"
            :disabled="busy"
            placeholder="输入本次任务和验收条件"
          />
          <label
            ><input v-model="resume" type="checkbox" :disabled="busy" />
            携带历史上下文（关闭时首个成功步骤将替换旧记录）</label
          >
          <header>
            <span role="status">{{ status }}</span
            ><button :disabled="!busy" @click="invoke('stop')">停止</button
            ><button
              class="launch"
              :disabled="busy || !cwd || !task.trim() || !rows.length"
              @click="start"
            >
              执行画布
            </button>
          </header>
        </section>
      </main>
    </dialog>
  </Teleport>
</template>
<style scoped>
dialog {
  width: min(1080px, 94vw);
  height: 84vh;
  padding: 20px;
  background: #fff;
  color: #19304a;
  border: 0;
  border-radius: 14px;
  font: 14px system-ui;
}
dialog::backdrop {
  background: #10243677;
}
header,
.settings {
  display: flex;
  align-items: center;
  gap: 8px;
}
header span {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
main {
  display: grid;
  grid-template-columns: 42% 1fr;
  gap: 18px;
  height: calc(100% - 52px);
  margin-top: 16px;
}
section {
  overflow: auto;
  min-width: 0;
}
.results {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
pre {
  flex: 1;
  min-height: 100px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding: 16px;
  color: #1a334b;
  background: #f4f7fb;
}
fieldset {
  border: 1px solid #d0dce7;
  border-radius: 10px;
  margin: 12px 0;
  min-width: 0;
}
.settings > * {
  min-width: 0;
  flex: 1;
}
button,
select,
textarea,
input {
  background: white;
  border: 1px solid #ced9e3;
  border-radius: 6px;
  font: inherit;
  color: inherit;
  padding: 6px;
}
textarea {
  width: 100%;
  margin-top: 8px;
  resize: vertical;
  box-sizing: border-box;
}
button {
  cursor: pointer;
  white-space: nowrap;
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
.launch {
  background: #126951;
  color: white;
  border: 0;
  padding: 7px 12px;
}
</style>
