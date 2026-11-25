// devcontrol — 存储与 Owner 侧动作
import fs from "node:fs";
import path from "node:path";
import { logEvent, metaGet, metaSet, nextId, tx } from "./db.js";
import { commitContract, contractBody, contractCommands, parseAssertion, readContract } from "./contract.js";
import { inScope } from "./fingerprint.js";
import { logCommits, numstat, trailers } from "./git.js";
import { sha256 } from "./fingerprint.js";
import { assertionCommand, detectTestCmds, retargetAssertion } from "./testcmd.js";
import { assertScopeInsideRepo, assertScopeIsSpecific } from "./scope.js";
import { listCompletionsForTasks } from "./completion.js";
import { forceCloseCompletionInput, insertCompletion } from "./completion.js";
import { commandPaths, crateDirs, pathInScope } from "./acceptance.js";

/**
 * 只读预览：这条 Path 的契约里，哪些命令其实碰不到它被授权的范围。
 *
 * 为什么需要它：批准 Path 时内核曾把**需求验收的全部命令**并进契约，于是 P-002
 * （只授权 docs/spikes）带着 `cargo test -p agent-studio-acp` 和 `apps/desktop` 构建。
 * 这既是「按命令挑 Path」失灵的根源，也是「别的阶段的任务被迫跑本阶段之外的验收」的根源。
 *
 * 这里**一个字节都不写**：摘命令等于改一份 Owner 已批准的契约，只能由人确认后另走
 * 一次 amend（那会留下新的契约提交和审计）。先看清楚再决定，比事后解释便宜。
 */
export function pathPrunePreview(db, root, { pathId }) {
  const p = getPath(db, pathId);
  if (!p) fail("NOT_FOUND", `Path 不存在：${pathId}`);
  if (p.status !== "approved") fail("E_NEED_APPROVED", `${p.id} 当前 ${p.status}，只有已批准的 Path 才有契约可看`);
  const body = readContract(root, p.contract_commit, p.id, p.hash).body;
  const commands = contractCommands(body);
  // crate 名 → 目录：`cargo test -p agent-studio-acp` 里没有仓库路径，
  // 不翻成目录，「这条命令碰了哪」就算不出来（P-002 那串 -p 就是这么溜过去的）。
  const crates = crateDirs(root);
  const keep = [];
  const prune = [];
  for (const command of commands) {
    const outside = commandPaths(command, { crates }).filter((f) => !pathInScope(f, p.allowedPaths));
    if (outside.length) prune.push({ command, outside });
    else keep.push(command);
  }
  return {
    pathId: p.id,
    requirementId: p.requirement_id,
    allowedPaths: p.allowedPaths,
    contractCommit: p.contract_commit,
    commands,
    keep,
    prune,
    removable: prune.length,
    note: prune.length
      ? "上面这些命令碰的路径都不在 allowedPaths 里：它们多半是同一条需求的其它阶段并进来的。真要摘掉，得 Owner 确认后另走一次 amend（会留下新契约提交与审计）。"
      : "这条 Path 的命令都落在它自己的授权范围内，没有要摘的。",
  };
}

export const now = () => new Date().toISOString();
export const MIN = 60_000;

export class DFError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}
export const fail = (code, message, data) => {
  throw new DFError(code, message, data);
};

const J = (v, d) => {
  try {
    return JSON.parse(v);
  } catch {
    return d;
  }
};

export function mapReq(r) {
  return r && { ...r, acceptance: J(r.acceptance_json, []) };
}
export function mapPath(p) {
  return p && { ...p, allowedPaths: J(p.allowed_paths_json, []), testCmds: J(p.test_cmds_json, []) };
}
export function mapTask(t) {
  return (
    t && {
      ...t,
      scope: J(t.scope_json, []),
      acceptance: J(t.acceptance_json, []),
      dependsOn: J(t.depends_on_json, []),
    }
  );
}
export function mapBug(b) {
  return b && { ...b, repro: J(b.repro_json, []), attachments: J(b.attachments_json, []) };
}

export function getReq(db, id) {
  return mapReq(db.prepare("SELECT * FROM requirements WHERE id=?").get(id));
}
export function getPath(db, id) {
  return mapPath(db.prepare("SELECT * FROM paths WHERE id=?").get(id));
}
/** 任务的交付历史：一次查询取完，避免每个任务各查一次（控制台一次要列全部任务）。 */
function withCompletions(db, tasks) {
  const grouped = listCompletionsForTasks(db, tasks.map((t) => t.id));
  return tasks.map((t) => {
    const completions = grouped.get(t.id) ?? [];
    return { ...t, completions, completion: completions[0] ?? null };
  });
}

export function getTask(db, id) {
  const task = mapTask(db.prepare("SELECT * FROM tasks WHERE id=?").get(id));
  return task ? withCompletions(db, [task])[0] : task;
}
export function getBug(db, id) {
  return mapBug(db.prepare("SELECT * FROM bugs WHERE id=?").get(id));
}
export function listTasks(db) {
  return withCompletions(db, db.prepare("SELECT * FROM tasks ORDER BY id").all().map(mapTask));
}
export function listReqs(db) {
  return db.prepare("SELECT * FROM requirements ORDER BY id").all().map(mapReq);
}
export function listPaths(db) {
  return db.prepare("SELECT * FROM paths ORDER BY id").all().map(mapPath);
}
export function listBugs(db) {
  return db.prepare("SELECT * FROM bugs ORDER BY id").all().map(mapBug);
}
export function listDocs(db) {
  return db.prepare("SELECT * FROM docs ORDER BY id").all();
}
/**
 * 「返工」的另一半：同一任务上，一条 exit≠0 的证据之后又跑过了，记一轮。
 *
 * 早先返工只数 review_round（门禁拒绝），于是「测试红了 → 改 → 绿了」这一整轮
 * 在指标里完全看不见——那恰恰是最典型的返工（T-116）。内核不跑测试，但 Agent
 * 留下的每条证据都带退出码，数得清就不该装作没看见。
 *
 * 边界：最后一次尝试仍是失败（还没通过）的不算——那不是返工，是还没成。
 */
export function countRework(db, { since = null, until = null } = {}) {
  const where = ["r.exit_code <> 0"];
  const params = [];
  if (since) {
    where.push("r.started_at >= ?");
    params.push(since);
  }
  if (until) {
    where.push("r.started_at <= ?");
    params.push(until);
  }
  // 先后用 started_at 定，同一毫秒内的两条再按 rowid 排——不能把「同时」当成「之后」
  const row = db
    .prepare(
      `SELECT COUNT(*) AS c FROM runs r
        WHERE ${where.join(" AND ")}
          AND EXISTS (
            SELECT 1 FROM runs p
             WHERE p.task_id = r.task_id
               AND p.exit_code = 0
               AND (p.started_at > r.started_at
                    OR (p.started_at = r.started_at AND p.rowid > r.rowid)))`,
    )
    .get(...params);
  return row.c;
}
/**
 * 哪些拒绝算「补一步就好」，不算纪律问题。
 *
 * 三类：
 * ① 证据/环境类——忘了跑测试、工作树脏、超时（本来就不该算 Agent 的账）；
 * ② 用法类——命令拼错、参数不认识（T-117：这是打字问题，不是纪律问题）；
 * ③ 没找到东西——编号不存在（同上，找错了不等于越界）。
 *
 * 判据是「补一步就能好、没有任何信息量可学」：这类数进「被拦」只会让指标虚高，
 * 而指标的唯一用途是看内核到底拦住了什么真问题。
 *
 * 唯一事实源：gates.js 判 review_round 时也用这一份（T-117 之前是两处各写一遍，
 * 谁改漏一处就会出现「stats 说没拦、review_round 却涨了」这种自相矛盾）。
 */
export const ENV_ONLY_CODES = new Set([
  // ① 证据 / 环境
  "E_DIRTY_SCOPE",
  "E_BUSY",
  "E_TIMEOUT",
  "E_NO_EVIDENCE",
  "E_EVIDENCE_STALE",
  // verify 交付的证据绑定 HEAD：HEAD 一动就得重跑，属于「补一步就好」。
  "E_EVIDENCE_STALE_HEAD",
  "E_NO_DELIVERY",
  // 「忘了说一句」和「代码被拒」不是一回事：它补一句话就能过，不该记成返工轮次，
  // 也不该连锁触发 E_NEED_RESOLUTION（那个是「你返工过，解释怎么解决的」）。
  "E_CONTEXT_UNREVIEWED",
  // ② 用法
  // 交付说明缺失同上：补三句话就过，不是「试了没成功」。
  "E_NEED_COMPLETION",
  "E_USAGE",
  "INVALID_ARGUMENT",
  // ③ 找错了
  "NOT_FOUND",
]);

/**
 * 哪些 code 说明「内核自己出了问题」，跟 Agent 干的活没关系。
 *
 * `E_INTERNAL` 是兜底：某处 `throw` 出来的 error 没有 code，或者内核自己写崩了。
 * 把它算进「被拦」，等于内核的 bug 变成 Agent 的业绩；更糟的是它还会让
 * `review_round` 涨——攒到三次直接把任务挂起，Agent 拿一个自己碰不到的东西
 * 永远解不开（T-012 的两轮返工就是这么记的）。
 *
 * 归属很清楚：内核的故障该被上报、被发现，但账不记在干活的人头上。
 * 和 `ENV_ONLY_CODES` 分开放，因为含义不同：那是「补一步就好」，这是「不是你的错」。
 */
export const FAULT_CODES = new Set(["E_INTERNAL"]);

/**
 * 一次拒绝算不算「被拦」——按 code 现算，不看写入时记下的结论。
 *
 * T-118：早先把分类结果（`detail='env-only'`）在写事件那一刻就固化下来，于是
 * 规则一改，历史行永远不认账——crm-suite 上把名单改对了、stats 照样说「被拦 3 次」。
 * 事件的 `code` 是事实，分类是解释；解释会演进，事实不会，所以解释必须每次重算。
 * `rejected` 和 `close.fail` 用同一条判据：门禁里判 `review_round` 用的也是它。
 */
export function classifyRejections(db, { since = null, until = null } = {}) {
  const where = ["action IN ('rejected','close.fail')"];
  const params = [];
  if (since) {
    where.push("at >= ?");
    params.push(since);
  }
  if (until) {
    where.push("at <= ?");
    params.push(until);
  }
  const rows = db
    .prepare(`SELECT code, COUNT(*) AS c FROM events WHERE ${where.join(" AND ")} GROUP BY code`)
    .all(...params);
  let blocked = 0;
  let envOnly = 0;
  let faults = 0;
  for (const r of rows) {
    // 判据顺序有意义：先认「内核自己的锅」，再认「补一步就好」，剩下的才算被拦。
    // 把 FAULT 放进 ENV_ONLY 会丢掉「这是内核 bug」这个信息，反过来则会把它算成 Agent 的账。
    if (FAULT_CODES.has(r.code)) faults += r.c;
    else if (ENV_ONLY_CODES.has(r.code)) envOnly += r.c;
    else blocked += r.c;
  }
  return { blocked, envOnly, faults };
}

/**
 * 记一次拒绝。CLI 和 MCP 都走这里，否则「被拦」只算得到一半路径上的事。
 * 记账失败不能把错误提示也弄丢，所以调用方一律用 try 包住。
 */
export function logRejection(db, actor, code) {
  // detail 不再写分类结论：那是「写入时的解释」，统计时会被当成事实用，两套口径就此分家（T-118）。
  // code 就是全部事实，怎么归类由 classifyRejections 在读取时现算。
  logEvent(db, { actor: actor || "agent", action: "rejected", code });
}

/**
 * 门禁拒了几轮 —— 从事件流数，不读 tasks.review_round。
 *
 * 为什么不读那个字段：`taskReopen` 会把它清零（打回重做等于重新开始），
 * 于是「返工」这个数只要被 reopen 一次就凭空少几轮，历史被抹掉。
 * 事件是不可变的，数它才数得准，也能按时间窗切。
 *
 * 只数真正记到 Agent 账上的（排除补一步就好与内核自身故障），与门禁加轮的判据一致。
 */
export function countGateRounds(db, { since = null, until = null } = {}) {
  const where = ["action = 'close.fail'"];
  const params = [];
  if (since) {
    where.push("at >= ?");
    params.push(since);
  }
  if (until) {
    where.push("at <= ?");
    params.push(until);
  }
  const rows = db.prepare(`SELECT code, COUNT(*) AS c FROM events WHERE ${where.join(" AND ")} GROUP BY code`).all(...params);
  let n = 0;
  for (const r of rows) {
    if (!ENV_ONLY_CODES.has(r.code) && !FAULT_CODES.has(r.code)) n += r.c;
  }
  return n;
}

/**
 * 纪律三数：被拦多少次、返工多少轮、绕过多少次。外加已完成多少任务。
 *
 * 这是「内核到底有没有生效」的可核对证据，不靠人回忆。
 *
 * `since` / `until` 不是可选项里的装饰：周报按窗口算「收口几条」，
 * 这里不认窗口就必然对不上（stats 说全时 125、周报说本周 38），
 * 「同一个词两个数」的账就会一直挂着（T-127）。
 * 传了窗口，两者就能逐字相等；不传就是全时——那是另一个问题，措辞要说清。
 */
export function disciplineStats(db, { since = null, until = null } = {}) {
  // 「被拦」= 所有实质拒绝 + 收口失败（T-097）。早先只数 close.fail，指标恒为 0；
  // 现在按 code 现算分类，名单改了历史行也跟着重算（T-118）。
  const { blocked, envOnly, faults } = classifyRejections(db, { since, until });
  // 「返工」= 两笔账：① 门禁拒了几轮（从事件流数，reopen 抹不掉）
  // ② 真跑挂过的证据之后又跑过了（T-116：Agent 自己测试红了再修好，这才最该被看见）
  const rework = countGateRounds(db, { since, until }) + countRework(db, { since, until });
  const bypassed = countEvents(db, "action='override'", since, until);
  // 「已完成」数的是任务现状（status='done'）。给了窗口就按 closed_at 切，
  // 和周报的「收口」用同一个判据、同一段时间——两边必须能对上。
  const done = since || until
    ? db
        .prepare(`SELECT COUNT(*) AS c FROM tasks WHERE status='done'${since ? " AND closed_at >= ?" : ""}${until ? " AND closed_at <= ?" : ""}`)
        .get(...[since, until].filter(Boolean)).c
    : db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE status='done'").get().c;
  return { blocked, envOnly, faults, rework, bypassed, done };
}

/** 按条件数事件：三个计数都走它，保证窗口过滤只有一套写法。 */
function countEvents(db, condition, since, until) {
  const where = [condition];
  const params = [];
  if (since) {
    where.push("at >= ?");
    params.push(since);
  }
  if (until) {
    where.push("at <= ?");
    params.push(until);
  }
  return db.prepare(`SELECT COUNT(*) AS c FROM events WHERE ${where.join(" AND ")}`).get(...params).c;
}

/** 证据流：Agent 跑过的验收命令/退出码/HEAD/指纹，可复核 */
export function listRuns(db, limit = 20) {
  return db
    .prepare(
      `SELECT r.id, r.task_id, t.title AS task_title, r.assertion_idx, r.command, r.exit_code,
              r.head, r.fingerprint, r.log_sha256, r.started_at, r.duration_ms
         FROM runs r LEFT JOIN tasks t ON t.id = r.task_id
        ORDER BY r.started_at DESC LIMIT ?`,
    )
    .all(limit);
}

export function listQuestions(db) {
  return db.prepare("SELECT * FROM questions ORDER BY id").all();
}

export function taskExists(db, id) {
  return Boolean(db.prepare("SELECT 1 FROM tasks WHERE id=?").get(id));
}

/** 惰性回收：过期 doing → backlog（closing 中的不动） */
export function recycleExpired(db) {
  const rows = db
    .prepare("SELECT id, claimed_by FROM tasks WHERE status='doing' AND closing_token IS NULL AND claim_expires_at < ?")
    .all(now());
  for (const row of rows) {
    db.prepare("UPDATE tasks SET status='backlog', claimed_by=NULL, claimed_at=NULL, claim_expires_at=NULL, updated_at=? WHERE id=?").run(now(), row.id);
    logEvent(db, { actor: "system", action: "recycle", taskId: row.id, code: "E_CLAIM_STALE", detail: `接管 ${row.claimed_by ?? "?"} 的过期任务` });
  }
  return rows.length;
}

/** 一次性 waive：override mode=waive 写入，close 消费 */
export function setWaive(db, taskId, code) {
  metaSet(db, `waive:${taskId}:${code}`, "1");
}
export function waiveFor(db, taskId, code) {
  return metaGet(db, `waive:${taskId}:${code}`) === "1";
}
export function consumeWaive(db, taskId, code) {
  db.prepare("DELETE FROM meta WHERE key=?").run(`waive:${taskId}:${code}`);
}

// ── Owner：需求 / Bug / 文档 ────────────────────────────────────────────────

export function reqIntake(db, root, input) {
  return tx(db, () => {
    // 从哪个入口来的：控制台是人点的（owner），终端是 Owner 自己敲的（cli）。
    // 两个都要能看见——不然「谁批准了这条需求」在 CLI 模式下永远写 owner，
    // 等于把 Agent 自己批准自己的可能洗白了（T-104）。
    const via = input.channel === "cli" ? "（终端）" : "";
    const type = input.type ?? "requirement";
    if (type === "doc") {
      const rel = String(input.path ?? "").trim();
      const abs = path.resolve(root, rel);
      if (!rel || !fs.existsSync(abs)) fail("E_CONTRACT", `文档不存在：${rel}`);
      // 不允许登记仓库外的文件（`..`、绝对路径、符号链接）：否则 /api/state 会去读它并泄露内容哈希
      if (!abs.startsWith(path.resolve(root) + path.sep)) fail("E_CONTRACT", `文档必须在仓库内：${rel}`);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) fail("E_CONTRACT", `不登记符号链接：${rel}`);
      if (!st.isFile()) fail("E_CONTRACT", `不是普通文件：${rel}`);
      if (st.size > 2 * 1024 * 1024) fail("E_CONTRACT", `文档过大（>2MB）：${rel}`);
      const id = nextId(db, "D");
      db.prepare("INSERT INTO docs(id,requirement_id,path,sha256,title,kind,registered_at) VALUES(?,?,?,?,?,?,?)").run(
        id,
        input.requirementId ?? null,
        rel,
        sha256(fs.readFileSync(abs)),
        input.title ?? path.basename(rel),
        input.kind ?? "spec",
        now(),
      );
      logEvent(db, { actor: "owner", channel: "owner", action: "doc.intake", detail: rel });
      return { id, type };
    }
    if (type === "bug") {
      const id = nextId(db, "B");
      db.prepare(
        "INSERT INTO bugs(id,requirement_id,title,symptom,expected,repro_json,attachments_json,severity,status,task_id,source,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        id,
        input.requirementId ?? null,
        String(input.title ?? "").trim(),
        String(input.symptom ?? "").trim(),
        String(input.expected ?? "").trim(),
        JSON.stringify(input.repro ?? []),
        JSON.stringify(input.attachments ?? []),
        input.severity ?? "P2",
        "new",
        null,
        "owner",
        now(),
      );
      logEvent(db, { actor: "owner", channel: "owner", action: "bug.intake", detail: input.title ?? "" });
      return { id, type };
    }
    const acceptance = (input.acceptance ?? []).map((a) => (typeof a === "string" ? a : a.assertion)).filter(Boolean);
    if (!acceptance.length) fail("E_CONTRACT", "需求至少要有一条可观测断言");
    for (const a of acceptance) parseAssertion(a);
    const id = nextId(db, "FR");
    db.prepare(
      "INSERT INTO requirements(id,title,goal,acceptance_json,status,created_at) VALUES(?,?,?,?,?,?)",
    ).run(id, String(input.title ?? "").trim(), String(input.goal ?? "").trim(), JSON.stringify(acceptance), "draft", now());
    logEvent(db, { actor: "owner", channel: input.channel ?? "owner", action: "req.intake", detail: `${input.title ?? ""}${via}` });
    return { id, type };
  });
}

/**
 * Agent：创建一条 Path 草案。
 *
 * Path 只描述「允许改哪些文件、允许新增文件吗、验收命令是什么、预算多少」；
 * 创建草案不写 Git 契约、不绑定已批准需求，也不会授予任何写权限。
 * 真正生效仍必须由 Owner 走 reqApprove 冻结契约。这样 Agent 可以把工作范围
 * 准备好交给人审，而不能靠创建 Path 给自己开权限。
 */
export function pathIntake(db, root, input, actor = "agent") {
  return tx(db, () => {
    const requirementId = String(input.requirementId ?? "").trim();
    const req = getReq(db, requirementId);
    if (!req || !["draft", "approved", "building"].includes(req.status)) {
      fail("E_NEED_APPROVED", `需求不存在或已归档，不能为它创建 Path：${requirementId || "（未提供）"}`);
    }

    const allowedPaths = [...new Set((Array.isArray(input.allowedPaths) ? input.allowedPaths : [])
      .map((value) => String(value).trim().replace(/\\/g, "/"))
      .filter(Boolean))];
    if (!allowedPaths.length) fail("E_CONTRACT", "Path 至少需要一个允许范围（allowedPaths）");
    if (allowedPaths.some((value) => /[\0\r\n]/.test(value))) fail("E_CONTRACT", "Path 范围不能包含控制字符");
    assertScopeInsideRepo(allowedPaths);

    const testCmds = [...new Set((Array.isArray(input.testCmds) ? input.testCmds : [])
      .map((value) => String(value).trim())
      .filter(Boolean))];
    if (!testCmds.length) fail("E_NO_TEST_CMD", "Path 至少需要一条验收命令（testCmds）");
    if (testCmds.length > 20 || testCmds.some((command) => command.length > 1000 || /[\0\r\n]/.test(command))) {
      fail("E_CONTRACT", "验收命令最多 20 条，每条不超过 1000 字且不能包含换行");
    }

    const budgetLines = Number(input.budgetLines ?? 1200);
    if (!Number.isSafeInteger(budgetLines) || budgetLines < 100 || budgetLines > 100_000) {
      fail("E_CONTRACT", "Path 预算必须是 100 到 100000 之间的整数");
    }
    if (input.allowNewFiles !== undefined && typeof input.allowNewFiles !== "boolean") {
      fail("E_CONTRACT", "allowNewFiles 必须是布尔值");
    }
    const allowNewFiles = Boolean(input.allowNewFiles);

    // 不盲信 counter:P：旧库或手工迁移可能只存在 paths 行而没有计数器。
    // 取计数器与实际最大编号的较大值，保证不会撞上已经存在的 Path ID。
    const used = db.prepare("SELECT id FROM paths").all()
      .map((row) => Number(/^P-(\d+)$/.exec(row.id)?.[1] ?? 0));
    const current = Number(metaGet(db, "counter:P") ?? 0);
    const next = Math.max(current, ...used, 0) + 1;
    if (next > 99_999) fail("E_ID_EXHAUSTED", "Path 编号已用尽");
    const id = `P-${String(next).padStart(3, "0")}`;
    metaSet(db, "counter:P", next);

    // 记下这条草案是为哪条需求建的：不记的话，Owner 之后 `path approve` 不重说 --req
    // 就不知道要冻哪条需求的验收，Path 与需求的关系只能靠猜。
    // 记出处不等于授权：真正授予写权限仍要等 Owner 批准（pathApprove / reqApprove）。
    db.prepare(
      "INSERT INTO paths(id,requirement_id,allowed_paths_json,allow_new_files,budget_lines,test_cmds_json,status) VALUES(?,?,?,?,?,?,?)",
    ).run(id, requirementId, JSON.stringify(allowedPaths), allowNewFiles ? 1 : 0, budgetLines, JSON.stringify(testCmds), "draft");
    logEvent(db, {
      actor: actor || "agent",
      channel: input.channel ?? "agent",
      action: "path.intake",
      detail: `${id} for ${requirementId}: ${allowedPaths.join(", ")}`,
    });
    return {
      id,
      pathId: id,
      requirementId,
      status: "draft",
      allowedPaths,
      allowNewFiles,
      budgetLines,
      testCmds,
      requiresOwnerApproval: true,
    };
  });
}

/**
 * Owner：单独冻结一条 Path 的范围、预算和验收命令（不动需求状态）。
 *
 * 和 reqApprove 的区别：那个是「需求 + Path 一起批」；这里只冻契约——需求早就是
 * approved/building，只是原来那条 Path 范围不对，另建一条来批。
 * 不进 MCP：批准等于授予写权限，Agent 能自己批就能自己扩权。
 */
export function pathApprove(db, root, input = {}) {
  return tx(db, () => {
    const p = getPath(db, input.pathId);
    if (!p) fail("E_NEED_APPROVED", `Path 不存在：${input.pathId ?? "（未提供）"}`);
    if (p.status === "revoked") fail("E_ILLEGAL_TRANSITION", `${p.id} 已废弃，不能批准——给需求新建一条 Path 再来`);
    if (p.status === "approved") {
      fail(
        "E_ILLEGAL_TRANSITION",
        `${p.id} 已经批准过（契约 ${String(p.contract_commit ?? "").slice(0, 8) || "弱模式"}）。改范围/预算走 path adjust，改验收走 req amend`,
      );
    }
    assertScopeInsideRepo(p.allowedPaths);
    assertScopeIsSpecific(p.allowedPaths);
    const requirementId = input.requirementId ?? p.requirement_id ?? null;
    let req = null;
    if (requirementId) {
      req = getReq(db, requirementId);
      if (!req) fail("E_NEED_APPROVED", `需求不存在：${requirementId}`);
      if (!["draft", "approved", "building"].includes(req.status)) {
        fail("E_NEED_APPROVED", `需求 ${req.id} 已归档，不能为它批准 Path`);
      }
    }
    // 与 reqApprove 同一口径：Owner 写在需求验收里的命令必须一起冻进契约，
    // 否则任务照需求建出来，收口时会被 E_CONTRACT 拦住（说契约里没这条命令）。
    const wanted = req ? req.acceptance.map((a) => assertionCommand(a)).filter(Boolean) : [];
    // 并集只在没被关掉时做。关掉后 Path 只冻结自己声明的命令——那才是 P0-2 的目标形态：
    // 「这条 Path 属于哪个阶段」不再被需求验收抹平，按命令挑 Path 才有意义。
    // 默认保持历史行为，由 Owner 在把旧 Path 清干净之后再翻，避免当天建不出任务。
    const testCmds = pathUnionOn(db) ? [...new Set([...p.testCmds, ...wanted])] : [...new Set(p.testCmds)];
    if (!testCmds.length) fail("E_NO_TEST_CMD", "Path 至少需要一条验收命令才能批准");
    const body = contractBody({
      pathId: p.id,
      requirementId: req?.id ?? null,
      allowedPaths: p.allowedPaths,
      allowNewFiles: Boolean(p.allow_new_files),
      testCmds,
      budgetLines: p.budget_lines,
    });
    const { sha, hash } = commitContract(root, body, "approve", { weak: metaGet(db, "mode") === "weak" });
    db.prepare("UPDATE paths SET requirement_id=?, status='approved', hash=?, contract_commit=?, test_cmds_json=?, approved_at=? WHERE id=?").run(
      req?.id ?? null,
      hash,
      sha,
      JSON.stringify(testCmds),
      now(),
      p.id,
    );
    logEvent(db, {
      actor: "owner",
      channel: input.channel ?? "owner",
      action: "path.approve",
      detail: `${p.id}${req ? ` for ${req.id}` : ""} @ ${sha ? sha.slice(0, 8) : "弱模式"}`,
    });
    return {
      pathId: p.id,
      requirementId: req?.id ?? null,
      status: "approved",
      allowedPaths: p.allowedPaths,
      allowNewFiles: Boolean(p.allow_new_files),
      budgetLines: p.budget_lines,
      testCmds,
      contractCommit: sha,
      hash,
    };
  });
}

/**
 * Owner：只废弃这条 Path，需求、其它 Path、已完成任务历史都不动。
 *
 * 以前 Path 建错只有两条路：带着错契约继续做，或作废整个需求重收一遍（连已批准的
 * 验收一起丢）。这里只把 Path 置为 revoked。
 * 边界：还挂着没做完的任务就不许废弃——它们的 scope/acceptance 绑在这条契约上，
 * 悄悄抽掉会让它们收不了口，而报错完全看不出原因。
 */
export function pathRevoke(db, root, input = {}) {
  return tx(db, () => {
    const p = getPath(db, input.pathId);
    if (!p) fail("E_NEED_APPROVED", `Path 不存在：${input.pathId ?? "（未提供）"}`);
    if (p.status === "revoked") fail("E_ILLEGAL_TRANSITION", `${p.id} 已经废弃过了`);
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (reason.length < 12) {
      fail("E_CONTRACT", `废弃理由至少 12 字（现在 ${reason.length} 字）：写清楚这条 Path 错在哪，会进审计`);
    }
    const busy = db
      .prepare("SELECT id, status FROM tasks WHERE path_id=? AND status IN ('backlog','doing','parked') ORDER BY id")
      .all(p.id);
    if (busy.length) {
      fail(
        "E_PATH_IN_USE",
        `${p.id} 上还有没做完的任务：${busy.map((t) => `${t.id}(${t.status})`).join("、")}。先 devcontrol task abandon <id> --reason "…"，再废弃这条 Path`,
        { pathId: p.id, tasks: busy.map((t) => t.id) },
      );
    }
    db.prepare("UPDATE paths SET status='revoked' WHERE id=?").run(p.id);
    logEvent(db, { actor: "owner", channel: input.channel ?? "owner", action: "path.revoke", detail: `${p.id}：${reason}` });
    return { pathId: p.id, status: "revoked", requirementUntouched: true, reason };
  });
}

/** 一键批准：需求 + Path 一起冻结，写契约提交 */
export function reqApprove(db, root, input) {
  return tx(db, () => {
    const via = input.channel === "cli" ? "（终端）" : "";
    const req = getReq(db, input.requirementId);
    if (!req) fail("E_NEED_APPROVED", `需求不存在：${input.requirementId}`);
    const p = getPath(db, input.pathId);
    if (!p) fail("E_NEED_APPROVED", `Path 不存在：${input.pathId}`);
    // Path 是「文件区域 + 冻结命令」的执行范围合同，可以被多条需求复用；
    // 但复用是一次**授权转移**，不能把还挂着活儿的合同悄悄挪走：
    // 源需求上如果还有没做完的任务（backlog/doing/parked），那些任务的 scope 与验收
    // 都绑在旧绑定上，挪走会让它们莫名收不了口。
    // 注：reqApprove 本身就是 Owner 动作，"显式"体现在这次调用上，不需要额外开关。
    const previousReqId = p.requirement_id && p.requirement_id !== req.id ? p.requirement_id : null;
    if (previousReqId) {
      if (!getReq(db, previousReqId)) fail("E_NEED_APPROVED", `源需求 ${previousReqId} 不存在`);
      const busy = db
        .prepare("SELECT id, status FROM tasks WHERE path_id=? AND status IN ('backlog','doing','parked') ORDER BY id")
        .all(p.id);
      // 待处理审批也算「还没收口」：源需求上还挂着 Agent 的问题时，把合同挪走
      // 等于让那条问题失去上下文（人回答的是旧范围的疑问）。
      const pendingQuestions = db
        .prepare(
          "SELECT q.id FROM questions q JOIN tasks t ON t.id=q.task_id WHERE t.path_id=? AND q.status='open' ORDER BY q.id",
        )
        .all(p.id);
      if (busy.length || pendingQuestions.length) {
        const parts = [
          busy.length ? `${busy.map((t) => `${t.id}(${t.status})`).join("、")}` : null,
          pendingQuestions.length ? `待回答的问题 ${pendingQuestions.map((q) => q.id).join("、")}` : null,
        ].filter(Boolean);
        fail(
          "E_PATH_IN_USE",
          `Path ${p.id} 上还有没处理完的东西：${parts.join("；")}；先处理完再转移给 ${req.id}`,
          { pathId: p.id, tasks: busy.map((t) => t.id), questions: pendingQuestions.map((q) => q.id), boundTo: previousReqId },
        );
      }
    }
    const expected = sha256(Buffer.from(JSON.stringify(req.acceptance)));
    if (input.acceptanceHashPrefix && !expected.startsWith(input.acceptanceHashPrefix)) {
      fail("E_HASH_MISMATCH", `哈希前 8 位不符：${expected.slice(0, 8)}`);
    }
    // Owner 在需求验收里写的命令，必须一起冻进契约：只按 Path 原来采到的那几条冻结，
    // 等于把 Owner 明说的验收（例如「构建也要过」）静默丢掉，之后任何任务想用它都会被 E_CONTRACT 拦住。
    const wanted = req.acceptance.map((a) => assertionCommand(a)).filter(Boolean);
    const testCmds = pathUnionOn(db) ? [...new Set([...p.testCmds, ...wanted])] : [...new Set(p.testCmds)];
    const body = contractBody({
      pathId: p.id,
      requirementId: req.id,
      allowedPaths: p.allowedPaths,
      allowNewFiles: Boolean(p.allow_new_files),
      testCmds,
      budgetLines: p.budget_lines,
    });
    const weak = metaGet(db, "mode") === "weak";
    const { sha, hash } = commitContract(root, body, "approve", { weak });
    db.prepare("UPDATE requirements SET status='approved', approved_at=? WHERE id=?").run(now(), req.id);
    db.prepare("UPDATE paths SET requirement_id=?, status='approved', hash=?, contract_commit=?, test_cmds_json=?, approved_at=? WHERE id=?").run(
      req.id,
      hash,
      sha,
      JSON.stringify(testCmds),
      now(),
      p.id,
    );
    logEvent(db, { actor: "owner", channel: input.channel ?? "owner", action: "req.approve", detail: `${req.id} + ${p.id} @ ${sha ? sha.slice(0, 8) : "弱模式"}${via}` });
    // 转移单独留一条审计：谁把哪条 Path 从哪条需求挪到了哪条需求，事后要查得到。
    if (previousReqId) {
      logEvent(db, {
        actor: "owner",
        channel: input.channel ?? "owner",
        action: "path.rebind",
        detail: `${p.id}: ${previousReqId} → ${req.id}${via}`,
      });
    }
    return { requirementId: req.id, pathId: p.id, contractCommit: sha, hash, rebindFrom: previousReqId };
  });
}

export function reqAmend(db, root, input) {
  return tx(db, () => {
    const req = getReq(db, input.requirementId);
    if (!req) fail("E_NEED_APPROVED", `需求不存在：${input.requirementId}`);
    const acceptance = input.acceptance
      ? input.acceptance.map((a) => (typeof a === "string" ? a : a.assertion)).filter(Boolean)
      : req.acceptance;
    for (const a of acceptance) parseAssertion(a);
    const paths = listPaths(db).filter((p) => p.requirement_id === req.id);
    const touchesPaths = Boolean(input.allowedPaths);
    db.prepare("UPDATE requirements SET acceptance_json=?, status='building' WHERE id=?").run(JSON.stringify(acceptance), req.id);
    const affected = [];
    for (const p of paths) {
      const allowed = input.allowedPaths ?? p.allowedPaths;
      const body = contractBody({
        pathId: p.id,
        requirementId: req.id,
        allowedPaths: allowed,
        allowNewFiles: Boolean(p.allow_new_files),
        testCmds: p.testCmds,
        budgetLines: p.budget_lines,
      });
      const { sha, hash } = commitContract(root, body, "amend", { weak: metaGet(db, "mode") === "weak" });
      db.prepare("UPDATE paths SET allowed_paths_json=?, hash=?, contract_commit=?, status=? WHERE id=?").run(
        JSON.stringify(allowed),
        hash,
        sha,
        touchesPaths ? "draft" : "approved",
        p.id,
      );
      const doing = db.prepare("SELECT id FROM tasks WHERE path_id=? AND status='doing' AND closing_token IS NULL").all(p.id);
      for (const t of doing) {
        db.prepare("UPDATE tasks SET status='backlog', claimed_by=NULL, claimed_at=NULL, claim_expires_at=NULL, contract_hash=?, contract_commit=?, base_head=?, updated_at=? WHERE id=?").run(
          hash,
          sha,
          sha,
          now(),
          t.id,
        );
        affected.push(t.id);
      }
    }
    logEvent(db, { actor: "owner", channel: "owner", action: "req.amend", detail: `${req.id}${touchesPaths ? " (path → draft)" : ""}` });
    return { requirementId: req.id, affectedTasks: affected, pathStatus: touchesPaths ? "draft" : "approved" };
  });
}

/**
 * Owner：调一条 Path 的改动预算。
 * 项目会长大，1200 行这种数字不可能一次定死；但改预算必须留痕（写进契约、进审计），
 * 而且只影响之后领取的任务——在办任务仍按领取时固定的那份契约算（契约 pin 在 claim 上）。
 */
export function pathAdjust(db, root, input) {
  return tx(db, () => {
    const p = listPaths(db).find((x) => x.id === input.pathId);
    if (!p) fail("NOT_FOUND", `Path 不存在：${input.pathId}`);
    const budget = Number(input.budgetLines);
    if (!Number.isFinite(budget) || budget < 100) fail("E_CONTRACT", "预算至少 100 行——再小会把正常改动也拦掉");
    const reason = String(input.reason ?? "").trim();
    if (reason.length < 12) fail("E_CONTRACT", `调预算要写理由（至少 12 字，现在 ${reason.length} 字）：以后才知道为什么放宽`);
    const body = contractBody({
      pathId: p.id,
      requirementId: p.requirement_id,
      allowedPaths: p.allowedPaths,
      allowNewFiles: Boolean(p.allow_new_files),
      testCmds: p.testCmds,
      budgetLines: budget,
    });
    const { sha, hash } = commitContract(root, body, "amend", { weak: metaGet(db, "mode") === "weak" });
    db.prepare("UPDATE paths SET budget_lines=?, hash=?, contract_commit=? WHERE id=?").run(budget, hash, sha, p.id);
    logEvent(db, { actor: "owner", channel: "owner", action: "path.adjust", detail: `${p.id} 预算 ${p.budget_lines} → ${budget}：${reason}` });
    return { pathId: p.id, from: p.budget_lines, to: budget, contractCommit: sha };
  });
}

/**
 * Owner：重新采验收命令（`path.retest`）。
 *
 * 为什么需要它：契约里的 testCmds 是批准那一刻冻的，但项目会变——
 * test 脚本从 `node --test tests/` 换成 `node --test`（Node 24 不认目录参数），
 * 或者从 npm 换成 pnpm。命令一过期，收口跑的就是一条不存在的命令，Agent 只能干瞪眼。
 *
 * 只换命令、不改谓词：谓词是「怎样算通过」，那是验收标准，要动得走 req.amend。
 * 还没开工的任务跟着改断言；已经在办的不动（它 pin 了旧契约），交给 Owner 决定。
 */
export function pathRetest(db, root, input) {
  return tx(db, () => {
    const p = listPaths(db).find((x) => x.id === input.pathId);
    if (!p) fail("NOT_FOUND", `Path 不存在：${input.pathId}`);
    const detected = detectTestCmds(root);
    const next = (Array.isArray(input.testCmds) && input.testCmds.length ? input.testCmds : detected.cmds)
      .map((c) => String(c).trim())
      .filter(Boolean);
    if (!next.length) {
      fail("E_NO_TEST_CMD", `采不到验收命令：${detected.note ?? detected.source}`, { source: detected.source });
    }
    const reason = String(input.reason ?? "").trim();
    if (reason.length < 12) fail("E_CONTRACT", `重采命令要写理由（至少 12 字，现在 ${reason.length} 字）：以后才知道为什么换了`);
    const body = contractBody({
      pathId: p.id,
      requirementId: p.requirement_id,
      allowedPaths: p.allowedPaths,
      allowNewFiles: Boolean(p.allow_new_files),
      testCmds: next,
      budgetLines: p.budget_lines,
    });
    const { sha, hash } = commitContract(root, body, "amend", { weak: metaGet(db, "mode") === "weak" });
    db.prepare("UPDATE paths SET test_cmds_json=?, hash=?, contract_commit=? WHERE id=?").run(JSON.stringify(next), hash, sha, p.id);

    // 还没开工的任务（backlog）跟着换命令：它们自己的 acceptance 里也写着旧的命令原文
    const cmd = next[0];
    const retargeted = [];
    const stuck = [];
    for (const t of listTasks(db).filter((x) => x.path_id === p.id)) {
      if (!t.acceptance.length) continue;
      const needs = t.acceptance.some((a) => !next.includes(assertionCommand(a.assertion)));
      if (!needs) continue;
      if (t.status !== "backlog" && t.status !== "parked") {
        stuck.push(t.id);
        continue;
      }
      const acceptance = t.acceptance.map((a) =>
        next.includes(assertionCommand(a.assertion)) ? a : { ...a, assertion: retargetAssertion(a.assertion, cmd) },
      );
      db.prepare("UPDATE tasks SET acceptance_json=?, contract_hash=?, contract_commit=?, updated_at=? WHERE id=?").run(
        JSON.stringify(acceptance),
        hash,
        sha,
        now(),
        t.id,
      );
      retargeted.push(t.id);
    }
    logEvent(db, {
      actor: "owner",
      channel: "owner",
      action: "path.retest",
      detail: `${p.id} 命令 ${JSON.stringify(p.testCmds)} → ${JSON.stringify(next)}（${detected.source}）：${reason}`,
    });
    return { pathId: p.id, from: p.testCmds, to: next, source: detected.source, contractCommit: sha, retargeted, stuck };
  });
}

// ── Owner：任务动作 ────────────────────────────────────────────────────────

export function taskAdjust(db, root, input) {
  return tx(db, () => {
    const t = getTask(db, input.taskId);
    if (!t) fail("NOT_FOUND", `任务不存在：${input.taskId}`);
    const scope = input.scope ?? t.scope;
    const budget = input.budgetLines ?? t.budget_lines;
    // 交付模式的人工调整只有 Owner 能做（Agent 在 task.create 时选一次）。
    // 另有一个更窄的内核自动迁移：旧版生成的覆盖验收任务只有在全部证据通过当前 HEAD、
    // 工作树干净且没有任务提交时，才会在 claim 时从 code 迁为 verify；不满足就不猜。
    // 人工调整仍等于改变交付口径，必须留审计，且已收口的任务不许改（那是改历史）。
    const delivery = input.delivery ?? t.delivery ?? "code";
    if (!["code", "verify"].includes(delivery)) {
      fail("INVALID_ARGUMENT", `交付模式只能是 code 或 verify，收到 ${String(input.delivery)}`);
    }
    if (delivery !== t.delivery && t.status === "done") {
      fail("E_ILLEGAL_TRANSITION", `${t.id} 已收口，不能改交付模式（那会改写这条交付的性质）`);
    }
    // Owner 放宽 scope 也要守同一道边界：否则 Agent 求 Owner「把 /tmp/x 加进 scope」，
    // 这条路一样能把仓库外的文件变成「内核批准过」的（T-124）。
    assertScopeInsideRepo(scope);
    // Owner 放宽 scope 也不能放宽到「整个仓库」：否则 Agent 只要说服 Owner 写一个 `.`，
    // 就绕过了 task.create 那道门（T-130）。两个入口守同一条边界。
    assertScopeIsSpecific(scope);
    // 收紧/放宽 scope 都不能越过契约：真想改 allowed_paths 得走 req.amend（Owner 重新批准）
    const p = getPath(db, t.path_id);
    if (p?.contract_commit || p?.hash) {
      const body = readContract(root, t.contract_commit || p.contract_commit, p.id, t.contract_hash || p.hash).body;
      for (const s of scope) {
        const probe = `${String(s).replace(/\/+$/, "")}/x`;
        if (!body.allowedPaths.some((allowed) => inScope(probe, [allowed]))) {
          fail("E_SCOPE_VIOLATION", `scope ${s} 超出 Path 契约的 allowed_paths`, { allowed: body.allowedPaths });
        }
      }
    }
    db.prepare("UPDATE tasks SET scope_json=?, budget_lines=?, delivery=?, updated_at=? WHERE id=?").run(
      JSON.stringify(scope),
      Number(budget),
      delivery,
      now(),
      t.id,
    );
    logEvent(db, {
      actor: "owner",
      channel: "owner",
      action: "task.adjust",
      taskId: t.id,
      detail: `${delivery !== t.delivery ? `交付 ${t.delivery} → ${delivery}；` : ""}${input.reason ?? ""}`,
    });
    return { taskId: t.id, scope, budgetLines: budget, delivery };
  });
}

export function taskReopen(db, input) {
  return tx(db, () => {
    const t = getTask(db, input.taskId);
    if (!t) fail("NOT_FOUND", `任务不存在：${input.taskId}`);
    if (!["done", "parked"].includes(t.status)) fail("E_ILLEGAL_TRANSITION", `${t.id} 当前 ${t.status}，不能打回`);
    db.prepare("UPDATE tasks SET status='backlog', closed_by=NULL, closed_at=NULL, review_round=0, updated_at=? WHERE id=?").run(now(), t.id);
    logEvent(db, { actor: "owner", channel: "owner", action: "task.reopen", taskId: t.id, detail: input.reason ?? "" });
    return { taskId: t.id, status: "backlog" };
  });
}

/**
 * Owner 作废需求：这件事不做了。
 *
 * 为什么必须有这条路：parked 只能 reopen（重试），需求也没有终态。
 * 于是「做完发现不该做」「试了三次决定放弃」这两件很平常的事在产品里没有出口——
 * 需求永远占着覆盖率，Agent 的 next 永远在等一个不会发生的 reopen。
 * 作废是 Owner 的决定，所以只在控制台，不进 MCP。
 */
export function reqAbandon(db, root, input) {
  return tx(db, () => {
    const req = getReq(db, input.requirementId);
    if (!req) fail("NOT_FOUND", `需求不存在：${input.requirementId}`);
    if (req.status === "archived") fail("E_ILLEGAL_TRANSITION", `${req.id} 已经作废过了`);
    const reason = String(input.reason ?? "").trim();
    if (reason.length < 12) fail("E_CONTRACT", `作废要写理由（至少 12 字，现在 ${reason.length} 字）：以后才知道为什么没做`);
    // 连带把还挂着的任务一起归档：否则它们躺在 backlog 里，Agent 会一直想去领
    const live = listTasks(db).filter(
      (t) => t.requirement_id === req.id && ["backlog", "parked", "doing"].includes(t.status),
    );
    for (const t of live) {
      db.prepare(
        "UPDATE tasks SET status='abandoned', claimed_by=NULL, claim_expires_at=NULL, closing_token=NULL, archived_at=?, updated_at=? WHERE id=?",
      ).run(now(), now(), t.id);
    }
    db.prepare("UPDATE requirements SET status='archived', archived_at=? WHERE id=?").run(now(), req.id);
    logEvent(db, {
      actor: "owner",
      channel: "owner",
      action: "req.abandon",
      detail: `${req.id}${live.length ? ` 连带 ${live.map((t) => t.id).join(",")}` : ""}：${reason}`,
    });
    return { requirementId: req.id, status: "archived", archivedTasks: live.map((t) => t.id) };
  });
}

/**
 * Owner 作废单个任务：这一条不做了。
 *
 * 为什么不是 reqAbandon：那是「整个需求不做了」，太重。dogfood 里撞到的场景是
 * 建了一条临时任务去验证一件事，验完没用了——需求还好好的，只是这一条不需要做。
 * 它卡着 WIP=1，也挡着发布，而 CLI 上一条出口都没有，只能去开控制台。
 *
 * 作废是 Owner 的决定，所以不进 MCP（Agent 不能自己甩掉不好做的活）。
 */
export function taskAbandon(db, root, input) {
  return tx(db, () => {
    const t = getTask(db, input.taskId);
    if (!t) fail("NOT_FOUND", `任务不存在：${input.taskId}`);
    if (!["backlog", "parked", "doing"].includes(t.status)) {
      fail("E_ILLEGAL_TRANSITION", `${t.id} 当前 ${t.status}，不能作废（只有还没做完的任务能作废）`);
    }
    const reason = String(input.reason ?? "").trim();
    if (reason.length < 8) fail("E_CONTRACT", `作废要写理由（至少 8 字，现在 ${reason.length} 字）：以后才知道为什么没做`);
    db.prepare(
      "UPDATE tasks SET status='abandoned', claimed_by=NULL, claimed_at=NULL, claim_expires_at=NULL, closing_token=NULL, archived_at=?, updated_at=? WHERE id=?",
    ).run(now(), now(), t.id);
    logEvent(db, {
      actor: "owner",
      channel: input.channel ?? "owner",
      action: "task.abandon",
      taskId: t.id,
      detail: reason,
    });
    return { taskId: t.id, status: "abandoned" };
  });
}

/**
 * Owner 调任务顺序。Backlog 的顺序就是优先级——Jira 也是这么干的，不另搞优先级标签。
 *
 * mode:
 *   "top"  置顶（排到所有 backlog 之前）
 *   "rank" 直接给一个数字（高级用法，比如排到某条之后）
 */
export function taskRank(db, input) {
  return tx(db, () => {
    const t = getTask(db, input.taskId);
    if (!t) fail("NOT_FOUND", `任务不存在：${input.taskId}`);
    if (!["backlog", "parked"].includes(t.status)) {
      fail("E_ILLEGAL_TRANSITION", `${t.id} 当前 ${t.status}，只有还没开工的任务才谈得上排序`);
    }
    let rank;
    if (input.mode === "top") {
      const min = db.prepare("SELECT COALESCE(MIN(rank), 0) m FROM tasks WHERE status='backlog'").get().m;
      rank = min - 1;
    } else if (Number.isFinite(Number(input.rank))) {
      rank = Number(input.rank);
    } else {
      fail("E_CONTRACT", "要么给 mode='top'，要么给一个数字 rank");
    }
    db.prepare("UPDATE tasks SET rank=?, updated_at=? WHERE id=?").run(rank, now(), t.id);
    logEvent(db, { actor: "owner", channel: "owner", action: "task.rank", taskId: t.id, detail: `rank=${rank}` });
    return { taskId: t.id, rank };
  });
}

export function bugDecide(db, input) {
  return tx(db, () => {
    const b = getBug(db, input.bugId);
    if (!b) fail("NOT_FOUND", `Bug 不存在：${input.bugId}`);
    const decision = String(input.decision ?? "accept");
    if (!["accept", "reject", "wontfix"].includes(decision)) fail("INVALID_ARGUMENT", `未知裁决：${decision}`);
    if (b.status !== "new") fail("E_ILLEGAL_TRANSITION", `${b.id} 已裁决（${b.status}）`);
    // 采纳 = 要修，进修复队列；驳回 / wontfix = 到此为止
    const status = decision === "accept" ? "fixing" : "closed";
    db.prepare("UPDATE bugs SET status=?, closed_by=? WHERE id=?").run(status, decision, b.id);
    logEvent(db, { actor: "owner", channel: "owner", action: "bug.decide", detail: `${b.id} ${decision} → ${status}` });
    return { bugId: b.id, status, decision };
  });
}

export function answer(db, input) {
  return tx(db, () => {
    const q = db.prepare("SELECT * FROM questions WHERE id=?").get(input.questionId);
    if (!q) fail("NOT_FOUND", `问题不存在：${input.questionId}`);
    db.prepare("UPDATE questions SET answer=?, answered_at=?, status='answered' WHERE id=?").run(String(input.answer ?? ""), now(), q.id);
    if (q.task_id) {
      db.prepare("UPDATE tasks SET status='backlog', claimed_by=NULL, claimed_at=NULL, claim_expires_at=NULL, updated_at=? WHERE id=? AND status='parked'").run(now(), q.task_id);
    }
    logEvent(db, { actor: "owner", channel: "owner", action: "answer", taskId: q.task_id, detail: q.id });
    return { questionId: q.id, taskResumed: q.task_id ?? null };
  });
}

export function override(db, input) {
  return tx(db, () => {
    const t = getTask(db, input.taskId);
    if (!t) fail("NOT_FOUND", `任务不存在：${input.taskId}`);
    const reason = String(input.reason ?? "").trim();
    // 12 字够写清"为什么放行"；门槛太高只会让人复制粘贴废话，反而丢了审计价值
    if (reason.length < 12) fail("E_CONTRACT", `放行理由至少 12 字（现在 ${reason.length} 字）：写清楚为什么这次可以放行，会进审计`);
    // 错误码只有 waive 才需要：force-close 是"整体签字收工"，不针对某一条门禁
    if (input.mode !== "force-close" && !input.code) fail("E_CONTRACT", "放行要指明拦下的是哪个错误码（例如 E_DEP_OR_TEST_TOUCH）");
    if (input.mode === "force-close") {
      // 同一个时刻写 closed_at 和 override 事件：两处各调一次 now() 会让
      // 「按 closed_at 归天」与「按事件归天」差几毫秒，窗口边界上就分家（T-127）。
      const closedAt = now();
      db.prepare("UPDATE tasks SET status='done', closed_by='force-close', closed_at=?, closing_at=NULL, closing_token=NULL, updated_at=? WHERE id=?").run(closedAt, closedAt, t.id);
      // 强制完成也要留记录，但它是「Owner 签字放行」，不是验收通过：
      // closed_by=force-close、runs/commits 为空，谁看都不会误以为测试跑过了。
      const record = insertCompletion(db, {
        taskId: t.id,
        actor: "owner",
        closedAt,
        closedBy: "force-close",
        ...forceCloseCompletionInput(reason),
        fingerprint: null,
        runs: [],
        commits: [],
      });
      logEvent(db, { actor: "owner", channel: "owner", action: "override", taskId: t.id, code: input.code, at: closedAt, detail: input.reason });
      return { taskId: t.id, mode: input.mode, code: input.code, completion: record };
    }
    setWaive(db, t.id, input.code);
    logEvent(db, { actor: "owner", channel: "owner", action: "override", taskId: t.id, code: input.code, detail: input.reason });
    return { taskId: t.id, mode: input.mode ?? "waive", code: input.code };
  });
}

/**
 * 释放任务：把「有人在办」退回「待办」。
 *
 * 为什么必须有这条：Agent 领了任务之后挂掉 / 失联 / 被换掉，它不会自己释放。
 * 原来只能干等 45 分钟租约过期——这期间同一个项目的其他 Agent 全被挡住，
 * 而且没有任何人能在控制台上把这件事解开。
 */
export function taskRelease(db, input) {
  return tx(db, () => {
    const t = getTask(db, input.taskId);
    if (!t) fail("NOT_FOUND", `任务不存在：${input.taskId}`);
    if (t.status !== "doing") fail("E_ILLEGAL_TRANSITION", `${t.id} 当前 ${t.status}，不是「有人在办」的状态`);
    const prev = t.claimed_by;
    db.prepare(
      "UPDATE tasks SET status='backlog', claimed_by=NULL, claimed_at=NULL, claim_expires_at=NULL, closing_token=NULL, claim_fingerprint=NULL, updated_at=? WHERE id=?",
    ).run(now(), t.id);
    logEvent(db, { actor: "owner", channel: "owner", action: "task.release", taskId: t.id, detail: `from ${prev ?? "?"}` });
    return { taskId: t.id, status: "backlog", releasedFrom: prev };
  });
}

/**
 * 这张任务已经干到哪了。
 *
 * 以前卡片写的是 changed_lines——那个字段只在收口时才写，于是在办任务永远显示「已用 0 行」。
 * 交接时给接手的人一条假进度，比不给更坏：他会以为这是从零开始的活。
 * 所以这里改从真账本取：带 Task-Id 的提交、它们的行数、以及最近一次被拦。
 */
function progressOf(db, root, t) {
  const out = [];
  let touched = null;
  if (root && t.base_head) {
    try {
      const mine = logCommits(root, `${t.base_head}..HEAD`).filter((c) => trailers(c.body, "Task-Id").includes(t.id));
      if (mine.length) {
        let lines = 0;
        touched = new Set();
        for (const c of mine) {
          for (const s of numstat(root, c.sha)) {
            lines += s.added + s.deleted;
            touched.add(s.file);
          }
        }
        out.push(`已提交 ${mine.length} 个（${lines} 行 / ${touched.size} 处文件）`);
      }
    } catch {
      // 弱模式或没有 git：进度说不准就别说
    }
  }
  // scope 覆盖度：申报的范围里，哪些还完全没碰过。
  // 这是内核数得出来的事实；「下一步该干什么」是判断，不归内核（见 T-077 那条分工线）。
  // 所以这里不让人填一句话，只把「还剩哪几处」摆出来。
  if (touched?.size) {
    const cold = (t.scope ?? []).filter((s) => ![...touched].some((f) => inScope(f, [s])));
    if (cold.length) out.push(`还有 ${cold.length} 处没碰：${cold.join("、")}`);
  }
  const lastFail = db.prepare("SELECT code, detail FROM events WHERE task_id=? AND action='close.fail' ORDER BY id DESC LIMIT 1").get(t.id);
  if (lastFail) out.push(`上次被拦 ${lastFail.code}（${lastFail.detail}）`);
  if (!out.length) out.push("还没有提交，从头做");
  return out;
}

export function handoff(db, input, root = null) {
  const t = getTask(db, input.taskId);
  if (!t) fail("NOT_FOUND", `任务不存在：${input.taskId}`);
  // 交接 = 释放 + 卡片。只给卡片不释放，等于让人拿着票根去坐一张还被人占着的车：
  // 另一个 Agent 拿到卡片第一句 task.claim 就会被 E_CLAIMED_BY_OTHER 挡住。
  const released = t.status === "doing" ? taskRelease(db, { taskId: t.id }) : null;
  const req = getReq(db, t.requirement_id);
  const p = getPath(db, t.path_id);
  const lines = [
    `【${t.id}】${t.title}`,
    `需求 ${req?.id ?? "?"} · Path ${p?.id ?? "?"} · scope: ${t.scope.join(", ") || "(未设)"}`,
    `验收: ${t.acceptance.map((a) => a.assertion).join("；") || "(未设)"}`,
    `前置: ${t.dependsOn.length ? t.dependsOn.join(", ") : "无"} · 预算: ${t.budget_lines} 行`,
    `进度: ${progressOf(db, root, t).join(" · ")}`,
    released ? "（已释放：下面这张卡拿给谁，谁就能接）" : "",
    `起步: devcontrol mcp → task.claim(${t.id})`,
  ].filter(Boolean);
  return { text: lines.join("\n"), released };
}

/**
 * 批准 Path 时要不要把需求验收的命令并进契约。
 *
 * 默认 on：历史行为，改了会让现有项目当天建不出某些任务（需求验收里有、Path 没声明的命令）。
 * Owner 把旧 Path 清干净（path prune-preview 看得见差在哪）之后可以关掉，从此每条 Path
 * 只冻结自己阶段的命令 —— 这是 P0-2 的目标形态，也是按命令挑 Path 的前提。
 */
export function pathUnionOn(db) {
  return metaGet(db, "path.union_commands") !== "off";
}

/** Owner：翻这个开关。写审计，因为它是「以后新批准的契约长什么样」的口径。 */
export function setPathUnion(db, on) {
  metaSet(db, "path.union_commands", on ? "on" : "off");
  logEvent(db, {
    actor: "owner",
    channel: "owner",
    action: "path.union",
    detail: on ? "on：需求验收的命令仍会冻进每条 Path" : "off：Path 只冻结自己声明的命令",
  });
  return { union: Boolean(on) };
}

/**
 * Owner 的备注：只落进事件流，不改需求 / Path / 任务 / Bug 的任何字段。
 *
 * 为什么不塞进 status 或 detail 列：备注是「人的话」，一旦写进被机器当事实读的地方，
 * 它立刻变成第二套口径（T-118 的教训）。事件不可变，谁在什么时候说了什么留得住。
 * 它不参与任何门禁判断——备注不该能放开或堵住流程。
 */
export function ownerNote(db, { target, text, actor = "owner" }) {
  const t = String(target ?? "").trim();
  const body = String(text ?? "").trim();
  if (!t) fail("INVALID_ARGUMENT", "备注要指向一条事项（需求 / Path / 任务 / Bug 的编号）");
  if (body.length < 2) fail("INVALID_ARGUMENT", "备注不能为空");
  logEvent(db, { actor, channel: "owner", action: "note", taskId: t, detail: body });
  return { target: t, text: body };
}

/** 读备注：控制台弹窗按事项取，不传 target 就给最近一批。 */
export function listNotes(db, { target = null, limit = 200 } = {}) {
  const rows = target
    ? db.prepare("SELECT at, actor, task_id, detail FROM events WHERE action='note' AND task_id=? ORDER BY id DESC").all(String(target))
    : db.prepare("SELECT at, actor, task_id, detail FROM events WHERE action='note' ORDER BY id DESC LIMIT ?").all(Number(limit) || 200);
  return rows.map((r) => ({ at: r.at, actor: r.actor, target: r.task_id, text: r.detail }));
}
