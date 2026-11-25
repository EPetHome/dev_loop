import cp from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, relative, sep } from "node:path";

export const fixtureMarker = "dev-loop generated fixture";

// Darwin can spend seconds assessing each freshly checked-out executable, even a no-op.
// Treat marked test doubles as interpreter input. Keep real child processes, cwd, argv,
// stdio, process groups and exit codes. Unmarked scripts still exercise direct exec.
if (process.platform === "darwin") {
  const spawn = cp.spawn;
  cp.spawn = function (command, args, options) {
    const owner = (options?.env ?? process.env).DEV_LOOP_FIXTURE_OWNER;
    if (owner && Array.isArray(args) && !options?.shell) {
      const root = Buffer.from(owner, "base64url").toString("utf8");
      // 线上替身先过原许可管道；只把许可后的 exec 脚本改成解释器输入。
      if (command === "/bin/sh" && args[0] === "-c" && args[2] === "dev-loop-start") {
        const interpreter = interpreterFor(args[3], root);
        if (interpreter) return spawn(command, [...args.slice(0,3), interpreter, ...args.slice(3)], options);
      }
      const interpreter = interpreterFor(command, root);
      if (interpreter) return spawn(interpreter, [command, ...args], options);
    }
    return spawn.apply(this, arguments);
  };
  syncBuiltinESMExports();

  function interpreterFor(command, root) {
    if (typeof command !== "string" || !isAbsolute(command) || !isAbsolute(root)) return;
    try {
      if (!lstatSync(command).isFile()) return;
      const path = relative(root, realpathSync(command));
      if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) return;
      accessSync(command, constants.X_OK);
      const source = readFileSync(command, "utf8");
      if (source.startsWith(`#!/bin/sh\n# ${fixtureMarker}\n`)) return "/bin/sh";
      if (source.startsWith(`#!${process.execPath}\n// ${fixtureMarker}\n`)) return process.execPath;
    } catch { return undefined; } // The ordinary spawn reports missing/denied files.
  }
}
