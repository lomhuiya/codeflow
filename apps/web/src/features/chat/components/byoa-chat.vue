<script setup lang="ts">
import { ref, nextTick, onBeforeUnmount } from "vue";
type Message = {
  key: string;
  message?: string;
  chunk?: string;
  role?: string;
  id?: string;
  stats?: unknown;
};
type Bridge = {
  invoke: (payload: Record<string, unknown>) => Promise<unknown>;
  onProgress: (receive: (e: Message) => void) => () => void;
};
const bridge =
  typeof window === "undefined"
    ? undefined
    : (window as Window & { codeflowByoa?: Bridge }).codeflowByoa;
const props = defineProps<{ session: string; disabled: boolean }>();
const box = ref<HTMLDialogElement>(),
  log = ref<HTMLElement>();
const cwd = ref(""),
  text = ref(""),
  task = ref(""),
  flow = ref(""),
  profile = ref(""),
  model = ref(""),
  effort = ref("");
const names = ref<string[]>([]),
  state = ref(""),
  busy = ref(false),
  resume = ref(false),
  planning = ref(false);
let unsubscribe: (() => void) | undefined;
const invoke = (action: string, data: Record<string, unknown> = {}) =>
  bridge!.invoke({ action, key: props.session, cwd: cwd.value, ...data });
function append(value: string) {
  text.value = (text.value + value).slice(-250000);
  void nextTick(() => {
    if (log.value) log.value.scrollTop = log.value.scrollHeight;
  });
}
async function guard(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  try {
    await action();
  } catch (error) {
    state.value = "操作停止";
    append("\n" + String(error) + "\n");
  } finally {
    busy.value = false;
  }
}
function open() {
  box.value?.showModal();
  void guard(async () => {
    names.value = (await invoke("list")) as string[];
    if (!names.value.includes(profile.value))
      profile.value = names.value[0] || "";
    state.value = "请核对目录和配置";
  });
}
function choose() {
  void guard(async () => {
    const dir = (await invoke("choose")) as string | undefined;
    if (dir && dir !== cwd.value) {
      cwd.value = dir;
      text.value = "";
      resume.value = false;
      flow.value = "";
      task.value = "";
    }
  });
}
function records(clear = false) {
  void guard(async () => {
    if (clear) {
      await invoke("clear");
      text.value = "";
      resume.value = false;
      state.value = "已清空";
      return;
    }
    const items = (await invoke("restore")) as Array<{
      role: string;
      id: string;
      task: string;
      output: string;
      worktree?: { branch: string; path: string };
    }>;
    text.value = "";
    for (const t of items)
      append(
        "\n● " +
          t.task +
          "\n" +
          t.role +
          " · " +
          t.id +
          "\n" +
          (t.worktree
            ? t.worktree.branch + " · " + t.worktree.path + "\n"
            : "") +
          t.output +
          "\n",
      );
    resume.value = items.length > 0;
    state.value = "已载入 " + items.length + " 条记录";
  });
}
function submit(action: "chat" | "design" | "run") {
  if (props.disabled || !cwd.value || !task.value.trim()) return;
  void guard(async () => {
    state.value = action === "design" ? "生成计划中" : "执行中";
    unsubscribe = bridge!.onProgress((e) => {
      if (e.key !== props.session) return;
      if (e.message) append("\n" + e.message + "\n");
      if (e.role) append("\n▶ " + e.role + " · " + e.id + "\n");
      if (e.chunk) append(e.chunk);
      if (e.stats && Object.keys(e.stats).length)
        append("\n" + JSON.stringify(e.stats));
    });
    try {
      if (action === "design") flow.value = "";
      else append("\n● " + task.value + "\n");
      const value = await invoke(action, {
        task: task.value,
        flow: flow.value,
        resume: resume.value,
        profile: profile.value,
        model: model.value || undefined,
        effort: effort.value || undefined,
      });
      if (action === "design") {
        flow.value = String(value);
        state.value = "请审核并编辑计划，尚未执行";
        return;
      }
      state.value = "已完成";
      task.value = "";
      resume.value = true;
      flow.value = "";
    } finally {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  });
}
onBeforeUnmount(() => {
  if (unsubscribe) {
    unsubscribe();
    void invoke("stop");
  }
});
</script>
<template>
  <button
    v-if="bridge"
    type="button"
    class="action"
    :disabled="disabled"
    @click="open"
  >
    BYOA 对话
  </button>
  <Teleport to="body">
    <dialog
      ref="box"
      aria-label="BYOA 对话"
      @cancel="busy && $event.preventDefault()"
    >
      <header>
        <strong>本机会话</strong
        ><button :disabled="busy" @click="choose">选择目录</button
        ><span :title="cwd">{{ cwd || "未选择" }}</span
        ><button :disabled="busy" @click="invoke('config')">本机配置</button
        ><button :disabled="busy" @click="box?.close()">关闭</button>
      </header>
      <fieldset :disabled="busy">
        <select v-model="planning" aria-label="模式" @change="flow = ''">
          <option :value="false">直接对话</option>
          <option :value="true">本地 Super Agent</option>
        </select>
        <select
          v-model="profile"
          aria-label="执行配置"
          @change="
            flow = '';
            model = '';
            effort = '';
          "
        >
          <option v-for="n in names" :key="n">{{ n }}</option>
        </select>
        <input
          v-model.trim="model"
          placeholder="默认模型"
          aria-label="模型"
          @input="flow = ''"
        />
        <select v-model="effort" aria-label="思考强度" @change="flow = ''">
          <option value="">默认强度</option>
          <option
            v-for="v in ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']"
            :key="v"
          >
            {{ v }}
          </option>
        </select>
      </fieldset>
      <main>
        <pre ref="log">{{
          text ||
          "记录按当前工作区、会话与目录保存在本机。仅发送在这里输入的任务及选中的本机上下文。"
        }}</pre>
        <textarea
          v-if="planning"
          v-model="flow"
          :disabled="busy"
          aria-label="计划 YAML"
          placeholder="生成或粘贴 steps YAML，检查角色、配置和执行范围后再运行。"
        />
      </main>
      <header>
        <button :disabled="busy || !cwd" @click="records()">恢复</button
        ><button :disabled="busy || !cwd" @click="records(true)">清空</button
        ><label
          ><input v-model="resume" type="checkbox" :disabled="busy" />
          续接本机历史（关闭时首次成功将覆盖旧记录）</label
        >
      </header>
      <textarea
        v-model="task"
        :disabled="busy"
        rows="4"
        aria-label="本机任务"
        placeholder="输入任务和验收要求"
        @input="flow = ''"
      />
      <footer>
        <span role="status">{{ state }}</span
        ><button :disabled="!busy" @click="invoke('stop')">停止</button>
        <button
          v-if="planning"
          :disabled="disabled || busy || !cwd || !task.trim()"
          @click="submit('design')"
        >
          生成计划
        </button>
        <button
          class="action"
          :disabled="
            disabled ||
            busy ||
            !cwd ||
            !task.trim() ||
            (planning && !flow.trim())
          "
          @click="submit(planning ? 'run' : 'chat')"
        >
          {{ planning ? "确认执行计划" : "发送" }}
        </button>
      </footer>
    </dialog>
  </Teleport>
</template>
<style scoped>
dialog {
  width: min(960px, 92vw);
  height: 82vh;
  box-sizing: border-box;
  padding: 20px;
  border: 0;
  border-radius: 14px;
  color: #1a334b;
  background: #fff;
  font: 14px system-ui;
}
dialog[open] {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
dialog::backdrop {
  background: #13253a77;
}
header,
footer,
fieldset,
main {
  display: flex;
  gap: 10px;
  align-items: center;
}
fieldset {
  padding: 0;
  border: 0;
  margin: 0;
  min-width: 0;
}
fieldset > * {
  flex: 1;
  min-width: 0;
}
span {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
main {
  flex: 1;
  min-height: 140px;
  align-items: stretch;
}
pre,
main textarea {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 14px/1.6 monospace;
  padding: 12px;
  background: #f2f6fa;
  border-radius: 8px;
}
button,
input,
select,
textarea {
  padding: 7px 10px;
  border: 1px solid #cfdbe4;
  border-radius: 7px;
  background: white;
  color: #234158;
  font: inherit;
}
button {
  cursor: pointer;
}
button:disabled {
  opacity: 0.45;
  cursor: default;
}
.action {
  background: #116951;
  color: white;
  border: 0;
  white-space: nowrap;
}
textarea {
  resize: vertical;
}
</style>
