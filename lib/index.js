/**
 * xhs-note-exporter host half.
 *
 * 只做一件事：把一个 bundled skill provider 注册进会话技能目录。
 * 无客户端 UI、无 HTTP 桥接、不读写用户文件、不发起网络请求。
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const SKILL_PROVIDER = "xhs-note-exporter";
const SKILL_RANK = 600;

const SKILLS = [
  { name: "xhs-note-reader", rank: SKILL_RANK },
];

const skillDirOf = (name) => fileURLToPath(new URL("../skills/" + name + "/", import.meta.url));

function parseFrontmatter(raw) {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const LF = String.fromCharCode(10);
  if (!text.startsWith("---")) return { data: {}, body: text.trim() };
  const end = text.indexOf(LF + "---", 3);
  if (end === -1) return { data: {}, body: text.trim() };
  const head = text.slice(3, end);
  const body = text.slice(end + 4).trim();
  const data = {};
  for (const line of head.split(LF)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (!key || key.indexOf(" ") >= 0) continue;
    data[key] = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
  }
  return { data, body };
}

async function readSkill(name) {
  const entry = SKILLS.find((s) => s.name === name);
  if (!entry) return null;
  const raw = await readFile(new URL("../skills/" + name + "/SKILL.md", import.meta.url), "utf8");
  const parsed = parseFrontmatter(raw);
  return {
    name: parsed.data.name || name,
    description: parsed.data.description || "",
    content: parsed.body,
    rank: entry.rank,
  };
}

const provider = {
  name: SKILL_PROVIDER,
  async list() {
    const out = [];
    for (const entry of SKILLS) {
      let skill = null;
      try { skill = await readSkill(entry.name); } catch (error) { void error; continue; }
      if (!skill) continue;
      out.push({
        name: skill.name,
        description: skill.description,
        invocation: { modelInvocable: true, userInvocable: true },
        provider: SKILL_PROVIDER,
        source: "bundled",
        resourceBase: { kind: "directory", path: skillDirOf(entry.name) },
        rank: skill.rank,
        locator: skill.name,
      });
    }
    return out;
  },
  async get(args) {
    const wanted = args && typeof args.name === "string" ? args.name : "";
    const name = SKILLS.some((s) => s.name === wanted) ? wanted : SKILLS[0].name;
    const skill = await readSkill(name);
    if (!skill) return null;
    return {
      name: skill.name,
      description: skill.description,
      invocation: { modelInvocable: true, userInvocable: true },
      provider: SKILL_PROVIDER,
      source: "bundled",
      resourceBase: { kind: "directory", path: skillDirOf(name) },
      content: skill.content,
    };
  },
};

export function apply(ctx) {
  ctx.inject(["skills"], (sctx) => {
    const dispose = sctx.skills.registerProvider(() => provider);
    sctx.effect(() => () => { if (typeof dispose === "function") dispose(); }, "xhs-digest: skill provider");
  });
}
