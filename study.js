'use strict';

const studyKey = 'weijin.math-practice.study.v1';
const studyLabels = { solo: '独立完成', hint: '提示后完成', tutor: 'AI 引导后完成', solution: '查看解析后完成', partial: '部分正确', wrong: '作答错误' };
const helpOrder = ['solo', 'hint', 'tutor', 'solution'];
const studyRecords = new Map();
const studyHelp = new Map();
const repairDrafts = new Map();

function mergeStudy(entries) {
  if (!Array.isArray(entries)) return;
  for (const item of entries) {
    if (!problemById.has(item?.id) && !workbookProblems.has(item?.id)) continue;
    if (!Object.hasOwn(studyLabels, item.result) || !Number.isSafeInteger(item.at) || item.at < 1
      || item.at > Date.now() + 86400000 || !Number.isSafeInteger(item.errors) || item.errors < 0) continue;
    if (studyRecords.get(item.id)?.at >= item.at) continue;
    studyRecords.set(item.id, { id: item.id, at: item.at, errors: item.errors, result: item.result });
  }
}

function markHelp(id, kind) {
  const before = studyHelp.get(id) ?? 'solo';
  if (helpOrder.indexOf(kind) <= helpOrder.indexOf(before)) return;
  studyHelp.set(id, kind);
  if (workbookProblems.has(id) && homeworkRecord(id).help !== kind) saveHomework(id, { help: kind });
}

function trackStudy(id, result, exam = false, assistance) {
  const prior = studyRecords.get(id);
  const level = exam ? 'solo' : assistance ?? studyHelp.get(id) ?? 'solo';
  const record = { id, at: Date.now(), result: result === 'correct' ? level : result,
    errors: (prior?.errors ?? 0) + Number(result === 'wrong' || result === 'partial') };
  studyRecords.set(id, record);
  const retry = document.getElementById('practice-again');
  if (retry && activeProblem?.id === id) retry.hidden = false;
  writeStorage(studyKey, [...studyRecords.values()]);
}

function displayTitle(problem) {
  if (!problem.steps) return problem.title;
  const number = problem.id.split('-').at(-1).padStart(2, '0');
  return chapterList.find(ch => ch.id === problem.chapter).title + '找错练习 ' + number;
}

function similarQuestions(problem, exclude = new Set()) {
  return problemList.filter(p => p.id !== problem.id && !exclude.has(p.id)
    && (p.skillId === problem.skillId || p.topic === problem.topic))
    .sort((a, b) => Number(solved.has(a.id)) - Number(solved.has(b.id))
      || Number(a.chapter !== problem.chapter) - Number(b.chapter !== problem.chapter)).slice(0, 2);
}

function renderStudyPlan() {
  const plan = ui['review-plan-body'];
  plan.replaceChildren();
  const now = Date.now();
  const topics = new Map();
  const queue = [];
  for (const p of [...problemList, ...workbookProblems.values()]) {
    const item = studyRecords.get(p.id);
    if (item) {
      const skill = p.skillId ?? p.workbook;
      const group = topics.get(skill) ?? { title: p.steps ? displayTitle(p) : p.topic, count: 0, solo: 0 };
      group.count++;
      if (item.result === 'solo') group.solo++;
      topics.set(skill, group);
    }
    if (!wrong.has(p.id) && (!item || item.result === 'solo')) continue;
    const delay = Math.max(0, (now - (item?.at ?? now)) / 86400000);
    const help = { wrong: 5, partial: 4, solution: 3, tutor: 2, hint: 1 };
    queue.push({ p, item, rank: (help[item?.result] ?? 5) + Math.min(6, item?.errors ?? 0) + Math.min(5, delay / 2) });
  }
  ui['review-plan'].hidden = !queue.length && !topics.size;
  const top = queue.sort((a, b) => b.rank - a.rank).slice(0, 3);
  for (const { p, item } of top) {
    const row = addText(plan, 'div', '', 'plan-line');
    addText(row, 'a', p.workbook ? p.topic + ' · ' + p.title : displayTitle(p)).href =
      p.workbook ? workbookQuestionHref(workbookGroups.get(p.workbook), p.id) : '#' + groupOf(p) + '/' + p.id;
    const label = item ? studyLabels[item.result] + ' · ' + new Date(item.at).toLocaleDateString('zh-CN') : '待重做';
    addText(row, 'span', label, 'section-stat');
  }
  const summary = [...topics.values()].sort((a, b) => b.count - a.count).slice(0, 3);
  if (summary.length) addText(plan, 'p', '最近一次独立完成的题数　' + summary.map(g => g.title + ' ' + g.solo + '/' + g.count).join('　'), 'section-stat');
}

function renderHomeworkAssessment(host, p) {
  const body = disclosure(host, '作业自评');
  const label = addText(body, 'p', studyLabels[studyRecords.get(p.id)?.result] ?? '完成作答后，核对本题各小问再记录。');
  const row = addText(body, 'div', '', 'self-grade-row');
  for (const result of ['correct', 'partial', 'wrong']) {
    const button = addText(row, 'button', resultLabels[result], 'self-grade-btn');
    button.type = 'button';
    button.onclick = () => {
      const entry = homeworkRecord(p.id);
      if (!entry.text?.trim() && !entry.hand?.photo && !entry.strokes?.length) {
        label.textContent = '请先写下或保存作答。';
        return;
      }
      trackStudy(p.id, result);
      label.textContent = '已记录 · ' + studyLabels[studyRecords.get(p.id).result];
    };
  }
}

function hintsFor(p) {
  if (!p.workbook) return p.hints;
  const [name, note] = workbookConcept(p) ?? [p.topic, '将题设中的每个限制分别代入，检查你的推导。'];
  return ['先选定一个小题，把它的已知条件和目标分别写下。', '回想「' + name + '」的适用条件。', note];
}

function presentHint(p, host, next) {
  if (mockInProgress()) return;
  const list = hintsFor(p);
  const i = host.childElementCount;
  if (i < list.length) addRich(host, 'p', list[i]);
  markHelp(p.id, 'hint');
  next.hidden = i + 1 >= list.length;
  next.textContent = '再提示一步';
}

function initHint(p) {
  const button = ui['hint-toggle'];
  const host = ui['question-hint'];
  host.hidden = true;
  host.replaceChildren();
  button.textContent = '查看提示';
  button.setAttribute('aria-expanded', 'false');
  button.onclick = () => {
    if (mockInProgress()) return;
    host.hidden = !host.hidden;
    button.textContent = host.hidden ? '查看提示' : '收起提示';
    button.setAttribute('aria-expanded', String(!host.hidden));
    if (host.hidden || host.childElementCount) return;
    const body = addText(host, 'div', '');
    const next = addText(host, 'button', '', 'text-button');
    next.onclick = () => presentHint(p, body, next);
    next.click();
  };
}

function addRepair(detail, p) {
  addRich(detail, 'p', '这处错误涉及' + p.topic + '。试着重写第 ' + (p.correct + 1) + ' 步。');
  const input = addText(detail, 'textarea', '', 'open-textarea');
  input.placeholder = '写下修改后的推导…';
  input.setAttribute('aria-label', '修正错误步骤');
  input.value = repairDrafts.get(p.id) ?? '';
  input.oninput = event => {
    event.stopPropagation();
    repairDrafts.set(p.id, input.value);
  };
  const compare = addText(detail, 'button', '对照修正方法', 'text-button');
  compare.type = 'button';
  compare.onclick = showSolution;
}

function showSolution() {
  if (mockInProgress() || activeProblem?.workbook) return;
  const details = ui.explanations.querySelector('details');
  if (!details) return;
  details.open = true;
  markHelp(activeProblem.id, 'solution');
  details.scrollIntoView({ block: 'nearest' });
}

function scoreType(p) {
  const source = p.sourceLabel ?? '';
  if (/填空|选择/.test(source) || (!/^第\d+卷/.test(source) && (p.fields || p.choices))) return ['填空或选择', 4];
  const text = p.prompt + ' ' + source;
  if (/综合|[（(]1[）)].*[（(]2[）)]|[（(]Ⅰ[）)].*[（(]Ⅱ[）)]|极值与渐近线/s.test(text)) return ['综合题', 10];
  if (/证明|求证|证[：:]|试证/.test(text)) return ['证明题', 8];
  return ['计算题', 6];
}

function referenceScore(questions, results, weighted) {
  let total = 0, points = 0;
  for (const p of questions) {
    const weight = weighted ? scoreType(p)[1] : 1;
    const answer = results.get(p.id);
    total += weight;
    if (answer === 'correct') points += weight;
    if (answer === 'partial') points += weight / 2;
  }
  return total ? Math.round(points * 100 / total) : 0;
}

function selectCatalog(target) {
  for (const page of document.querySelectorAll('#bank-view > .catalog')) page.hidden = !page.contains(target);
  for (const link of document.querySelectorAll('.study-nav a, #nav-search')) {
    if (link.hash === '#' + target.id) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function initStudy() {
  mergeStudy(readStorage(studyKey, []));
  ui['focus-mode'].onclick = () => {
    const active = ui['focus-view'].classList.toggle('quiet');
    ui['focus-mode'].setAttribute('aria-pressed', String(active));
    ui['focus-mode'].textContent = active ? '退出专注' : '专注';
  };
  document.addEventListener('keydown', event => {
    if (!activeProblem || event.defaultPrevented || event.repeat || event.isComposing
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || event.target.closest('input, textarea, select, [contenteditable], .math-keyboard, .scratchpad-shell')) return;
    if (event.key.toLowerCase() === 'f') {
      event.preventDefault();
      ui['focus-mode'].click();
    }
  });
}
