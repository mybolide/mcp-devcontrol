// devcontrol — 收件箱：表格一行一件事，动作在右边，详情弹窗里能直接定
//
// 为什么值得一条测试：早先收件箱是卡片流（每张卡自带按钮），宽度一堆、状态一多就变成
// 「一屏看三件、眼睛来回找按钮」。改成表格之后有三条约束容易在后面的改动里悄悄退化：
//   ① 行内固定四个动作位（同意/驳回、查看详情、备注），不能又长回卡片；
//   ② 「查看详情」打开的是弹窗，且弹窗里带着能定的按钮（看和定在同一个窗口完成）；
//   ③ 备注走 Owner 通道（data-note / data-save-note），且不许贴在会变成事实的字段上。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const HTML = path.join(import.meta.dirname, "..", "public", "index.html");
const src = fs.readFileSync(HTML, "utf8");
const script = src.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";

/** 收件箱那一段（从 renderInbox 到任务表）：断言只看这里，避免被别的视图的卡片撞上 */
const inbox = script.slice(script.indexOf("function renderInbox("), script.indexOf("function completionBlocks("));

test("收件箱是表格：类型 / 事项 / 要点 / 操作，四列", () => {
  assert.match(src, /<table id="inbox-table">/, "收件箱要有一张自己的表（不是卡片流）");
  const head = src.slice(src.indexOf('<table id="inbox-table">'), src.indexOf("<tbody id=\"inbox\">"));
  for (const col of ["类型", "事项", "要点", "操作"]) {
    assert.ok(head.includes(`<th>${col}</th>`), `表头缺「${col}」列`);
  }
  assert.match(src, /<tbody id="inbox">/, "行要渲染进 tbody#inbox");
  assert.equal(inbox.includes('class="card'), false, "收件箱里不该再有卡片了");
  // 列宽写在 th 上：窄屏藏表头时它会失效；colgroup 不会（会把格子压成竖条）
  assert.match(src, /#inbox-table \{ table-layout: fixed; \}/);
  assert.match(src, /#inbox-table th:nth-child\(2\) \{ width: 27%; \}/);
  assert.match(src, /#inbox-table \{ table-layout: auto; \}/, "窄屏卡片模式要关掉固定列宽");
  assert.match(src, /#inbox-table \.ops \{[^}]*justify-content: flex-end/, "动作列靠右：所有行的按钮在同一个位置");
});

test("每行固定给四个动作位：同意/驳回在左，查看详情与备注永远在最右", () => {
  assert.match(script, /function inboxItems\(s\)/, "行模型要和画法分开：表格和弹窗说同一套话");
  assert.match(script, /function inboxRow\(it\)/);
  const row = script.slice(script.indexOf("function inboxRow("), script.indexOf("function reqDetail("));
  assert.match(row, /<span class="kindtag/, "类型列用标签，不用粗体标题");
  assert.match(row, /data-item="\$\{esc\(it\.key\)\}"/, "每行都要能打开详情");
  assert.match(row, /data-note="\$\{esc\(it\.id\)\}"/, "每行都要能写备注");
  assert.match(row, /it\.view \?\? "查看详情"/, "详情按钮的文案可以按种类变（提问就叫「回答」）");
  // 同意/驳回用的是既有的 Owner 动作，走同一套 handler：不要另起一条审批路径
  for (const attr of ['data-approve="', "data-abandon=", "data-path-approve=", "data-path-revoke=", "data-decide=", "data-mem-accept=", "data-mem-drop=", "data-reopen="]) {
    assert.ok(inbox.includes(attr), `行内动作缺 ${attr.replace(/="/, "")}`);
  }
  // 单条 Path 才能「同意」直接批；多条必须点开挑（内核不替人挑）
  assert.match(inbox, /const only = cand\.length === 1 \? cand\[0\] : null/);
  assert.match(inbox, /有 \$\{cand\.length\} 条 Path 可选：点开挑一条再批准/);
});

test("查看详情 = 弹窗，而且弹窗里就能定", () => {
  assert.match(src, /<dialog class="sheet" id="item-detail">/, "缺事项详情弹窗");
  assert.match(src, /<h2 id="item-detail-title"><\/h2>/);
  assert.match(src, /<div id="item-detail-body"><\/div>/);
  assert.match(src, /<button class="btn" type="button" id="item-detail-close">关闭<\/button>/);
  assert.match(script, /function openItem\(key\)/);
  assert.match(script, /if \(!dlg\.open\) dlg\.showModal\(\)/, "要用 showModal：Esc 和焦点陷阱交给浏览器");

  // 每种事项的详情里都要带能定的按钮，而不是只读一段文字
  const detail = (name, next) => script.slice(script.indexOf(`function ${name}(`), script.indexOf(`function ${next}(`));
  assert.match(detail("reqDetail", "pathDetail"), /data-approve="\$\{r\.id\}" data-path="\$\{esc\(p\.id\)\}"/, "需求详情里要能挑 Path 批准");
  assert.match(detail("reqDetail", "pathDetail"), /批准后将重新绑定到/, "复用别家的 Path 要说清会重新绑定");
  assert.match(detail("reqDetail", "pathDetail"), /冻结命令：\$\{cmdsHuman\(p\)\}/, "批准前要露出将冻结的命令（人话版）");
  assert.match(detail("pathDetail", "questionDetail"), /data-path-approve="\$\{esc\(p\.id\)\}"/);
  assert.match(detail("pathDetail", "questionDetail"), /data-path-revoke="\$\{esc\(p\.id\)\}"/, "Path 的详情里也要能驳回（废弃这条 Path，不是作废需求）");
  assert.match(detail("questionDetail", "bugDetail"), /data-answer="\$\{esc\(q\.id\)\}" data-answer-from="item-answer"/, "提问的详情里直接就是回答框");
  assert.match(detail("bugDetail", "attentionDetail"), /data-decision="accept"/);
  assert.match(detail("attentionDetail", "memoryDetail"), /data-reopen="\$\{esc\(a\.taskId\)\}"/);
  assert.match(detail("memoryDetail", "notesBlock"), /data-mem-accept="\$\{esc\(m\.id\)\}"/);
});

test("备注：人说的话只进事件流，行内和弹窗里都能写", () => {
  // 行内备注走表单（能校验），提交到 Owner 动作 note
  const handler = script.slice(script.indexOf('document.addEventListener("click"'));
  assert.match(handler, /if \(b\.dataset\.note\) \{/, "备注按钮要有 handler");
  assert.match(handler, /owner\("note", \{ target, text: r\.values\.text \}\)/, "行内备注要真的提交到 note 动作");
  assert.match(handler, /if \(b\.dataset\.saveNote\)/, "弹窗里的备注也要能存");
  assert.match(handler, /owner\("note", \{ target: b\.dataset\.saveNote, text \}\)/, "弹窗备注同样提交到 note 动作");
  // 弹窗里既有历史也有输入框：写过的还能看见
  assert.match(script, /function notesBlock\(it\)/);
  assert.match(script, /id="item-note"/);
  assert.match(script, /class="note-line"/, "备注要贴在事项下面，一眼看得见");
});

test("弹窗里做完动作会自动收起，也不和自动刷新打架", () => {
  const fn = script.slice(script.indexOf("async function owner(action, payload)"), script.indexOf("function openSheet("));
  assert.match(fn, /if \(dlg\?\.open\) dlg\.close\(\)/, "动作成功后收起事项弹窗");
  assert.ok(fn.indexOf("dlg.close()") < fn.indexOf("await tick(true)"), "先收起再重绘：重绘时不该还有弹窗挡着");
  // 弹窗开着时不要在底下重绘（否则正看着的详情会自己消失）
  assert.match(script, /if \(!force && document\.querySelector\("dialog\[open\]"\)\) return;/);
});

test("页面是清单不是表单：「新建」收进弹窗，侧栏只留一句改动范围", () => {
  // ① 收件箱页上只留一个按钮：表单铺在页面上，人得先跨过一张表才看得到待办
  const section = src.slice(src.indexOf('<section class="view" data-view="inbox">'), src.indexOf('<section class="view" data-view="reqs"'));
  assert.match(section, /<button class="btn primary" id="new-intake"/, "收件箱页要有「提需求 / 报 Bug」按钮");
  for (const id of ["create", "kind", "title", "intake-detail", "assertion"]) {
    assert.equal(src.includes(`id="${id}"`), false, `页面上的表单字段 #${id} 应该已经收进弹窗`);
  }

  // ② 点击后是弹窗：复用 openSheet（自带校验、字数计数、Esc 关），不是自己手搓一个
  const handler = script.slice(script.indexOf('document.addEventListener("click"'));
  assert.match(handler, /if \(b\.id === "new-intake"\) \{/, "按钮要有 handler");
  const fn = handler.slice(handler.indexOf('if (b.id === "new-intake")'), handler.indexOf("data.pathApprove"));
  assert.match(fn, /await openSheet\(\{/);
  for (const name of ["kind", "title", "detail", "assertion"]) {
    assert.ok(fn.includes(`name: "${name}"`), `弹窗缺 ${name} 字段`);
  }
  assert.match(fn, /name: "title", label: "一句话说清", type: "text", minLength: 4/, "标题要挡掉「改一下」这种没法验收的写法");
  assert.match(fn, /name: "assertion", [^}]*required: false/, "报 Bug 时验收断言本来就该空着");
  // 提交复用既有的 intake 动作：需求走 acceptance，Bug 走现象/复现
  assert.match(fn, /owner\("intake", r\.values\.kind === "bug"/);
  assert.match(fn, /\{ type: "requirement", title: r\.values\.title, goal: r\.values\.detail, acceptance: \[r\.values\.assertion \|\| "npm test :: exit==0"\] \}/);

  // ③ 侧栏底部给「多大范围」，不给一串 glob：十几个 crates/xxx/** 挤在 180px 里没人读
  assert.ok(src.includes('改动范围：${scope.length ? `${scope.length} 处` : "整个仓库"}'), "侧栏要显示改动范围的规模，不是清单");
  assert.ok(src.includes('$("meta").title = scope.length ? scope.join("\\n") : "";'), "原文 glob 放进 title：想看的人悬停就有");
  const metaLine = script.slice(script.indexOf('$("meta").textContent ='), script.indexOf('$("meta").title ='));
  assert.equal(metaLine.includes("allowedPaths"), false, "侧栏文本里不许拼 Path 明细");
  assert.equal(metaLine.includes(".join("), false, "侧栏文本里不许 join 出 glob 墙");
});
