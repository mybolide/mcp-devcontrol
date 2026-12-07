// devcontrol — git 封装（只读子命令 + 受控 worktree）
import { execFileSync } from "node:child_process";

const ENV = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LITERAL_PATHSPECS: "1",
  LC_ALL: "C",
};

export function git(root, args, { input, env } = {}) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      env: env ? { ...ENV, ...env } : ENV,
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      // 父进程没有控制台时（serve daemon、被客户端拉起的 MCP），不隐藏就会给每次 git 新建
      // 一个可见的控制台窗口 —— 屏幕上那个黑框。CREATE_NO_WINDOW 只影响窗口，不影响管道、
      // 退出码和信号。
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    const stderr = (error.stderr ?? "").toString();
    const err = new Error(`git ${args.join(" ")} 失败: ${stderr.trim() || error.message}`);
    err.code = "E_GIT";
    err.stderr = stderr;
    err.status = error.status;
    throw err;
  }
}

export function isRepo(root) {
  try {
    return git(root, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}

export function head(root) {
  return git(root, ["rev-parse", "HEAD"]).trim();
}

export function toplevel(root) {
  return git(root, ["rev-parse", "--show-toplevel"]).trim();
}

export function showFile(root, commit, file) {
  return git(root, ["show", `${commit}:${file}`]);
}

export function lsTree(root, commit, scope) {
  const out = git(root, ["ls-tree", "-r", "--name-only", commit, "--", ...scope]);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

export function lsFiles(root) {
  const out = git(root, ["ls-files", "-co", "--exclude-standard"]);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** 批量枚举已跟踪文件（NUL 分隔）：含工作区里已删除的，删除检查靠它。 */
export function lsFilesCached(root) {
  return git(root, ["ls-files", "-z", "--cached"]).split("\0").filter(Boolean);
}

/** 批量枚举未跟踪且未被忽略的文件（NUL 分隔）：被忽略的文件根本不会出现。 */
export function lsFilesOthers(root) {
  return git(root, ["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
}

/**
 * 仓库模式判定：不是仓库 / 没装 git → weak；其它 Git 失败是真错误，直接抛。
 * 不能像 isRepo 那样把一切异常都吞成 false——仓库损坏时静默降级成文件系统遍历，
 * 会把被忽略的大文件拖进快照（B-001）。
 */
export function repoMode(root) {
  try {
    return git(root, ["rev-parse", "--is-inside-work-tree"]).trim() === "true" ? "git" : "weak";
  } catch (error) {
    if (error.status === undefined || /not a git repository/i.test(error.stderr ?? "")) return "weak";
    throw error;
  }
}

export function isIgnored(root, rel) {
  try {
    // check-ignore 单独关掉字面路径开关：全局 GIT_LITERAL_PATHSPECS=1 是给 add/commit
    // 的路径参数用的，带进这里会干扰忽略规则匹配（B-001）。只覆盖这一条命令的环境。
    git(root, ["check-ignore", "-q", "--", rel], { env: { GIT_LITERAL_PATHSPECS: "0" } });
    return true; // 退出码 0 = 已忽略
  } catch (error) {
    if (error.status === 1) return false; // 退出码 1 = 未忽略
    throw error; // 其它退出码（如 128）是真实错误，不许装作「未忽略」
  }
}

/** base..HEAD 的提交，含 trailer/patch-id 所需字段 */
export function logCommits(root, range) {
  const fmt = "%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%B%x1e";
  const out = git(root, ["log", "--format=" + fmt, range]);
  return out
    .split("\x1e")
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [sha, an, ae, at, subject, body] = chunk.split("\x1f");
      return { sha, authorName: an, authorEmail: ae, authorTime: at, subject, body };
    });
}

export function trailers(body, key) {
  const re = new RegExp(`^${key}:\\s*(.+)$`, "gim");
  const out = [];
  let m;
  while ((m = re.exec(body)) !== null) out.push(m[1].trim());
  return out;
}

/** 单提交的 numstat：合并提交用 -m --first-parent，避免 combined diff 为空 */
export function numstat(root, sha) {
  let out = "";
  try {
    out = git(root, ["diff", "-m", "--first-parent", "--numstat", `${sha}^..${sha}`]);
  } catch {
    out = git(root, ["show", "--numstat", "--format=", sha]); // 根提交
  }
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [add, del, file] = line.split("\t");
      return { file, added: Number(add) || 0, deleted: Number(del) || 0 };
    });
}

export function addedFiles(root, sha) {
  try {
    return git(root, ["diff", "-m", "--first-parent", "--name-only", "--diff-filter=A", `${sha}^..${sha}`])
      .split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return git(root, ["show", "--name-only", "--diff-filter=A", "--format=", sha])
      .split("\n").map((s) => s.trim()).filter(Boolean);
  }
}

export function patchId(root, sha) {
  try {
    const diff = git(root, ["diff", "-m", "--first-parent", `${sha}^..${sha}`]);
    const out = git(root, ["patch-id", "--stable"], { input: diff });
    return out.split(" ")[0]?.trim() || null;
  } catch {
    return null;
  }
}

/** 逐行保留 git 的两列状态前缀（不能 trim 左空白，否则首行会被切错） */
// NUL-delimited paths avoid Git's quoting and keep both sides of a rename
// visible to scope checks (a cross-scope deletion must not disappear).
export function dirtyPaths(root) {
  return git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => ({ file: entry.slice(3), untracked: entry.startsWith("?? ") }));
}

export function statusPorcelain(root, args = []) {
  return git(root, ["status", "--porcelain", ...args]).replace(/\s+$/, "");
}

export function isAncestor(root, sha, of = "HEAD") {
  try {
    git(root, ["merge-base", "--is-ancestor", sha, of]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

export function worktreeAdd(root, dir, commit = "HEAD") {
  git(root, ["worktree", "add", "--detach", "--force", dir, commit]);
}

export function worktreeRemove(root, dir) {
  try {
    git(root, ["worktree", "remove", "--force", dir]);
  } catch {
    /* 目录不存在时忽略 */
  }
}

/** 只提交指定文件（受控提交），并写入 trailer */
export function commitFiles(root, files, message, { author = "devcontrol@localhost" } = {}) {
  // Stage additions, edits AND tracked deletions. Plain `git add -- <path>`
  // rejects a missing path after `git mv` has already moved it, leaving the
  // Owner-approved scoped task artificially dirty at close.
  git(root, ["add", "-A", "--", ...files]);
  const args = ["-c", `user.email=${author}`, "-c", `user.name=devcontrol`, "commit", "-m", message, "--", ...files];
  git(root, args);
  return git(root, ["rev-parse", "HEAD"]).trim();
}

export function commitAll(root, message, { author = "devcontrol@localhost" } = {}) {
  git(root, ["add", "-A"]);
  const args = ["-c", `user.email=${author}`, "-c", `user.name=devcontrol`, "commit", "-m", message];
  git(root, args);
  return git(root, ["rev-parse", "HEAD"]).trim();
}