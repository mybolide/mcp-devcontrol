// devcontrol — scope 指纹（claim 记录一次；close 比对 R2 起止两次）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { lsFilesCached, lsFilesOthers, lsTree, repoMode } from "./git.js";
import { isVendorDir, isVendorPath } from "./vendor.js";

export const MAX_SCOPE_FILES = 2000;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function toPosix(p) {
  return p.split(path.sep).join("/");
}

export function normalize(p) {
  return toPosix(p).normalize("NFC");
}

/** 按路径段比较：prefix 覆盖 prefix/**，不覆盖 prefix-x/** */
export function inScope(file, scope) {
  const f = normalize(file);
  return scope.some((raw) => {
    let s = normalize(raw).replace(/\/+$/, "");
    // "." 表示整个仓库（根 Path）；裸 "**" 同理（有人会这么写）
    if (s === "." || s === "" || s === "**") return !f.startsWith(".devcontrol/");
    // `dir/**` 是「这个目录 + 它下面的一切」。必须按路径段还原成 `dir` 再比较：
    // 早先只做字符串前缀，`crates/x/**` 连 `crates/x/Cargo.toml` 都不算在范围内；
    // 而简单去掉 `*/` 又会让 `dir/**` 吃掉 `dirapi/`——所以统一在这里落成目录前缀。
    if (s.endsWith("/**")) s = s.slice(0, -3);
    return f === s || f.startsWith(`${s}/`);
  });
}

function walk(root, dir = "", out = []) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === ".devcontrol") continue;
    // 依赖/构建产物不参与指纹：它们不进交付物，遍历它们只会拖慢收口、还会因装依赖而误判漂移
    if (entry.isDirectory() && isVendorDir(dir ? `${dir}/${entry.name}` : entry.name, root)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(root, rel, out);
    else out.push(rel);
  }
  return out;
}

export function scopeFiles(root, scope) {
  const out = [];
  if (repoMode(root) === "git") {
    // Git 模式：两条批量命令拿全候选集，不再「遍历整个工作区后逐文件问 Git」——
    // 几千个 check-ignore 子进程正是 claim 超时的根源（B-001）。
    //   cached = 已跟踪文件（含工作区里已删除的，删除检查靠它）
    //   others --exclude-standard = 未跟踪且未被忽略的新文件；被忽略的文件根本不会被枚举
    // 这里任何 Git 异常都直接抛出：静默降级成文件系统遍历会把忽略的大文件拖进快照。
    const tracked = new Set(lsFilesCached(root).map(toPosix));
    const cand = new Set([...tracked, ...lsFilesOthers(root).map(toPosix)]);
    for (const p of cand) {
      if (!inScope(p, scope)) continue;
      // vendor 排除只对未跟踪文件生效：已跟踪的是有人特意提交的，内核不翻案
      // （与 vendor.js 头部约定一致；node_modules 里被跟踪的文件照常参与指纹）。
      if (!tracked.has(p) && isVendorPath(p, root)) continue;
      out.push(p);
    }
  } else {
    // 只有弱模式（无 Git）才走文件系统遍历
    for (const rel of walk(root)) {
      const p = toPosix(rel);
      if (inScope(p, scope)) out.push(p);
    }
  }
  return out.sort();
}

/**
 * fingerprint = sha256(anchor + "\0" + 每个 scope 文件的 path/exec/内容哈希 + 删除项)
 * anchor 为当前 HEAD（claim 时记录、close 时同一 HEAD）。
 */
export function fingerprint(root, scope, anchor) {
  const files = scopeFiles(root, scope);
  if (files.length > MAX_SCOPE_FILES) {
    const err = new Error(`E_SCOPE_TOO_BROAD: scope 内 ${files.length} 个文件 > ${MAX_SCOPE_FILES}`);
    err.code = "E_SCOPE_TOO_BROAD";
    throw err;
  }
  const parts = [];
  for (const p of files) {
    const abs = path.join(root, p);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      parts.push(`${p}:missing`);
      continue;
    }
    if (st.size > MAX_FILE_BYTES) {
      const err = new Error(`E_FILE_TOO_LARGE: ${p} ${st.size} bytes`);
      err.code = "E_FILE_TOO_LARGE";
      throw err;
    }
    if (st.isSymbolicLink()) {
      parts.push(`${p}:link:${fs.readlinkSync(abs)}`);
      continue;
    }
    const buf = fs.readFileSync(abs);
    const body = buf.includes(0) ? buf : Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
    parts.push(`${p}:${(st.mode & 0o111) ? "x" : "-"}:${sha256(body)}`);
  }
  let treeFiles = [];
  if (anchor) {
    try {
      treeFiles = lsTree(root, anchor, scope);
    } catch {
      treeFiles = [];
    }
  }
  const tracked = new Set(treeFiles);
  for (const p of tracked) {
    if (!fs.existsSync(path.join(root, p))) parts.push(`${p}:deleted`);
  }
  return sha256(Buffer.from(`${anchor}\0${parts.join("\n")}`));
}