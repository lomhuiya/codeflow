import { isAbsolute, join } from "node:path";
import { mkdirSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { defaults } from "./engine.mjs";

export function localSettings(app) {
  const home = process.env.BYOA_HOME || join(app.getPath("userData"), "byoa");
  if (!isAbsolute(home)) throw Error("BYOA_HOME 需要绝对路径");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const config = join(home, "profiles.json");
  if (!existsSync(config))
    writeFileSync(config, JSON.stringify(defaults, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
  const profiles = () => {
    try {
      const entries = JSON.parse(readFileSync(config, "utf8"));
      if (!entries || Array.isArray(entries) || !Object.keys(entries).length)
        throw Error();
      for (const [name, p] of Object.entries(entries)) {
        if (
          !/^[\w.-]{1,80}$/.test(name) ||
          !["codex", "claude", "gemini", "api", "custom"].includes(p.type)
        )
          throw Error();
      }
      return entries;
    } catch {
      throw Error("请检查本机 profiles.json 格式");
    }
  };
  return { home, config, profiles };
}
