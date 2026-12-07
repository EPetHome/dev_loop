import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const project = new URL("../", import.meta.url);
const key = (url, source) => createHash("sha256").update(url).update("\0").update(source).digest("hex");

// Node 22 的 V8 缓存仍会在每个 CLI 子进程中重新解析 TS。用同一 Node 的 strip 模式预处理本次用例的源码。
export function prepareTypes(cache) {
  for (const area of ["src", "tools", "test"]) {
    const dir = fileURLToPath(new URL(area, project));
    for (const entry of readdirSync(dir, {recursive: true, withFileTypes: true})) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
      const path = join(entry.parentPath, entry.name), url = pathToFileURL(path).href;
      const source = readFileSync(path, "utf8");
      let js;
      try { js = stripTypeScriptTypes(source, {sourceUrl: url}); }
      catch (error) {
        // 负例文件只在实际被加载时才应报语法错误。
        if (error.code === "ERR_INVALID_TYPESCRIPT_SYNTAX" || error.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") continue;
        throw error;
      }
      writeFileSync(join(cache, key(url, source)), js);
    }
  }
}

const cache = process.env.DEV_LOOP_TEST_TYPE_CACHE;
if (cache && process.features.typescript === "strip" && !process.sourceMapsEnabled) {
  registerHooks({load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (result.format !== "module-typescript" || !url.startsWith(project.href)) return result;
    const source = typeof result.source === "string" ? result.source : Buffer.from(result.source);
    try {
      return {...result, format: "module", source: readFileSync(join(cache, key(url, source)))};
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return result; // 临时改写的源码、没有预处理的模块照常交回原生加载器。
    }
  }});
}
