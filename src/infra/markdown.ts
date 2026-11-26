// 常用 Markdown 内联／引用链接（含空格的尖括号目标、标题）。忽略示例代码和注释。
const destination = String.raw`(?:<([^<>\r\n]+)>|((?:\\[^\r\n]|[^()\s<>\\]|\([^()\r\n]*\))+))`;
const title = String.raw`(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?`;
const inlineLink = new RegExp(String.raw`(?<!\\)(!?)\[[^\]\r\n]*\]\([ \t]*${destination}${title}[ \t]*\)`,"g");
const linkDefinition = new RegExp(String.raw`^ {0,3}\[([^\]\r\n]+)\]:[ \t]*${destination}${title}[ \t]*$`,"gm");
const linkRef = (s: string) => s.trim().replace(/\s+/g," ").toLowerCase();
export function proseLines(text: string) {
  let fence = "";
  return text.replace(/<!--[\s\S]*?-->/g,m => m.replace(/[^\r\n]/g," ")).split(/\r?\n/).map(line => {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (mark && !fence) { fence = mark[1]; return ""; }
    if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
    else if (!fence) return line;
    return "";
  });
}
export function markdownLinks(text: string, images = false) {
  const prose = proseLines(text).map(line => line.replace(/(`+)(?!`)(.*?)\1(?!`)/g," ")).join("\n");
  const definitions = new Map<string,string>(), links: string[] = [];
  const body = prose.replace(linkDefinition,(_,label,angle,plain) => {
    const k = linkRef(label); if (!definitions.has(k)) definitions.set(k,angle ?? plain); return "";
  }).replace(inlineLink,(_,image,angle,plain) => { if (!image || images) links.push(angle ?? plain); return ""; });
  for (const m of body.matchAll(/(?<!\\)(!?)\[([^\]\r\n]+)\](?:[ \t]*\[([^\]\r\n]*)\])?/g)) {
    const link = definitions.get(linkRef(m[3] || m[2]));
    if (link && (!m[1] || images)) links.push(link);
  }
  return [...new Set(links)];
}

export function localLink(link: string) {
  const [target, anchor = ""] = link.split("#",2);
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return; // 外链不联网探测。
  return {path:decodeURIComponent(target.split("?",1)[0].replace(/\\([()])/g,"$1")),anchor:decodeURIComponent(anchor)};
}
