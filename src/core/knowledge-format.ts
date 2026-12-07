import { digest } from "../infra/files.ts";
import { pathPatterns } from "../infra/config.ts";
import { proseLines } from "../infra/markdown.ts";
import { matches } from "./card.ts";

export const activeRule = "🟢生效", trialRule = "🟡待验证", retiredRule = "⚫已废弃";
export const knowledgeSections = ["触发场景","反模式","正确做法与豁免边界","核对方式","出处与验证记录"] as const;
export const coexistence = "检测到起点根目录 REVIEW.md 与 docs/knowledge/index.md 并存：仅按 docs/knowledge/ 加载，旧 REVIEW.md 未再加载。请确认迁移后移除旧文件。";
export const ruleIdPattern = /^[\p{L}\p{N}_.-]+$/u;
export const byId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const belongsTo = (card: KnowledgeCard, types: readonly string[]) => card.cardTypes.some(type => type === "通用" || types.includes(type));
export const hitsPath = (card: KnowledgeCard, path: string) => card.globs.some(pattern => matches(path,pattern));

function scalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const s: unknown = JSON.parse(value);
    if (typeof s === "string") return s;
  } else if (/^'(?:[^']|'')*'$/.test(value)) return value.slice(1,-1).replaceAll("''","'");
  else if (value && !/^[['"{]/.test(value)) return value;
  throw new Error("frontmatter 字符串不合法："+raw);
}
function array(raw: string, lines: string[]) {
  if (!raw && lines.length) return lines.map(line => scalar(/^\s*-\s+(.+)$/.exec(line)?.[1] || ""));
  if (/^\[\s*\]$/.test(raw)) return [];
  if (!raw.startsWith("[") || !raw.endsWith("]")) throw new Error("frontmatter 数组须用 [...] 或缩进列表");
  const inside = raw.slice(1,-1), values: string[] = [];
  const next = /\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,'"\[\]{}]+?)\s*(,|$)/y;
  for (let offset = 0; offset < inside.length;) {
    next.lastIndex = offset;
    const m = next.exec(inside);
    if (!m || m[2] && next.lastIndex === inside.length) throw new Error("frontmatter 数组不合法");
    values.push(scalar(m[1]));
    offset = next.lastIndex;
  }
  return values;
}
function frontmatter(lines: string[]) {
  const out: Record<string,string|string[]> = Object.create(null);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim() || lines[i].trimStart().startsWith("#")) continue;
    const m = /^([a-zA-Z]+):[ \t]*(.*)$/.exec(lines[i]);
    if (!m || Object.hasOwn(out,m[1]) || !["id","kind","cardTypes","globs","status","updatedAt"].includes(m[1])) throw new Error("frontmatter 字段非法或重复："+lines[i]);
    const [,key,value] = m;
    if (key === "cardTypes" || key === "globs") {
      const entries: string[] = [];
      while (/^\s*-\s/.test(lines[i+1] || "")) entries.push(lines[++i]);
      if (value.trim() && entries.length) throw new Error(key + " 不可混用两种数组格式");
      out[key] = array(value.trim(),entries);
    } else out[key] = scalar(value);
  }
  return out;
}

export interface KnowledgeCard {
  path: string; id: string; hash: string; cardTypes: string[]; globs: string[];
  kind: "规矩" | "取舍";
  status: typeof activeRule | typeof trialRule | typeof retiredRule;
  updatedAt: string; trigger: string; tip: string; text: string;
}
function sentence(text: string) {
  const line = text.split("\n").find(s => s.trim() && !/^\s*(?:#|```|~~~)/.test(s)) || text;
  const s = line.trim().replace(/^[-*]\s+/,"").replace(/\s+/g," ").split(/(?<=[。！？])/,1)[0];
  return s.length <= 160 ? s : s.slice(0,159)+"…";
}
export function parseKnowledgeCard(text: string, path: string): KnowledgeCard {
  const lines = text.split(/\r?\n/), end = lines.indexOf("---",1);
  if (lines[0] !== "---" || end < 0) throw new Error("缺少 --- frontmatter");
  const {id,kind = "规矩",cardTypes,globs = [],status,updatedAt} = frontmatter(lines.slice(1,end));
  if (typeof id !== "string" || !ruleIdPattern.test(id)) throw new Error("frontmatter.id 须为规则 ID（字母、数字、_ . -）");
  if (kind !== "规矩" && kind !== "取舍") throw new Error("frontmatter.kind 取值不合法，须为「规矩」或「取舍」");
  if (!Array.isArray(cardTypes) || !cardTypes.length || cardTypes.some(s => !s.trim() || /[\0\r\n]/.test(s))) throw new Error("frontmatter.cardTypes 须为非空类别数组");
  if (!pathPatterns(globs) || globs.some(s => /\\|^\s|\s$/.test(s))) throw new Error("frontmatter.globs 须为仓库相对路径通配符数组");
  if (status !== activeRule && status !== trialRule && status !== retiredRule) throw new Error("frontmatter.status 不合法");
  if (typeof updatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))?$/.test(updatedAt) ||
      !Number.isFinite(Date.parse(updatedAt)) || !new Date(updatedAt.slice(0,10)+"T00:00:00Z").toISOString().startsWith(updatedAt.slice(0,10)))
    throw new Error("frontmatter.updatedAt 须为有效日期或 ISO 时间");
  const original = lines.slice(end+1), prose = proseLines(original.join("\n"));
  const sections = new Map<string,string>();
  const headings = prose.flatMap((line,i) => {
    const m = /^ {0,3}(#{1,2})[ \t]+(.+?)\s*#*\s*$/.exec(line);
    return m ? [{i,title:m[2],level:m[1].length}] : [];
  });
  for (const [{i,title,level}, next] of headings.map((h,i) => [h,headings[i+1]] as const)) {
    if (level !== 2) continue;
    if (sections.has(title)) throw new Error("正文标题重复："+title);
    sections.set(title,original.slice(i+1,next?.i).join("\n").replace(/<!--[\s\S]*?-->/g,"").trim());
  }
  for (const title of knowledgeSections) if (!sections.get(title)) throw new Error("缺少非空的二级标题「"+title+"」");
  return {path,id,kind,hash:digest(text),cardTypes:[...new Set(cardTypes)],globs:[...new Set(globs)],status,updatedAt,
    trigger:sentence(sections.get("触发场景")!),tip:sentence(sections.get("正确做法与豁免边界")!),text};
}
export const isCardPath = (p: string) => /^(?:rules|practice)\/.+\.md$/.test(p);
export const isTopicPath = (p: string) => /^topics\/.+\.md$/.test(p);
