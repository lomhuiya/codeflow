import { createHash } from "node:crypto";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function sessionId(type, event) {
  const id =
    type === "codex" && event.type === "thread.started"
      ? event.thread_id
      : type === "claude" && event.type === "system" && event.subtype === "init"
        ? event.session_id
        : type === "gemini" && event.type === "init"
          ? event.session_id
          : null;
  return typeof id === "string" && uuid.test(id) ? id : undefined;
}

export function identity(cwd, id, p, role, prompt) {
  const profileDirs = [
    "HOME",
    "USERPROFILE",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "GEMINI_CLI_HOME",
  ].map((key) => process.env[p.env?.[key] || key]);
  return createHash("sha256")
    .update(
      JSON.stringify([
        cwd,
        id,
        role,
        prompt,
        p.type,
        p.model,
        p.effort,
        p.write,
        p.bin,
        p.env,
        profileDirs,
      ]),
    )
    .digest("hex");
}

export function previousId(last, key) {
  return last?.session?.key === key && uuid.test(last.session.id)
    ? last.session.id
    : undefined;
}
