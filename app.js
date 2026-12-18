'use strict';

const { chapters: chapterList, problems: problemList } = practiceContent;
const problemById = new Map(problemList.map((problem) => [problem.id, problem]));
const ui = Object.fromEntries(Array.from(document.querySelectorAll('[id]'), (element) => [element.id, element]));

const progressKey = 'weijin.math-practice.v1';
const reviewKey = 'weijin.math-practice.review.v1';
const partialKey = 'weijin.math-practice.partial.v1';
const starKey = 'weijin.math-practice.starred.v1';
const lastRouteKey = 'weijin.math-practice.last.v1';
const mockRecordsKey = 'weijin.math-practice.mock-records.v2';
const reviewRunKey = 'weijin.math-practice.review-run.v1';
const feedbackKey = 'weijin.math-practice.model-feedback.v1';

const answerDrafts = new Map();
const maxImageBytes = 6 * 1024 * 1024;
const photoTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const sample = {
  problemId: '129',
  lines: ['tan(5x) ∼ 5x，sin(3x) ∼ 3x', '1 − cos x ∼ x/2', '∴ 原式 → 5/3 + 1/6 = 11/6'],
  transcription: [
    tex`\(\tan(5x)\sim 5x,\quad \sin(3x)\sim 3x\)`,
    tex`\(1-\cos x\sim \frac{x}{2}\)`,
    tex`因此原式趋于 \(\frac53+\frac16=\frac{11}{6}\)。`,
  ],
  result: {
    status: 'issue', line: 2,
    explanation: tex`这里少写了一次幂。\(1-\cos x\sim \frac{x^2}{2}\)，因此它与 \(\sin(3x)\) 的比值趋于 \(0\)。`,
    hint: tex`用 \(1-\cos x=2\sin^2\left(\frac{x}{2}\right)\)，重新判断分子第二项的阶。`,
  },
};

function loadIdSet(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(saved)) return new Set(saved.filter((id) => problemById.has(id)));
  } catch { /* Works without persistent storage. */ }
  return new Set();
}

function saveIdSet(key, set) {
  try { localStorage.setItem(key, JSON.stringify([...set])); } catch { /* Optional persistence. */ }
}

const mockScoresKey = 'weijin.math-practice.mock-scores.v1';
let mockScores = {};
try { mockScores = JSON.parse(localStorage.getItem(mockScoresKey) ?? '{}') || {}; } catch { mockScores = {}; }
function readStorage(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; }
  catch { return fallback; }
}

function writeStorage(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}

// Build 21 exam papers automatically from sourceLabel ("第XX卷　... · ...")
function buildExamPapers() {
  const map = new Map();
  for (const p of problemList) {
    const label = String(p.sourceLabel ?? '');
    const m = /^(第(\d+)卷)[\s　]+([^·]+)/.exec(label);
    if (!m) continue;
    const vol = Number(m[2]);
    const id = `vol-${vol}`;
    if (!map.has(id)) {
      map.set(id, { id, volume: vol, volLabel: m[1], name: m[3].trim(), fullTitle: `${m[1]} · ${m[3].trim()}`, questions: [] });
    }
    map.get(id).questions.push(p);
  }
  for (const paper of map.values()) {
    paper.questions.sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999));
  }
  return [...map.values()].sort((a, b) => a.volume - b.volume);
}

const examPapers = buildExamPapers();
const paperById = new Map(examPapers.map((paper) => [paper.id, paper]));
let showAllPapers = false;

let solved = loadIdSet(progressKey);
let wrong = loadIdSet(reviewKey);
let partial = loadIdSet(partialKey);
let starred = loadIdSet(starKey);
for (const id of partial) if (!wrong.has(id)) partial.delete(id);
for (const id of wrong) solved.delete(id);

let activeProblem;
let activeRoute;
let activePhoto;
let activeRequest;
let liveGrading = false;
let lastFocusedInput = null;
let resetConfirmArmed = false;

// Quiz / Mock Exam state
const QUIZ_SIZE = 15;
const MOCK_DURATION_SEC = 120 * 60;
const maxOpenAnswer = 2400;
const maxFinishedMocks = 20;
const resultTypes = new Set(['correct', 'partial', 'wrong', 'review', 'self', 'blank']);
const verdictStates = { correct: 'correct', partial: 'partial', incorrect: 'wrong', ungraded: 'review' };
const resultLabels = { correct: '正确', partial: '部分正确', wrong: '错误', review: '待复核', self: '待自评', blank: '未作答' };
const feedbackTypes = new Set(['issue', 'sound', 'uncertain', 'incomplete']);
const padSubmissions = new Map();
const answerRevisions = new Map();
let quizState = null;
let reviewRun = normalizeReview(readStorage(reviewRunKey, null));
let mockRecords = mapMockRecords(readStorage(mockRecordsKey, []));
let feedbackRecords = normalizeFeedback(readStorage(feedbackKey, []));
let savingFailed = false;
mockScores = normalizeLegacyScores(mockScores);

function inGroup(group) {
  return problemList.filter((problem) => group === 'spot' ? problem.steps : problem.chapter === group && !problem.steps);
}

const groupOf = (problem) => problem.steps ? 'spot' : problem.chapter;

function normalizeLegacyScores(records) {
  if (!records || typeof records !== 'object') return {};
  return Object.fromEntries(Object.entries(records).filter(([id, value]) =>
    (id === 'smart' || paperById.has(id)) && Number.isFinite(value?.score) && value.score >= 0 && value.score <= 100)
    .map(([id, value]) => [id, { score: Math.round(value.score) }]));
}

function normalizeGrade(problemId, record, keepToken = true) {
  if (!record || !feedbackTypes.has(record.status)) return null;
  const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
  const points = problemById.get(problemId)?.rubric?.points ?? [];
  const criteria = Array.isArray(record.criteria) ? points.flatMap(([id]) => {
    const step = record.criteria.find((entry) => entry?.id === id);
    return step && ['met', 'missing', 'uncertain'].includes(step.status)
      ? [{ id, status: step.status, comment: text(step.comment, 240) }] : [];
  }) : [];
  return {
    status: record.status, verdict: Object.hasOwn(verdictStates, record.verdict) ? record.verdict : 'ungraded',
    askToken: keepToken && typeof record.askToken === 'string' && record.askToken.length <= 24000 ? record.askToken : undefined,
    line: Number.isInteger(record.line) && record.line >= 1 && record.line <= 70 ? record.line : null,
    quote: text(record.quote, 500), explanation: text(record.explanation, 950), hint: text(record.hint, 420), criteria,
  };
}

function normalizeFeedback(records) {
  if (!Array.isArray(records)) return [];
  return records.filter((record) => record && problemById.has(record.problemId)
    && feedbackTypes.has(record.status) && ['photo', 'text', 'pad'].includes(record.channel)
    && typeof record.id === 'string' && /^[a-z0-9-]{1,80}$/.test(record.id) && Number.isFinite(record.at))
    .sort((a, b) => b.at - a.at).slice(0, 100).map((record) => ({
      id: record.id, problemId: record.problemId, channel: record.channel, at: record.at,
      ...normalizeGrade(record.problemId, record, false),
    }));
}

function normalizeReview(record) {
  if (typeof record?.topic !== 'string' || !Array.isArray(record.ids)) return null;
  const ids = [...new Set(record.ids)].filter((id) => {
    const p = problemById.get(id);
    return p && p.chapter === record.chapter && (p.topic === record.topic || p.skillId === record.skillId && record.skillId);
  });
  return ids.length ? { topic: record.topic, chapter: record.chapter, skillId: record.skillId, ids } : null;
}

function mapMockRecords(records) {
  const out = new Map();
  if (!Array.isArray(records)) return out;
  for (const item of records.slice(0, 100)) {
    if (!item || typeof item.id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(item.id)
      || !Number.isFinite(item.startedAt) || item.startedAt <= 0 || item.startedAt > 8640000000000000) continue;
    if (item.paperId !== 'smart' && !paperById.has(item.paperId)) continue;
    const ids = Array.isArray(item.ids) ? [...new Set(item.ids)] : [];
    const paper = paperById.get(item.paperId);
    if (paper ? (ids.length !== paper.questions.length || !paper.questions.every((q) => ids.includes(q.id)))
      : (ids.length !== QUIZ_SIZE || !ids.every((id) => problemById.has(id) && !problemById.get(id).steps))) continue;
    const validEntries = (value) => Array.isArray(value)
      ? value.filter((entry) => Array.isArray(entry) && ids.includes(entry[0])) : [];
    const finished = item.finished === true;
    out.set(item.id, {
      id: item.id, paperId: item.paperId, ids, startedAt: item.startedAt,
      index: Number.isInteger(item.index) && item.index >= 0 && item.index < ids.length ? item.index : 0,
      countdown: item.countdown !== false, finished, weighted: item.weighted === true,
      submittedAt: finished && Number.isFinite(item.submittedAt) ? item.submittedAt : 0,
      reason: item.reason === 'timeout' ? 'timeout' : 'manual',
      elapsed: Number.isFinite(item.elapsed) ? Math.min(MOCK_DURATION_SEC, Math.max(0, item.elapsed)) : 0,
      answers: validEntries(item.answers).filter((entry) => Array.isArray(entry[1]))
        .map(([id, values]) => [id, values.slice(0, 16).map((value) => typeof value === 'string' ? value.slice(0, maxOpenAnswer) : null)]),
      handwriting: [...new Map(validEntries(item.handwriting).flatMap(([id, hand]) => {
        if (hand?.state === 'sealed' && typeof hand.receipt === 'string' && hand.receipt.length <= 64000) {
          return [[id, { state: 'sealed', receipt: hand.receipt }]];
        }
        if (!hand || !['pending', 'ready', 'failed'].includes(hand.state)) return [];
        const grade = normalizeGrade(id, hand.grade);
        return [[id, { state: grade ? 'ready' : hand.state === 'pending' ? 'pending' : 'failed', grade }]];
      }))],
      textSelected: Array.isArray(item.textSelected) ? [...new Set(item.textSelected.filter((id) => ids.includes(id)))] : [],
      results: finished ? validEntries(item.results).filter((entry) => resultTypes.has(entry[1])) : [],
      flagged: Array.isArray(item.flagged) ? item.flagged.filter((id) => ids.includes(id)) : [],
    });
  }
  return out;
}

function latestMock(paperId, unfinished = false) {
  return [...mockRecords.values()].filter((record) => record.paperId === paperId && (!unfinished || !record.finished))
    .sort((a, b) => b.startedAt - a.startedAt)[0];
}

function retainMockRecords() {
  const records = [...mockRecords.values()].sort((a, b) => b.startedAt - a.startedAt);
  const active = new Map();
  for (const record of records) if (!record.finished && !active.has(record.paperId)) active.set(record.paperId, record);
  const finished = records.filter((record) => record.finished).slice(0, maxFinishedMocks);
  const kept = [...active.values(), ...finished];
  mockRecords = new Map(kept.map((record) => [record.id, record]));
  return kept;
}

function saveMockAttempt(session = quizState) {
  if (session?.mode !== 'mock') return;
  const { id, paperId, questions, index, startedAt, countdown, answers, results, flagged, finished, elapsed, submittedAt, reason, handwriting, textSelected } = session;
  mockRecords.set(id, { id, paperId, weighted: session.weighted, ids: questions.map((q) => q.id), index, startedAt, countdown,
    handwriting: [...handwriting], textSelected: [...textSelected],
    answers: [...answers], results: [...results], flagged: [...flagged], finished, elapsed, submittedAt, reason });
  persistMockRecords();
}

function persistMockRecords() {
  if (!writeStorage(mockRecordsKey, retainMockRecords())) {
    savingFailed = true;
    ui['mock-storage-status'].hidden = !activeRoute?.isMock;
  }
}

function mockHref(record, position = record.finished ? 'result' : record.index) {
  return '#mock/' + record.paperId + '/' + position + '/' + record.id;
}

function mockTitle(paperId) {
  return paperById.get(paperId)?.fullTitle ?? '仿真组卷模考（15题）';
}

function startReview(problems) {
  const [first] = problems;
  if (!first) return;
  reviewRun = { topic: first.steps ? '找错练习' : first.topic, skillId: first.skillId, chapter: first.chapter, ids: problems.map((p) => p.id) };
  writeStorage(reviewRunKey, reviewRun);
  location.hash = '#review/0';
}

function readRoute() {
  const hash = location.hash.slice(1);
  if (hash.startsWith('homework/')) return workbookRoute(hash);
  if (hash === 'quiz' || hash.startsWith('quiz/')) {
    if (!quizState || quizState.mode !== 'quiz') startQuizSession(false);
    const idx = Number(hash.split('/')[1]);
    if (Number.isInteger(idx) && idx >= 0 && idx < quizState.questions.length) quizState.index = idx;
    const { questions, index } = quizState;
    return { group: 'quiz', chapter: { id: 'quiz', title: '随机速测' }, index, questions, problem: questions[index], isQuiz: true, isMock: false };
  }
  if (hash === 'mock' || hash.startsWith('mock/')) {
    const parts = hash.split('/');
    const paperKey = parts[1] || 'smart';
    if (paperKey !== 'smart' && !paperById.has(paperKey)) return null;
    const record = parts[3] ? mockRecords.get(parts[3]) : latestMock(paperKey);
    if (parts[3] && record?.paperId !== paperKey) return null;
    if (record && quizState?.id !== record.id) loadMockSession(record);
    else if (!record) createMockSession(paperKey);
    const idx = Number(parts[2]);
    if (Number.isInteger(idx) && idx >= 0 && idx < quizState.questions.length) quizState.index = idx;
    const { questions, index, title } = quizState;
    return { group: 'mock', chapter: { id: 'mock', title }, index, questions, problem: questions[index],
      isQuiz: true, isMock: true, showSummary: quizState.finished && (parts[2] === 'result' || !parts[3]) };
  }
  if (hash.startsWith('review/') && reviewRun) {
    const questions = reviewRun.ids.map((id) => problemById.get(id));
    const position = hash.split('/')[1];
    const index = Math.min(questions.length - 1, Math.max(0, Number.parseInt(position, 10) || 0));
    return { group: 'review', chapter: { id: 'review', title: reviewRun.topic }, index, questions,
      problem: questions[index], isReview: true, showSummary: position === 'done' };
  }
  const [group, id] = hash.split('/');
  const chapter = chapterList.find((item) => item.id === group);
  if (!chapter && group !== 'spot') return null;
  const questions = inGroup(group);
  if (!questions.length) return null;
  const index = Math.max(questions.findIndex((item) => item.id === id), 0);
  return { group, chapter, index, questions, problem: questions[index], isQuiz: false, isMock: false };
}

function addText(parent, tag, text, className) {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  parent.append(element);
  return element;
}

function addFormula(parent, source, display = false) {
  source = source.replace(/\\?\t(?=an\b|ext\b|o\b|heta\b|imes\b)/g, '\\t').replace(/\\?\f(?=rac\b)/g, '\\f');
  const element = addText(parent, 'span', '', display ? 'formula-display' : 'formula-inline');
  if (window.katex) {
    try {
      window.katex.render(source, element, {
        displayMode: display, output: 'htmlAndMathml', trust: false, strict: 'error', maxExpand: 250, maxSize: 16,
      });
      return;
    } catch { /* Preserve an unsupported transcription as plain text. */ }
  }
  element.textContent = source;
  element.classList.add('tex-fallback');
}

function writeRich(target, value) {
  const source = String(value ?? '');
  const patterns = /\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$|\$([^$\r\n]+)\$/g;
  let offset = 0;
  target.replaceChildren();
  for (const match of source.matchAll(patterns)) {
    target.append(source.slice(offset, match.index));
    addFormula(target, match[1] ?? match[2] ?? match[3] ?? match[4], match[2] !== undefined || match[3] !== undefined);
    offset = match.index + match[0].length;
  }
  target.append(source.slice(offset));
}

function addRich(parent, tag, value, className) {
  const target = addText(parent, tag, '', className);
  writeRich(target, value);
  return target;
}

function showProgress() {
  const total = problemList.length;
  const pct = total ? Math.round((solved.size / total) * 100) : 0;
  ui['progress-count'].textContent = `已完成 ${solved.size} / ${total} 题 (${pct}%)`;
  if (ui['overall-stat']) {
    const parts = [`共 ${total} 题`, `已做对 ${solved.size}`];
    if (wrong.size) parts.push(`待重做 ${wrong.size}`);
    if (starred.size) parts.push(`已收藏 ${starred.size}`);
    ui['overall-stat'].textContent = parts.join(' · ');
  }
  updateHeroActions();
  renderReviewGroups();
  renderStudyPlan();
}

function updateHeroActions() {
  const startBtn = ui['start-practice'];
  if (startBtn) {
    let lastHash = '';
    try { lastHash = localStorage.getItem(lastRouteKey) || ''; } catch { /* ignore */ }
    if (lastHash && lastHash.startsWith('#') && lastHash !== '#bank' && !lastHash.startsWith('#quiz')) {
      const [g, id] = lastHash.slice(1).split('/');
      if (problemById.has(id) && (g === 'spot' || chapterList.some((c) => c.id === g))) {
        startBtn.href = lastHash;
        startBtn.textContent = '继续练习';
      }
    } else {
      const firstUnsolved = problemList.find((p) => !solved.has(p.id)) ?? problemList[0];
      if (firstUnsolved) {
        startBtn.href = `#${groupOf(firstUnsolved)}/${firstUnsolved.id}`;
        startBtn.textContent = solved.size > 0 ? '继续练习' : '开始练习';
      }
    }
  }
  const wrongBtn = ui['jump-wrong'];
  if (wrongBtn) {
    if (wrong.size > 0) {
      const firstWrong = problemById.get([...wrong][0]);
      if (firstWrong) {
        wrongBtn.href = `#${groupOf(firstWrong)}/${firstWrong.id}`;
        wrongBtn.textContent = `重做错题（${wrong.size}）`;
        wrongBtn.hidden = false;
      } else wrongBtn.hidden = true;
    } else wrongBtn.hidden = true;
  }
  const smart = ui['start-smart-mock'];
  if (smart) smart.textContent = latestMock('smart', true) ? '继续仿真组卷模考' : '仿真组卷模考（15题）';
}

function renderBank() {
  ui.chapters.replaceChildren();
  chapterList.forEach((chapter) => {
    const questions = inGroup(chapter.id);
    if (!questions.length) return;
    const doneCount = questions.filter((q) => solved.has(q.id)).length;
    const wrongCount = questions.filter((q) => wrong.has(q.id)).length;
    const pct = Math.round((doneCount / questions.length) * 100);
    const firstTarget = questions.find((q) => !solved.has(q.id)) ?? questions[0];

    const link = addText(ui.chapters, 'a', '', 'chapter-entry');
    link.href = `#${chapter.id}/${firstTarget.id}`;
    addText(link, 'h3', chapter.title);
    addText(link, 'p', chapter.description);

    const barWrap = addText(link, 'div', '', 'chapter-progress');
    const bar = addText(barWrap, 'div', '', 'chapter-progress-bar');
    bar.style.width = `${pct}%`;

    const footer = addText(link, 'div', '', 'chapter-footer');
    addText(footer, 'span', `练习 ${questions.length} 题`, 'chapter-cta');
    if (wrongCount > 0) addText(footer, 'span', `已对 ${doneCount} · 错 ${wrongCount}`, 'chapter-wrong-pill');
    else addText(footer, 'span', `已对 ${doneCount} / ${questions.length}`, 'chapter-done');
  });

  const spotQuestions = inGroup('spot');
  const spotDone = spotQuestions.filter((q) => solved.has(q.id)).length;
  ui['spot-done'].textContent = '已对 ' + spotDone + ' / ' + spotQuestions.length;
  const spotList = ui['spot-list'];
  spotList.replaceChildren();
  for (const chapter of chapterList) {
    const questions = spotQuestions.filter(p => p.chapter === chapter.id);
    if (!questions.length) continue;
    const section = addText(spotList, 'section', '', 'spot-row');
    addText(section, 'h3', chapter.title);
    const links = addText(section, 'div', '', 'quiz-pills');
    for (const p of questions) {
      const state = solved.has(p.id) ? 'correct' : wrong.has(p.id) ? 'wrong' : '';
      const link = addText(links, 'a', p.id.split('-').at(-1).padStart(2,'0'), 'quiz-pill ' + state);
      link.href = '#spot/' + p.id;
      link.setAttribute('aria-label', displayTitle(p) + (resultLabels[state] ?? ''));
    }
  }
  renderPaperGrid();
  renderMockHistory();
  renderRubricQuestions();
  showProgress();
}

function renderRubricQuestions() {
  const list = ui['rubric-questions'];
  list.replaceChildren();
  for (const p of problemList.filter((question) => question.rubric)) {
    const row = addText(list, 'li', '');
    addText(row, 'a', p.title).href = '#' + groupOf(p) + '/' + p.id;
  }
}

function reviewGroups() {
  const groups = new Map();
  for (const id of wrong) {
    const p = problemById.get(id);
    if (!p) continue;
    const key = p.chapter + '\n' + p.skillId + (p.steps ? '/spot' : '');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return [...groups.values()].sort((a, b) => b.length - a.length || a[0].topic.localeCompare(b[0].topic, 'zh-CN'));
}

function renderReviewGroups() {
  const container = ui['review-groups'];
  container.replaceChildren();
  const groups = reviewGroups();
  if (!groups.length) {
    addText(container, 'p', '待重做的题目会在这里按知识点归组。');
    return;
  }
  const list = addText(container, 'ul', '', 'study-links');
  for (const questions of groups) {
    const row = addText(list, 'li', '');
    const button = addText(row, 'button', (questions[0].steps ? displayTitle(questions[0]) : questions[0].topic) + ' · ' + questions.length + ' 题', 'text-button');
    button.type = 'button';
    button.addEventListener('click', () => startReview(questions));
  }
}

function reviewAlternatives() {
  const handled = new Set(reviewRun.ids);
  return similarQuestions(problemById.get(reviewRun.ids[0]), handled);
}

function renderReviewSummary() {
  const box = ui['review-summary'];
  box.replaceChildren();
  addText(box, 'h2', reviewRun.topic + ' · 复练结果');
  const left = reviewRun.ids.filter((id) => wrong.has(id)).length;
  addText(box, 'p', '本组共 ' + reviewRun.ids.length + ' 题，仍待重做 ' + left + ' 题。');
  const similar = reviewAlternatives();
  if (similar.length) {
    addText(box, 'h3', '练一道同类题');
    const list = addText(box, 'ul', '', 'study-links');
    for (const p of similar) {
      const link = addText(addText(list, 'li', ''), 'a', p.steps ? displayTitle(p) : p.title + ' · ' + p.topic);
      link.href = '#' + groupOf(p) + '/' + p.id;
    }
  } else addText(box, 'p', '当前题库暂无其他同类题。');
  const actions = addText(box, 'div', '', 'quiz-summary-actions');
  if (left) addText(actions, 'a', '重做本组', 'button button-outline').href = '#review/0';
  addText(actions, 'a', '返回题库', 'button button-primary').href = '#bank';
  ui['problem-panel'].hidden = true;
  ui['problem-resources'].hidden = true;
  ui['step-navigation'].hidden = true;
  box.hidden = false;
}

function mockScore(record) {
  return referenceScore(record.ids.map(id => problemById.get(id)), new Map(record.results), record.weighted);
}

function recordProblemResult(problemId, result, exam = false, level) {
  if (!['correct', 'partial', 'wrong'].includes(result)) return false;
  if (exam !== null) trackStudy(problemId, result, exam, level);
  if (result === 'correct') { solved.add(problemId); wrong.delete(problemId); }
  else { solved.delete(problemId); wrong.add(problemId); }
  if (result === 'partial') partial.add(problemId);
  else partial.delete(problemId);
  return true;
}

function saveProblemResults() {
  saveIdSet(progressKey, solved);
  saveIdSet(reviewKey, wrong);
  saveIdSet(partialKey, partial);
  showProgress();
}

function renderMockHistory() {
  const container = ui['mock-history'];
  container.replaceChildren();
  const records = [...mockRecords.values()].sort((a, b) => b.startedAt - a.startedAt);
  if (!records.length) {
    addText(container, 'p', '从题库开始整卷或仿真组卷模考，记录会保存在这里。');
    return;
  }
  const list = addText(container, 'ul', '', 'study-links mock-history-list');
  for (const record of records) {
    const row = addText(list, 'li', '');
    const state = record.finished ? '参考 ' + mockScore(record) + ' 分' : '继续作答';
    addText(row, 'a', mockTitle(record.paperId)).href = mockHref(record);
    addText(row, 'span', new Date(record.startedAt).toLocaleString('zh-CN') + ' · ' + state, 'problem-source');
  }
}

function renderPaperGrid() {
  const grid = ui['paper-grid'];
  if (!grid) return;
  grid.replaceChildren();
  const totalPaperQuestions = examPapers.reduce((acc, p) => acc + p.questions.length, 0);
  if (ui['mock-stat']) {
    const completedPapers = [...mockRecords.values()].filter((record) => record.finished).map((record) => record.paperId);
    const takenCount = new Set([...Object.keys(mockScores), ...completedPapers].filter((k) => k.startsWith('vol-'))).size;
    ui['mock-stat'].textContent = `共 ${examPapers.length} 套 · ${totalPaperQuestions} 道真题${takenCount ? ` · 已模考 ${takenCount} 套` : ''}`;
  }
  const visible = showAllPapers ? examPapers : examPapers.slice(0, 6);
  for (const paper of visible) {
    const card = addText(grid, 'a', '', 'paper-card');
    const latest = latestMock(paper.id, true) ?? latestMock(paper.id);
    card.href = latest ? mockHref(latest) : `#mock/${paper.id}/0`;
    const top = addText(card, 'div', '', 'paper-top');
    addText(top, 'span', paper.volLabel, 'paper-vol');
    const scores = [...mockRecords.values()].filter((record) => record.finished && record.paperId === paper.id).map(mockScore);
    if (Number.isFinite(mockScores[paper.id]?.score)) scores.push(mockScores[paper.id].score);
    if (scores.length) addText(top, 'span', `最佳参考 ${Math.max(...scores)} 分`, 'paper-score');
    addText(card, 'div', paper.name, 'paper-title');
    const done = paper.questions.filter((q) => solved.has(q.id)).length;
    const meta = addText(card, 'div', '', 'paper-meta');
    addText(meta, 'span', `${paper.questions.length} 题 · 已对 ${done}`);
    addText(meta, 'span', latest ? (latest.finished ? '查看上次成绩' : '继续模考') : '开始模考', 'paper-cta');
  }
  if (ui['toggle-all-papers']) {
    ui['toggle-all-papers'].hidden = examPapers.length <= 6;
    ui['toggle-all-papers'].textContent = showAllPapers ? '收起部分真题' : `展开全部 ${examPapers.length} 套`;
  }
}

const pageSize = 24;
let visibleResults = pageSize;
const selectedChapter = () => ui['filter-chapter'].value;

function addFilterOption(select, value, label = value) {
  const option = addText(select, 'option', label);
  option.value = value;
}

function updateTopicOptions() {
  const select = ui['filter-topic'];
  const previous = select.value;
  select.replaceChildren();
  addFilterOption(select, '', '全部知识点');
  const pool = selectedChapter() ? inGroup(selectedChapter()) : problemList;
  const topics = [...new Set(pool.filter(p => !p.steps).map((problem) => problem.topic))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  for (const topic of topics) addFilterOption(select, topic);
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
}

function normalizeSearch(text) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function renderQuestionResults() {
  const group = selectedChapter();
  const topic = ui['filter-topic'].value;
  const status = ui['filter-status'].value;
  const difficulty = ui['filter-difficulty']?.value ?? '';
  const query = normalizeSearch(ui['filter-query'].value);
  const pool = group ? inGroup(group) : problemList;
  const results = pool.filter((problem) => {
    if (topic && (problem.steps || problem.topic !== topic)) return false;
    if (difficulty && problem.difficulty !== difficulty) return false;
    if (status === 'wrong' && !wrong.has(problem.id)) return false;
    if (status === 'solved' && !solved.has(problem.id)) return false;
    if (status === 'unsolved' && solved.has(problem.id)) return false;
    if (status === 'starred' && !starred.has(problem.id)) return false;
    const searchable = [problem.id, displayTitle(problem), problem.steps ? '' : problem.topic, problem.difficulty, problem.prompt, problem.formula, problem.sourceLabel].join(' ');
    return !query || normalizeSearch(searchable).includes(query);
  });
  ui['filter-summary'].textContent = results.length
    ? `找到 ${results.length} 题 · 待重做 ${wrong.size} 题 · 已收藏 ${starred.size} 题`
    : (status === 'wrong' ? '当前筛选条件下没有待重做的题目。' : (status === 'starred' ? '当前还没有收藏的题目。' : '没有符合条件的题目。'));
  const list = ui['question-results'];
  const remaining = results.length - visibleResults;
  ui['more-results'].hidden = remaining <= 0;
  if (remaining > 0) ui['more-results'].textContent = `显示更多题目（剩余 ${remaining} 题）`;
  if (ui['collapse-results']) ui['collapse-results'].hidden = visibleResults <= pageSize;
  list.replaceChildren();
  for (const problem of results.slice(0, visibleResults)) {
    const row = addText(list, 'li', '');
    const link = addText(row, 'a', '', 'question-result');
    link.href = '#' + groupOf(problem) + '/' + problem.id;
    addText(link, 'strong', displayTitle(problem));
    const metaParts = [problem.steps ? '找出第一处错误' : problem.sourceLabel ?? ('题号 ' + problem.id + ' · ' + problem.topic)];
    if (problem.difficulty) metaParts.push(problem.difficulty);
    addText(link, 'span', metaParts.join(' · '), 'question-origin');
    if (partial.has(problem.id)) addText(link, 'span', '部分正确', 'review-status is-partial');
    else if (wrong.has(problem.id)) addText(link, 'span', '待重做', 'review-status is-wrong');
    else if (solved.has(problem.id)) addText(link, 'span', studyLabels[studyRecords.get(problem.id)?.result] ?? '已做对', 'review-status is-solved');
    else if (starred.has(problem.id)) addText(link, 'span', '★ 收藏', 'review-status is-starred');
  }
}

function initQuestionFilters() {
  for (const chapter of chapterList) addFilterOption(ui['filter-chapter'], chapter.id, chapter.title);
  addFilterOption(ui['filter-chapter'], 'spot', '找错练习');
  updateTopicOptions();
  for (const id of ['filter-chapter', 'filter-topic', 'filter-status', 'filter-difficulty', 'filter-query']) {
    if (!ui[id]) continue;
    ui[id].addEventListener(id === 'filter-query' ? 'input' : 'change', () => {
      if (id === 'filter-chapter') updateTopicOptions();
      visibleResults = pageSize;
      renderQuestionResults();
    });
  }
  ui['more-results'].onclick = () => { visibleResults += pageSize; renderQuestionResults(); };
  if (ui['collapse-results']) {
    ui['collapse-results'].onclick = () => {
      visibleResults = pageSize;
      renderQuestionResults();
      document.getElementById('all-questions-title')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  }
}

// Quiz Mode
function pickQuizQuestions(count = QUIZ_SIZE) {
  const unsolvedPool = problemList.filter((p) => !solved.has(p.id));
  const solvedPool = problemList.filter((p) => solved.has(p.id));
  const shuffle = (arr) => {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  return [...shuffle(unsolvedPool), ...shuffle(solvedPool)].slice(0, Math.min(count, problemList.length));
}

function formatDuration(seconds) {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function stopQuizTimer() {
  if (quizState?.timerId) { clearInterval(quizState.timerId); quizState.timerId = null; }
}

function pickSmartMockQuestions() {
  const realPool = problemList.filter((p) => !p.steps);
  const shuffle = (arr) => {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  // Prioritize recent 3 years' papers (第19-27卷, 2022-2025) while allowing full 21-paper variety
  const isRecent = (p) => /^第(19|20|21|22|23|24|25|26|27)卷/.test(p.sourceLabel || '');
  const isBlank = (p) => /填空/.test(p.sourceLabel || '') || !p.open;
  const isProof = (p) => p.open && (/证明|不等式|中值|存在|可加|Jensen|梯形|一致连续/.test(`${p.title} ${p.sourceLabel || ''}`) || p.difficulty === '压轴');

  const picked = [];
  const used = new Set();
  const take = (pred, count) => {
    const recentMatch = shuffle(realPool.filter((p) => !used.has(p.id) && isRecent(p) && pred(p)));
    const otherMatch = shuffle(realPool.filter((p) => !used.has(p.id) && !isRecent(p) && pred(p)));
    for (const q of [...recentMatch, ...otherMatch]) {
      if (count <= 0) break;
      picked.push(q);
      used.add(q.id);
      count--;
    }
  };

  // Blueprint mirroring recent 3 years' final exams (15 questions, 2 hours):
  // 1. 一、填空 / 客观题 (7): limits(2), continuity(1), derivatives(2), integrals(1), applications/ode(1)
  take((p) => !p.open && p.chapter === 'limits', 2);
  take((p) => !p.open && p.chapter === 'continuity', 1);
  take((p) => !p.open && p.chapter === 'derivatives', 2);
  take((p) => !p.open && p.chapter === 'integrals', 1);
  take((p) => isBlank(p) && (p.chapter === 'applications' || p.chapter === 'ode'), 1);

  // 2. 二、计算大题 (4): limits(1), derivatives/函数性态(1), integrals(2)
  take((p) => p.chapter === 'limits' && !/填空/.test(p.sourceLabel || ''), 1);
  take((p) => p.open && p.chapter === 'derivatives' && !isProof(p), 1);
  take((p) => p.chapter === 'integrals' && !/填空/.test(p.sourceLabel || ''), 2);

  // 3. 三、几何应用与微分方程大题 (2): applications(1) + ode(1)
  take((p) => p.chapter === 'applications' && !/填空/.test(p.sourceLabel || ''), 1);
  take((p) => p.open && p.chapter === 'ode', 1);

  // 4. 四、综合证明与压轴不等式 (2)
  take((p) => isProof(p), 2);

  // Fill any remaining slots up to 15
  if (picked.length < QUIZ_SIZE) {
    take(() => true, QUIZ_SIZE - picked.length);
  }
  return picked.slice(0, QUIZ_SIZE);
}

function updateTimerDisplay() {
  if (!quizState || !ui['quiz-timer']) return;
  if (quizState.mode === 'mock' && quizState.countdown) {
    const remain = Math.max(0, MOCK_DURATION_SEC - quizState.elapsed);
    ui['quiz-timer'].textContent = `倒计时 ${formatDuration(remain)}`;
  } else {
    ui['quiz-timer'].textContent = `用时 ${formatDuration(quizState.elapsed)}`;
  }
}

function startSessionTimer() {
  stopQuizTimer();
  quizState.timerId = setInterval(() => {
    if (!quizState || quizState.finished) return;
    quizState.elapsed = Math.max(0, Math.floor((Date.now() - quizState.startedAt) / 1000));
    if (quizState.mode === 'mock' && quizState.elapsed >= MOCK_DURATION_SEC) {
      finalizeMock('timeout');
      location.hash = mockHref(quizState, 'result');
    }
    updateTimerDisplay();
  }, 1000);
  updateTimerDisplay();
}

function startQuizSession(pushHash = true) {
  stopQuizTimer();
  quizState = {
    mode: 'quiz', paperId: 'quiz', title: '随机速测',
    questions: pickQuizQuestions(QUIZ_SIZE), index: 0,
    results: new Map(), answers: new Map(), flagged: new Set(),
    startedAt: Date.now(), elapsed: 0, finished: false, countdown: false, timerId: null,
  };
  startSessionTimer();
  if (pushHash) {
    if (location.hash === '#quiz/0') navigate(true);
    else location.hash = '#quiz/0';
  }
}

function createMockSession(paperKey) {
  stopQuizTimer();
  const paper = paperKey === 'smart' ? null : paperById.get(paperKey);
  const questions = paper ? [...paper.questions] : pickSmartMockQuestions();
  quizState = {
    id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 11),
    mode: 'mock', weighted: true, paperId: paperKey, title: mockTitle(paperKey),
    questions, index: 0,
    results: new Map(), answers: new Map(), flagged: new Set(), handwriting: new Map(), textSelected: new Set(),
    startedAt: Date.now(), elapsed: 0, finished: false, countdown: true, timerId: null,
  };
  saveMockAttempt();
}

function loadMockSession(record) {
  stopQuizTimer();
  quizState = { ...record, mode: 'mock', title: mockTitle(record.paperId), timerId: null,
    questions: record.ids.map((id) => problemById.get(id)), answers: new Map(record.answers),
    results: new Map(record.results), flagged: new Set(record.flagged),
    handwriting: new Map(record.handwriting), textSelected: new Set(record.textSelected) };
}

function startMockSession(paperKey = 'smart') {
  const active = latestMock(paperKey, true);
  if (active) {
    location.hash = mockHref(active);
    return;
  }
  createMockSession(paperKey);
  location.hash = mockHref(quizState);
}

function gradeMockQuestion(problem, values, hand, useText) {
  if (hand && !useText) {
    if (hand.state === 'pending' || hand.state === 'sealed') return 'review';
    if (hand.state === 'ready') {
      if (problem.open || problem.steps) return 'self';
      return verdictStates[hand.grade.verdict] ?? 'review';
    }
    if (!hasFilledAnswer(values)) return 'review';
  }
  if (!hasFilledAnswer(values)) return 'blank';
  if (problem.open) return 'self';
  return evaluateValues(problem, values).correct ? 'correct' : 'wrong';
}

function finalizeMock(reason) {
  if (quizState?.mode !== 'mock' || quizState.finished) return;
  const elapsed = Math.max(0, Math.floor((Date.now() - quizState.startedAt) / 1000));
  quizState.finished = true;
  quizState.reason = elapsed >= MOCK_DURATION_SEC ? 'timeout' : reason;
  quizState.elapsed = Math.min(MOCK_DURATION_SEC, elapsed);
  quizState.submittedAt = quizState.reason === 'timeout' ? quizState.startedAt + MOCK_DURATION_SEC * 1000 : Date.now();
  stopQuizTimer();
  for (const q of quizState.questions) {
    const result = gradeMockQuestion(q, quizState.answers.get(q.id), quizState.handwriting.get(q.id), quizState.textSelected.has(q.id));
    quizState.results.set(q.id, result);
    recordProblemResult(q.id, result, true);
  }
  saveProblemResults();
  saveMockAttempt();
  syncExam(quizState);
}

function finishCurrentQuiz() {
  if (!quizState) return;
  if (quizState.mode !== 'mock') { renderQuizSummary(); return; }
  if (!quizState.finished) {
    if (Date.now() < quizState.startedAt + MOCK_DURATION_SEC * 1000
      && quizState.questions.some((q) => !quizState.textSelected.has(q.id)
        && padSubmissions.get(mockPadKey(quizState.id, q.id))?.pending)) {
      ui['quiz-submit-status'].hidden = false;
      ui['quiz-submit-status'].textContent = '手写作答正在分析。完成后即可交卷。';
      return;
    }
    if (Date.now() < quizState.startedAt + MOCK_DURATION_SEC * 1000
      && !window.confirm('交卷后将锁定本卷作答。现在交卷吗？')) return;
    finalizeMock('manual');
  }
  const target = mockHref(quizState, 'result');
  if (location.hash === target) renderQuizSummary();
  else location.hash = target;
}

function mockInProgress() {
  return activeRoute?.isMock && !quizState.finished;
}

function deadlinePassed() {
  if (!mockInProgress() || Date.now() < quizState.startedAt + MOCK_DURATION_SEC * 1000) return false;
  finalizeMock('timeout');
  location.hash = mockHref(quizState, 'result');
  return true;
}

function hasFilledAnswer(values) {
  if (!Array.isArray(values)) return false;
  return values.some((v) => v !== null && String(v).trim() !== '');
}

function evaluateValues(problem, values) {
  if (problem.open) return { valid: hasFilledAnswer(values), correct: false, isOpen: true };
  if (!Array.isArray(values)) return { valid: false, correct: false };
  if (problem.fields) {
    const entries = values.map(numberAnswer);
    if (entries.some((e) => !Number.isFinite(e))) return { valid: false, correct: false };
    const correct = problem.fields.every((field, index) => Math.abs(field.answer - entries[index]) <= 1e-8 + 1e-6 * Math.abs(field.answer));
    return { valid: true, correct };
  }
  if (values[0] === null || values[0] === undefined || values[0] === '') return { valid: false, correct: false };
  return { valid: true, correct: Number(values[0]) === problem.correct };
}

function renderQuizBar() {
  const isSession = Boolean(activeRoute?.isQuiz && quizState);
  ui['quiz-bar'].hidden = !isSession;
  if (!isSession) return;
  const isMock = quizState.mode === 'mock';
  if (!isMock || quizState.finished || !quizState.questions.some((q) => !quizState.textSelected.has(q.id)
    && padSubmissions.get(mockPadKey(quizState.id, q.id))?.pending)) ui['quiz-submit-status'].hidden = true;
  ui['quiz-bar'].classList.toggle('is-mock', isMock);
  if (ui['quiz-mode-badge']) ui['quiz-mode-badge'].textContent = isMock ? (quizState.finished ? '已交卷' : '真题模考') : '随机速测';
  const pills = ui['quiz-pills'];
  pills.replaceChildren();
  quizState.questions.forEach((q, i) => {
    const btn = addText(pills, 'button', String(i + 1), 'quiz-pill');
    btn.type = 'button';
    if (i === quizState.index && !quizState.finished) btn.classList.add('current');
    if (quizState.flagged.has(q.id)) btn.classList.add('flagged');
    const state = quizState.results.get(q.id);
    if (['correct', 'partial', 'wrong'].includes(state)) btn.classList.add(state);
    if (state) btn.setAttribute('aria-label', `第 ${i + 1} 题，${resultLabels[state]}`);
    else if (isMock && (hasFilledAnswer(quizState.answers.get(q.id))
      || ['pending', 'ready', 'sealed'].includes(quizState.handwriting.get(q.id)?.state))) btn.classList.add('answered');
    btn.onclick = () => {
      ui['quiz-summary'].hidden = true;
      ui['problem-panel'].hidden = false;
      ui['problem-resources'].hidden = Boolean(mockInProgress());
      ui['step-navigation'].hidden = false;
      location.hash = isMock ? mockHref(quizState, i) : `#quiz/${i}`;
    };
  });
  updateTimerDisplay();
  ui['finish-quiz'].textContent = quizState.finished ? '查看成绩单' : (isMock ? '交卷阅卷' : '结束速测');
}

function renderUniversalExplanation(container, problem, includeKnowledge = true) {
  const answer = addText(container, 'p', '', 'reference-answer');
  answer.append('标准答案：');
  if (problem.open) {
    const ansSpan = addText(answer, 'span', '');
    writeRich(ansSpan, problem.answerText || '见下方参考解析');
  } else if (problem.fields) {
    problem.fields.forEach((field, index) => {
      if (index) answer.append('，');
      if (field.labelTex) addFormula(answer, `${field.labelTex}=${field.shown}`);
      else { answer.append(`${field.label}：`); addFormula(answer, field.shown); }
    });
  } else if (problem.steps) answer.textContent = `标准答案：第 ${problem.correct + 1} 步`;
  else {
    const ansSpan = addText(answer, 'span', '');
    writeRich(ansSpan, problem.choices[problem.correct]);
  }
  addRich(container, 'div', problem.explanation, 'solution-steps');
  if (includeKnowledge && problem.knowledge) {
    const kb = addText(container, 'div', '', 'knowledge-block');
    addText(kb, 'strong', `知识点 · ${problem.topic}：`);
    addRich(kb, 'span', problem.knowledge);
  }
  if (problem.sourceLabel) addText(container, 'p', problem.sourceLabel, 'problem-source');
  else if (problem.source) addText(container, 'p', `历年题库第 ${problem.id} 题 · 题目见第 ${problem.source[0]} 页，原解析见第 ${problem.source[1]} 页`, 'problem-source');
}

function formatUserSubmission(problem, values) {
  if (problem.open) return hasFilledAnswer(values) ? String(values[0]).trim().slice(0, 80) : '解答题（可对照解析自评）';
  if (!hasFilledAnswer(values)) return '未作答';
  if (problem.fields) return values.map((v, i) => `${problem.fields[i].label}: ${v || '空'}`).join('，');
  const idx = Number(values[0]);
  if (problem.steps) return `第 ${idx + 1} 步`;
  return `第 ${idx + 1} 项`;
}

function renderQuizSummary() {
  if (!quizState) return;
  const isMock = quizState.mode === 'mock';
  if (isMock && !quizState.finished) return;
  resetTutorView();
  quizState.finished = true;
  stopQuizTimer();

  const total = quizState.questions.length;
  const correctCount = [...quizState.results.values()].filter((v) => v === 'correct').length;
  const partialCount = [...quizState.results.values()].filter((v) => v === 'partial').length;
  const selfPending = [...quizState.results.values()].filter((v) => v === 'self').length;
  const reviewPending = [...quizState.results.values()].filter((v) => v === 'review').length;
  const score = referenceScore(quizState.questions, quizState.results, quizState.weighted);
  const box = ui['quiz-summary'];
  box.replaceChildren();
  addText(box, 'h2', isMock ? `模考成绩单 · ${quizState.title}` : '练习结果');
  if (isMock && quizState.reason === 'timeout') addText(box, 'p', '计时结束，已自动交卷。');
  const stats = addText(box, 'div', '', 'quiz-summary-stats');
  [
    [selfPending || reviewPending ? '暂计成绩' : '成绩', `${score} 分`],
    ['答对题数', `${correctCount} / ${total}`],
    ['用时', formatDuration(quizState.elapsed)],
  ].forEach(([k, v]) => {
    const card = addText(stats, 'div', '', 'quiz-stat-card');
    addText(card, 'span', k);
    addText(card, 'strong', v);
  });
  if (isMock) addText(box, 'p', quizState.weighted
    ? '模拟评分，按填空或选择 4、计算题 6、证明题 8、综合题 10 的相对权重折算为百分制。'
    : '旧版模拟评分，各题等权折算为百分制。', 'problem-source');
  if (partialCount) addText(box, 'p', `${partialCount} 道题部分正确，每题按该题分值的 50% 计入。`);
  if (selfPending) addText(box, 'p', `还有 ${selfPending} 道题待自评，确认后会更新成绩。`);
  if (reviewPending) addText(box, 'p', `${reviewPending} 道手写题待复核，暂未计分。`);

  // Universal explanation review list (解析通用)
  const reviewList = addText(box, 'div', '', 'mock-review-list');
  quizState.questions.forEach((q, idx) => {
    const res = quizState.results.get(q.id);
    const details = addText(reviewList, 'details', '', 'mock-review-item');
    if (res !== 'correct') details.open = true;
    const summary = addText(details, 'summary', '');
    const left = addText(summary, 'span', '', 'review-head-left');
    addText(left, 'span', `${idx + 1}. ${q.title}（${q.topic}）`);
    addText(summary, 'span', resultLabels[res] ?? '未作答', `meta-pill state-${res ?? 'blank'}`);

    const body = addText(details, 'div', '', 'mock-review-body');
    const compare = addText(body, 'div', '', 'mock-compare');
    const submission = isMock ? quizState.answers.get(q.id) : answerDrafts.get(q.id);
    const hand = isMock ? quizState.handwriting.get(q.id) : null;
    if (isMock) {
      const [type, weight] = scoreType(q);
      addText(compare, 'span', type + (quizState.weighted ? ' · 权重 ' + weight : ''));
      addText(compare, 'a', '回看本题与助教', 'feedback-next').href = mockHref(quizState, idx);
    }
    if (hand) {
      const usesHand = !quizState.textSelected.has(q.id) && (hand.state !== 'failed' || !hasFilledAnswer(submission));
      addText(compare, 'span', usesHand ? '本题采用手写作答' : '本题采用文字作答');
      const feedback = addText(body, 'div', '', 'image-feedback');
      if (hand.grade) renderProcessFeedback(feedback, hand.grade, q);
      else addText(feedback, 'p', padSubmissions.get(mockPadKey(quizState.id, q.id))?.pending
        ? '手写作答正在分析。' : '手写作答的分析未完成。');
      if (hand.grade?.askToken && liveGrading) addText(body, 'a', '追问这份手稿', 'feedback-next').href = mockHref(quizState, idx);
    }
    if (q.open && hasFilledAnswer(submission)) {
      addText(compare, 'span', '文字作答');
      addRich(body, 'div', submission[0], 'submission-text');
    } else if (!hand || hasFilledAnswer(submission)) addText(compare, 'span', `文字作答：${formatUserSubmission(q, submission)}`);
    if ((q.open && (!isMock || hand || hasFilledAnswer(submission))) || res === 'self' || res === 'review'
      || hand?.grade?.verdict === 'ungraded' || hand?.state === 'failed') {
      const selfRow = addText(compare, 'span', '', 'self-grade-row');
      const okBtn = addText(selfRow, 'button', '✓ 标为做对', `self-grade-btn is-ok${res === 'correct' ? ' active' : ''}`);
      okBtn.type = 'button';
      okBtn.onclick = () => {
        quizState.results.set(q.id, 'correct');
        recordProblemResult(q.id, 'correct', isMock);
        saveProblemResults();
        saveMockAttempt(); renderQuizSummary();
      };
      const half = addText(selfRow, 'button', '部分正确', 'self-grade-btn' + (res === 'partial' ? ' is-ok active' : ''));
      half.type = 'button';
      half.onclick = () => {
        quizState.results.set(q.id, 'partial');
        recordProblemResult(q.id, 'partial', isMock);
        saveProblemResults();
        saveMockAttempt();
        renderQuizSummary();
      };
      const noBtn = addText(selfRow, 'button', '✕ 标为未做对', `self-grade-btn is-no${res === 'wrong' ? ' active' : ''}`);
      noBtn.type = 'button';
      noBtn.onclick = () => {
        quizState.results.set(q.id, 'wrong');
        recordProblemResult(q.id, 'wrong', isMock);
        saveProblemResults();
        saveMockAttempt(); renderQuizSummary();
      };
    }
    const jump = addText(compare, 'a', '跳转该题重练 →', 'feedback-next');
    jump.href = `#${groupOf(q)}/${q.id}`;

    const expBox = addText(body, 'div', '', 'mock-review-exp');
    renderUniversalExplanation(expBox, q);
    if (q.rubric) renderRubric(disclosure(expBox, '步骤与自评依据'), q.rubric);
  });

  const actions = addText(box, 'div', '', 'quiz-summary-actions');
  const retryBtn = addText(actions, 'button', isMock ? '重新模考本卷' : '再测一套（15题）', 'button button-primary');
  retryBtn.type = 'button';
  retryBtn.onclick = () => isMock ? startMockSession(quizState.paperId) : startQuizSession(true);
  if (isMock) {
    const smartBtn = addText(actions, 'button', '换一套仿真组卷', 'button button-outline');
    smartBtn.type = 'button';
    smartBtn.onclick = () => startMockSession('smart');
  }
  addText(actions, 'a', '返回题库', 'button button-outline').href = '#bank';

  box.hidden = false;
  closeFloatingPad();
  ui['problem-panel'].hidden = true;
  ui['problem-resources'].hidden = true;
  ui['step-navigation'].hidden = true;
  renderQuizBar();
}

function updateStarButton() {
  if (!activeProblem || !ui['toggle-star']) return;
  const isStarred = starred.has(activeProblem.id);
  ui['toggle-star'].textContent = isStarred ? '★ 已收藏' : '☆ 收藏';
  ui['toggle-star'].classList.toggle('active', isStarred);
  ui['toggle-star'].setAttribute('aria-pressed', String(isStarred));
  if (ui['toggle-flag']) {
    const showFlag = Boolean(activeRoute?.isMock && quizState && !quizState.finished);
    ui['toggle-flag'].hidden = !showFlag;
    if (showFlag) {
      const flagged = quizState.flagged.has(activeProblem.id);
      ui['toggle-flag'].textContent = flagged ? '⚑ 已标存疑' : '⚑ 存疑';
      ui['toggle-flag'].classList.toggle('active', flagged);
    }
  }
}

function renderFocusNavigation({ group, chapter, index, questions, isQuiz, isMock }) {
  const back = document.querySelector('.back-link');
  back.href = activeRoute.isWorkbook ? '#homework' : isMock ? '#mock-section' : group === 'spot' ? '#spot-section' : '#bank';
  back.textContent = activeRoute.isWorkbook ? '← 作业练习' : '← 返回题库';
  ui['focus-chapter'].textContent = activeProblem.steps ? '找错练习' : chapter?.title ?? '找错练习';
  ui['focus-position'].textContent = `${index + 1} / ${questions.length}`;
  const navigation = ui['step-navigation'];
  navigation.hidden = false;
  navigation.replaceChildren();
  if (index > 0) addText(navigation, 'a', '上一题').href = questionHref(activeRoute, index - 1);
  const next = questions[index + 1];
  if (isQuiz) {
    if (next) addText(navigation, 'a', '下一题', 'end-link').href = questionHref(activeRoute, index + 1);
    else {
      const doneBtn = addText(navigation, 'button', isMock ? (quizState.finished ? '查看成绩单' : '交卷查看成绩单') : '查看速测结果', 'text-button end-link');
      doneBtn.type = 'button';
      doneBtn.onclick = finishCurrentQuiz;
    }
  } else {
    const label = activeRoute.isWorkbook ? '返回作业目录' : activeRoute.isReview ? '查看复练结果' : '返回题库';
    addText(navigation, 'a', next ? '下一题' : label, 'end-link').href = next ? questionHref(activeRoute, index + 1)
      : activeRoute.isWorkbook ? '#homework' : activeRoute.isReview ? '#review/done' : '#bank';
  }
}

function questionHref(route, index) {
  if (route.isWorkbook) return workbookQuestionHref(route.chapter, route.questions[index]?.id);
  if (route.isMock) return mockHref(quizState, index);
  if (route.isQuiz) return '#quiz/' + index;
  if (route.isReview) return '#review/' + index;
  return '#' + route.group + '/' + route.questions[index]?.id;
}

let submitMode = 'text';
function setSubmitMode(mode) {
  submitMode = mode === 'photo' && activeRoute?.isMock ? 'text' : mode;
  for (const name of ['text', 'draw', 'photo']) {
    const selected = name === submitMode;
    ui['tab-' + name].setAttribute('aria-pressed', String(selected));
    ui['pane-' + name].hidden = !selected;
  }
  ui['share-answer'].checked = false;
  updateSharing();
  if (submitMode !== 'draw') {
    hidePadEraserGuide();
    cancelPadTouches();
    closeFloatingPad();
  }
}

for (const name of ['text', 'draw', 'photo']) {
  ui['tab-' + name].onclick = () => setSubmitMode(name);
}

function exprToTex(raw) {
  let text = raw.normalize('NFKC').trim()
    .replace(/[−–]/g, '-').replace(/[×·]/g, '*').replace(/÷/g, '/').replace(/π/g, 'pi').replace(/√(?=\()/g, 'sqrt');
  if (!text) return '';
  return text
    .replace(/\bpi\b/gi, '\\pi ')
    .replace(/\b(arccot|arctan|arcsin|arccos|sinh|cosh|tanh|sin|cos|tan|cot|sec|csc|ln|lg|exp)\s*\(/gi, (_, fn) => {
      const f = fn.toLowerCase();
      return f === 'arccot' ? '\\operatorname{arccot}(' : `\\${f}(`;
    })
    .replace(/\blog10\s*\(/gi, '\\lg(')
    .replace(/\blog2\s*\(/gi, '\\log_2(')
    .replace(/\babs\s*\(([^()]+)\)/gi, '|$1|')
    .replace(/\bsqrt\s*\(([^()]+)\)/gi, '\\sqrt{$1}')
    .replace(/\*/g, ' \\cdot ')
    .replace(/\^\s*\(([^()]+)\)/g, '^{$1}')
    .replace(/\^\s*([a-zA-Z0-9]+)/g, '^{$1}');
}

function updateLivePreview(input, previewEl) {
  const raw = input.value.trim();
  previewEl.replaceChildren();
  previewEl.classList.remove('is-error');
  if (!raw) return;
  if (/\\[a-zA-Z]+|[∫∑∞→≤≥±]/.test(raw)) {
    const normalized = raw
      .replace(/∫/g, '\\int ').replace(/∑/g, '\\sum ').replace(/∞/g, '\\infty ')
      .replace(/→/g, '\\to ').replace(/≤/g, '\\le ').replace(/≥/g, '\\ge ')
      .replace(/≠/g, '\\ne ').replace(/±/g, '\\pm ').replace(/π/g, '\\pi ');
    addFormula(previewEl, normalized, false);
    return;
  }
  try {
    const val = readNumber(raw);
    const texStr = exprToTex(raw);
    if (texStr) addFormula(previewEl, texStr, false);
    const rounded = Math.abs(val) < 1e-12 ? '0' : Number(val.toPrecision(7)).toString();
    addText(previewEl, 'span', `≈ ${rounded}`, 'math-preview-val');
  } catch (err) {
    previewEl.classList.add('is-error');
    previewEl.textContent = err.message || '算式尚未完整';
  }
}

function updateOpenPreview(textarea, previewEl) {
  const raw = textarea.value.trim();
  previewEl.replaceChildren();
  if (!raw) {
    previewEl.hidden = true;
    return;
  }
  previewEl.hidden = false;
  addText(previewEl, 'span', '公式预览：', 'open-preview-label');
  const body = addText(previewEl, 'div', '', 'open-preview-body');
  // If user already wrote $...$ or \(...\), render as rich text; otherwise render LaTeX-like lines directly
  if (/\$|\\\(|\\\[/.test(raw)) {
    writeRich(body, raw);
  } else if (/\\[a-zA-Z]+|[_^]\{|[∫∑∞→≤≥±]/.test(raw)) {
    const normalized = raw
      .replace(/∫/g, '\\int ').replace(/∑/g, '\\sum ').replace(/∞/g, '\\infty ')
      .replace(/→/g, '\\to ').replace(/≤/g, '\\le ').replace(/≥/g, '\\ge ')
      .replace(/≠/g, '\\ne ').replace(/±/g, '\\pm ').replace(/π/g, '\\pi ');
    addFormula(body, normalized, false);
  } else {
    body.textContent = raw;
  }
}

function insertAtCursor(input, snippet, cursorBack = 0) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.value = input.value.slice(0, start) + snippet + input.value.slice(end);
  const nextPos = start + snippet.length - cursorBack;
  input.focus();
  input.setSelectionRange(nextPos, nextPos);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function buildMathKeypad(container, getTarget, latexMode = false) {
  const groups = [
    {
      title: '微积分',
      keys: [
        { label: '∫', insert: '\\int ', back: 0 },
        { label: '∫ₐᵇ', insert: '\\int_{0}^{1} ', back: 0 },
        { label: 'dx', insert: '\\,\\mathrm{d}x', back: 0 },
        { label: 'lim', insert: '\\lim_{x\\to 0} ', back: 0 },
        { label: '∑', insert: '\\sum_{n=1}^{\\infty} ', back: 0 },
        { label: 'd/dx', insert: '\\frac{\\mathrm{d}}{\\mathrm{d}x}', back: 0 },
        { label: "y'", insert: "y'", back: 0 },
        { label: "y''", insert: "y''", back: 0 },
        { label: '+ C', insert: ' + C', back: 0 },
      ],
    },
    {
      title: '幂指对',
      keys: latexMode
        ? [
          { label: '分式', insert: '\\frac{}{}', back: 3 },
          { label: '√', insert: '\\sqrt{}', back: 1 },
          { label: 'xⁿ', insert: '^{}', back: 1 },
          { label: '|x|', insert: '|x|', back: 0 },
          { label: 'eˣ', insert: 'e^{x}', back: 0 },
          { label: 'ln', insert: '\\ln ', back: 0 },
          { label: 'lg', insert: '\\lg ', back: 0 },
          { label: 'log₂', insert: '\\log_{2} ', back: 0 },
          { label: 'π', insert: '\\pi ', back: 0 },
          { label: 'e', insert: 'e', back: 0 },
          { label: '!', insert: '!', back: 0 },
        ]
        : [
          { label: '/', insert: '/', back: 0 },
          { label: '√( )', insert: 'sqrt()', back: 1 },
          { label: '^', insert: '^', back: 0 },
          { label: '| |', insert: 'abs()', back: 1 },
          { label: 'exp( )', insert: 'exp()', back: 1 },
          { label: 'ln( )', insert: 'ln()', back: 1 },
          { label: 'lg( )', insert: 'lg()', back: 1 },
          { label: 'log₂( )', insert: 'log2()', back: 1 },
          { label: 'π', insert: 'pi', back: 0 },
          { label: 'e', insert: 'e', back: 0 },
          { label: '!', insert: '!', back: 0 },
          { label: '( )', insert: '()', back: 1 },
        ],
    },
    {
      title: '三角双曲',
      keys: latexMode
        ? [
          { label: 'sin', insert: '\\sin ', back: 0 },
          { label: 'cos', insert: '\\cos ', back: 0 },
          { label: 'tan', insert: '\\tan ', back: 0 },
          { label: 'cot', insert: '\\cot ', back: 0 },
          { label: 'sec', insert: '\\sec ', back: 0 },
          { label: 'csc', insert: '\\csc ', back: 0 },
          { label: 'arcsin', insert: '\\arcsin ', back: 0 },
          { label: 'arccos', insert: '\\arccos ', back: 0 },
          { label: 'arctan', insert: '\\arctan ', back: 0 },
          { label: 'arccot', insert: '\\operatorname{arccot} ', back: 0 },
          { label: 'sinh', insert: '\\sinh ', back: 0 },
          { label: 'cosh', insert: '\\cosh ', back: 0 },
          { label: 'tanh', insert: '\\tanh ', back: 0 },
        ]
        : [
          { label: 'sin', insert: 'sin()', back: 1 },
          { label: 'cos', insert: 'cos()', back: 1 },
          { label: 'tan', insert: 'tan()', back: 1 },
          { label: 'cot', insert: 'cot()', back: 1 },
          { label: 'sec', insert: 'sec()', back: 1 },
          { label: 'csc', insert: 'csc()', back: 1 },
          { label: 'arcsin', insert: 'arcsin()', back: 1 },
          { label: 'arccos', insert: 'arccos()', back: 1 },
          { label: 'arctan', insert: 'arctan()', back: 1 },
          { label: 'arccot', insert: 'arccot()', back: 1 },
          { label: 'sinh', insert: 'sinh()', back: 1 },
          { label: 'cosh', insert: 'cosh()', back: 1 },
          { label: 'tanh', insert: 'tanh()', back: 1 },
        ],
    },
    {
      title: '关系符',
      keys: [
        { label: '∞', insert: '\\infty ', back: 0 },
        { label: '→', insert: '\\to ', back: 0 },
        { label: '≤', insert: '\\le ', back: 0 },
        { label: '≥', insert: '\\ge ', back: 0 },
        { label: '≠', insert: '\\ne ', back: 0 },
        { label: '±', insert: '\\pm ', back: 0 },
      ],
    },
  ];

  const keyboard = addText(container, 'details', '', 'math-keyboard');
  addText(keyboard, 'summary', '数学键盘');
  const keypadWrap = addText(keyboard, 'div', '', 'calc-keypad-panel');
  for (const grp of groups) {
    const row = addText(keypadWrap, 'div', '', 'math-keypad-row');
    addText(row, 'span', grp.title, 'keypad-group-label');
    for (const k of grp.keys) {
      const chip = addText(row, 'button', k.label, 'keypad-chip');
      chip.type = 'button';
      chip.addEventListener('mousedown', (e) => e.preventDefault());
      chip.addEventListener('click', () => {
        const target = getTarget();
        if (target) insertAtCursor(target, k.insert, k.back);
      });
    }
  }
  const clearChip = addText(keypadWrap.lastElementChild, 'button', '清空', 'keypad-chip keypad-clear');
  clearChip.type = 'button';
  clearChip.addEventListener('click', () => {
    const target = getTarget();
    if (target) {
      target.value = '';
      target.focus();
      target.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  return keypadWrap;
}

function renderFields(parent, problem) {
  if (problem.open) {
    const wrap = addText(parent, 'div', '', 'open-answer-area');
    const textarea = document.createElement('textarea');
    textarea.name = 'open-answer';
    textarea.className = 'open-textarea';
    textarea.rows = 3;
    textarea.maxLength = maxOpenAnswer;
    textarea.placeholder = '输入推导步骤或最终结果';

    const preview = addText(wrap, 'div', '', 'open-math-preview');
    preview.hidden = true;
    textarea.addEventListener('input', () => updateOpenPreview(textarea, preview));

    wrap.append(textarea);
    buildMathKeypad(wrap, () => textarea, true);
    wrap.append(preview);

    return [{ input: textarea, preview, isOpen: true }];
  }
  if (problem.fields) {
    const fields = addText(parent, 'div', '', 'number-fields');
    const inputs = [];
    problem.fields.forEach((field, index) => {
      const label = addText(fields, 'label', '', 'answer-label');
      const caption = addText(label, 'span', field.labelTex ? '' : field.label);
      if (field.labelTex) addFormula(caption, field.labelTex);
      const input = document.createElement('input');
      input.name = `answer-${index}`;
      input.type = 'text';
      input.maxLength = 100;
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = '输入数值或算式，如 pi/4';
      const preview = addText(label, 'div', '', 'math-preview');
      input.addEventListener('focus', () => { lastFocusedInput = input; });
      input.addEventListener('input', () => updateLivePreview(input, preview));
      label.append(input, preview);
      inputs.push({ input, preview });
    });
    lastFocusedInput = inputs[0]?.input ?? null;

    buildMathKeypad(
      fields,
      () => (lastFocusedInput && document.contains(lastFocusedInput) ? lastFocusedInput : inputs[0]?.input),
      false,
    );
    return inputs;
  }
  const options = addText(parent, 'div', '', 'options');
  (problem.choices ?? problem.steps).forEach((text, index) => {
    const label = addText(options, 'label', '', 'option');
    const choice = document.createElement('input');
    choice.type = 'radio';
    choice.name = 'answer';
    choice.value = String(index);
    label.append(choice);
    if (problem.steps) addText(label, 'span', `步骤 ${index + 1}`, 'step-number');
    else addText(label, 'span', String.fromCharCode(65 + index) + '.', 'option-letter');
    addRich(label, 'span', text, 'option-text');
  });
  return [];
}

function disclosure(parent, label) {
  const details = addText(parent, 'details', '', 'disclosure');
  addText(details, 'summary', label);
  return addText(details, 'div', '', 'disclosure-body');
}

function renderProblemKnowledge(problem) {
  const host = ui['problem-knowledge'];
  host.replaceChildren();
  const note = problem.workbook ? workbookConcept(problem) : [problem.topic, problem.knowledge];
  host.hidden = Boolean(mockInProgress() || problem.steps || !note?.[1]?.trim());
  if (host.hidden) return;
  const body = disclosure(host, '相关知识点');
  addText(body, 'strong', note[0]);
  addRich(body, 'p', note[1]);
}

function renderExplanations(problem) {
  const container = ui.explanations;
  container.replaceChildren();
  if (mockInProgress()) return;
  if (problem.workbook) return renderHomeworkAssessment(container, problem);
  const solution = disclosure(container, '查看完整解析');
  solution.parentElement.addEventListener('toggle', () => {
    if (solution.isConnected && solution.parentElement?.open && activeProblem === problem) markHelp(problem.id, 'solution');
  });
  renderUniversalExplanation(solution, problem, Boolean(problem.steps));
  const discuss = addText(solution, 'button', '这一步没看懂', 'text-button');
  discuss.type = 'button';
  discuss.onclick = () => showTutor(true);
  if (problem.steps) addText(solution, 'p', '错误类型　' + problem.title, 'problem-source');
  const related = similarQuestions(problem);
  if (related.length) {
    const list = disclosure(container, '同类练习');
    for (const item of related) addText(list, 'a', displayTitle(item), 'related-question').href = '#' + groupOf(item) + '/' + item.id;
  }
  if (problem.rubric) renderRubric(disclosure(container, '评分点与自核'), problem.rubric);
}

function renderRubric(container, rubric) {
  addText(container, 'p', '逐条核对你的推导。');
  const list = addText(container, 'ol', '', 'rubric-list');
  for (const [, name, criterion] of rubric.points) {
    const item = addText(list, 'li', '');
    addText(item, 'strong', name);
    addRich(item, 'div', criterion);
  }
  addRich(container, 'p', '可接受的其他思路：' + rubric.alternatives);
  addRich(container, 'p', '常见错误：' + rubric.commonErrors);
}

const feedbackTitles = {
  issue: '发现一处问题', sound: '可辨识步骤中未发现问题',
  uncertain: '有内容需要确认', incomplete: '推导尚有未完成的步骤',
};

function renderProcessFeedback(container, result, problem) {
  addText(container, 'strong', feedbackTitles[result.status] ?? '过程反馈');
  if (result.quote) addRich(container, 'div', (result.line ? '第 ' + result.line + ' 行　' : '') + result.quote);
  if (result.explanation) addRich(container, 'div', result.explanation);
  if (result.hint) addRich(container, 'div', '下一步提示：' + result.hint);
  if (result.criteria?.length && problem.rubric) {
    const list = addText(container, 'ul', '', 'rubric-list');
    const statuses = { met: '已体现', missing: '尚待补充', uncertain: '需核对' };
    for (const [id, name] of problem.rubric.points) {
      const step = result.criteria.find((entry) => entry.id === id);
      const item = addText(list, 'li', '');
      addText(item, 'strong', name + ' · ' + (statuses[step?.status] ?? '未核对'));
      if (step?.comment) addRich(item, 'div', step.comment);
    }
  }
}

function renderFeedbackHistory(problem) {
  const host = ui['grading-history'];
  host.replaceChildren();
  if (mockInProgress()) return;
  const records = feedbackRecords.filter((record) => record.problemId === problem.id);
  if (!records.length) return;
  const body = disclosure(host, '批改记录（' + records.length + '）');
  for (const record of records) {
    const entry = addText(body, 'div', '', 'grading-entry');
    const channelLabels = { text: '文字推导', photo: '手稿图片', pad: '手写作答' };
    addText(entry, 'p', channelLabels[record.channel] + ' · '
      + new Date(record.at).toLocaleString('zh-CN'), 'problem-source');
    renderProcessFeedback(entry, record, problem);
  }
}

function keepFeedback(problem, channel, result) {
  const at = Date.now();
  feedbackRecords = normalizeFeedback([{ ...result, channel, problemId: problem.id, at,
    id: at.toString(36) + '-' + Math.random().toString(36).slice(2, 11) }, ...feedbackRecords]);
  const saved = writeStorage(feedbackKey, feedbackRecords);
  if (activeProblem === problem) renderFeedbackHistory(problem);
  return saved;
}

function attachTextGrading(form, problem) {
  if (!problem.open || activeRoute?.isMock) return;
  const input = form.elements['open-answer'];
  const actions = form.querySelector('.answer-actions');
  const button = addText(actions, 'button', '批改文字推导', 'button button-outline');
  button.id = 'grade-text';
  button.type = 'button';
  button.hidden = !liveGrading;
  const status = addText(form, 'p', '', 'upload-status');
  status.setAttribute('role', 'status');
  const panel = addText(form, 'div', '', 'image-feedback');
  panel.hidden = true;
  panel.setAttribute('aria-live', 'polite');
  button.addEventListener('click', async () => {
    const text = input.value.trim();
    if (!text) { status.textContent = '先输入你自己的推导。'; input.focus(); return; }
    if (activeRequest) { status.textContent = '已有一份解答正在批改。'; return; }
    const request = new AbortController();
    activeRequest = request;
    button.disabled = true;
    panel.hidden = true;
    status.textContent = '正在核对推导与评分点。';
    try {
      const result = await requestGrading({ id: problem.id, text }, request.signal);
      if (activeRequest !== request) return;
      const saved = problem.workbook ? await saveHomework(problem.id, { textFeedback: { text, grade: result } })
        : keepFeedback(problem, 'text', result);
      if (activeRequest !== request) return;
      panel.replaceChildren();
      renderProcessFeedback(panel, result, problem);
      panel.hidden = false;
      status.textContent = saved ? '反馈已保存。修改推导后，可以再次提交。' : '反馈已返回，浏览器未能保存记录。';
    } catch (error) {
      if (activeRequest === request) status.textContent = error.message || '批改暂未完成，请重试。';
    } finally {
      if (activeRequest === request) activeRequest = undefined;
      button.disabled = false;
    }
  });
  const storedGrade = problem.workbook && homeworkRecord(problem.id).textFeedback?.grade;
  if (storedGrade) {
    renderProcessFeedback(panel, storedGrade, problem);
    panel.hidden = false;
  }
}

function renderProblemMeta(container, problem) {
  container.replaceChildren();
  if (mockInProgress()) return;
  if (!problem.steps) addText(container, 'span', problem.topic, 'meta-pill');
  if (problem.difficulty && !problem.steps) {
    const cls = problem.difficulty === '基础' ? 'diff-basic' : (problem.difficulty === '压轴' ? 'diff-hard' : 'diff-medium');
    addText(container, 'span', problem.difficultyEstimated ? '参考·' + problem.difficulty : problem.difficulty, `meta-pill ${cls}`);
  }
  let result;
  if (activeRoute?.isMock) result = quizState.finished ? quizState.results.get(problem.id) : null;
  else if (partial.has(problem.id)) result = 'partial';
  else if (wrong.has(problem.id)) result = 'wrong';
  else if (solved.has(problem.id)) result = 'correct';
  if (problem.workbook) return;
  const label = result === 'correct' && !activeRoute?.isMock ? studyLabels[studyRecords.get(problem.id)?.result] : null;
  if (result && result !== 'blank') addText(container, 'span', label || resultLabels[result], `meta-pill state-${result}`);
}

function renderPadQuestion(problem) {
  const question = ui['pad-question-content'];
  question.replaceChildren();
  if (problem.workbook) { appendWorkbookStem(question, problem); return; }
  const stem = ui['problem-stem-wrap'];
  question.append(stem.querySelector('.problem-prompt').cloneNode(true));
  const formula = stem.querySelector('.formula-box');
  if (formula) question.append(formula.cloneNode(true));
  if (problem.choices || problem.steps) {
    const list = addText(question, 'ol', '', 'pad-question-options');
    if (problem.choices) list.type = 'A';
    (problem.choices ?? problem.steps).forEach((option) => addRich(list, 'li', option));
  }
}

function renderProblem() {
  const problem = activeProblem;
  const panel = ui['problem-panel'];
  const stemWrap = ui['problem-stem-wrap'];
  const formWrap = ui['problem-form-wrap'];
  panel.hidden = false;
  ui['problem-resources'].hidden = Boolean(mockInProgress());
  ui['quiz-summary'].hidden = true;
  stemWrap.innerHTML = `
    <div class="problem-meta-row"></div>
    <h1 id="problem-title" tabindex="-1"></h1>
    <p class="problem-prompt"></p>
    <div class="formula-box"></div>`;
  formWrap.innerHTML = `
    <form class="answer-form" novalidate>
      <fieldset class="answer-fields"><legend></legend></fieldset>
      <div class="answer-actions">
        <button class="button button-primary" type="submit">提交答案</button>
      </div>
      <div class="answer-feedback" role="status" hidden>
        <div class="answer-feedback-head"><strong class="answer-result"></strong><span class="feedback-next-slot"></span></div>
        <div class="answer-detail"></div>
      </div>
    </form>`;
  renderProblemMeta(stemWrap.querySelector('.problem-meta-row'), problem);
  stemWrap.querySelector('h1').textContent = mockInProgress()
    ? '第 ' + (activeRoute.index + 1) + ' 题' : displayTitle(problem);
  writeRich(stemWrap.querySelector('.problem-prompt'), problem.prompt);
  const formulaBox = stemWrap.querySelector('.formula-box');
  if (problem.formula) addFormula(formulaBox, problem.formula, true);
  else formulaBox.remove();
  if (problem.workbook) {
    stemWrap.querySelector('.problem-prompt').remove();
    appendWorkbookStem(stemWrap, problem);
  }
  renderProblemKnowledge(problem);
  renderPadQuestion(problem);
  const form = formWrap.querySelector('form');
  const fields = form.querySelector('fieldset');
  fields.querySelector('legend').textContent = problem.steps ? '哪一步最先出错？' : (problem.open ? '解答与推导' : '你的答案');
  const renderedInputs = renderFields(fields, problem);
  initHint(problem);
  ui['study-help'].hidden = Boolean(mockInProgress());
  ui['pad-help'].hidden = Boolean(mockInProgress());
  const isActiveMock = mockInProgress();
  const submitBtn = form.querySelector('button[type="submit"]');
  if (isActiveMock && submitBtn) {
    submitBtn.textContent = '提交本次作答';
  } else if (problem.workbook) {
    submitBtn.textContent = '保存文字作答';
  } else if (problem.open && submitBtn) {
    submitBtn.textContent = '核对参考解答';
  }
  const saved = problem.workbook ? [homeworkRecord(problem.id).text] :
    activeRoute?.isMock ? quizState.answers.get(problem.id) : answerDrafts.get(problem.id);
  if (saved) {
    if (problem.open) {
      if (form.elements['open-answer']) {
        form.elements['open-answer'].value = saved[0] ?? '';
        if (renderedInputs[0]?.isOpen) updateOpenPreview(form.elements['open-answer'], renderedInputs[0].preview);
      }
    } else if (problem.fields) {
      problem.fields.forEach((_, index) => {
        const el = form.elements[`answer-${index}`];
        el.value = saved[index] ?? '';
        if (renderedInputs[index]) updateLivePreview(el, renderedInputs[index].preview);
      });
    } else if (saved[0] !== null) form.elements.answer.value = saved[0];
  }
  form.addEventListener('input', () => {
    if (deadlinePassed() || (activeRoute?.isMock && quizState.finished)) return;
    const vals = readAnswers(form, problem);
    if (mockInProgress()) {
      quizState.answers.set(problem.id, vals);
      saveMockAttempt();
      renderQuizBar();
    } else if (problem.workbook) saveHomework(problem.id, { text: vals[0] });
    else answerDrafts.set(problem.id, vals);
    form.querySelector('.answer-feedback').hidden = true;
    form.querySelectorAll('[aria-invalid]').forEach((field) => field.removeAttribute('aria-invalid'));
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (deadlinePassed() || (activeRoute?.isMock && quizState.finished)) return;
    if (mockInProgress()) {
      const vals = readAnswers(form, problem);
      if (!hasFilledAnswer(vals)) {
        const fb = form.querySelector('.answer-feedback');
        fb.hidden = false;
        fb.querySelector('.answer-result').textContent = '请先填写文字答案。';
        return;
      }
      quizState.answers.set(problem.id, vals);
      quizState.textSelected.add(problem.id);
      saveMockAttempt();
      renderQuizBar();
      refreshPadSubmission();
      const fb = form.querySelector('.answer-feedback');
      fb.hidden = false;
      fb.querySelector('.answer-result').textContent = '文字作答已提交。';
      return;
    }
    if (problem.workbook) {
      const saved = await saveHomework(problem.id, { text: readAnswers(form, problem)[0] });
      const feedback = form.querySelector('.answer-feedback');
      feedback.hidden = false;
      feedback.querySelector('.answer-result').textContent = saved ? '文字作答已保存。' : '文字作答暂存于本页。';
    } else checkAnswer(form, problem);
  });
  if (activeRoute?.isMock && quizState.finished) {
    fields.disabled = true;
    submitBtn.hidden = true;
  }
  attachTextGrading(form, problem);
  refreshPadSubmission();
  updateStarButton();
  ui['toggle-star'].hidden = Boolean(problem.workbook);
  renderExplanations(problem);
  if (!activeRoute.isQuiz && !problem.workbook) {
    const retry = addText(ui.explanations, 'button', '重新独立练习', 'text-button');
    retry.type = 'button';
    retry.id = 'practice-again';
    retry.hidden = !studyRecords.has(problem.id);
    retry.onclick = () => {
      if (!confirm('开始新一轮练习？本题的临时文字、笔迹和助教对话将清空，保留已有成绩。')) return;
      answerDrafts.delete(problem.id);
      studyHelp.delete(problem.id);
      repairDrafts.delete(problem.id);
      const thread = tutorThreads.get(padKey);
      if (thread) stopTutor(thread);
      tutorThreads.delete(padKey);
      resetTutorView();
      padSubmissions.delete(padKey);
      photoFeedbackByKey.delete(padKey);
      clearPhoto();
      ui['pad-clear'].click();
      renderProblem();
      window.scrollTo(0, 0);
    };
  }
  renderFeedbackHistory(problem);
}

function readAnswers(form, problem) {
  const values = new FormData(form);
  if (problem.open) return [values.get('open-answer') ?? ''];
  return problem.fields ? problem.fields.map((_, index) => values.get(`answer-${index}`)) : [values.get('answer')];
}

function factorial(n) {
  if (!Number.isInteger(n) || n < 0 || n > 170) throw new Error('阶乘参数应为 0 到 170 的整数');
  let value = 1;
  for (let k = 2; k <= n; k++) value *= k;
  return value;
}

function readNumber(raw) {
  let text = raw.normalize('NFKC').toLowerCase().replace(/[−–]/g, '-')
    .replace(/[×·]/g, '*').replace(/÷/g, '/').replace(/π/g, 'pi').replace(/√(?=\()/g, 'sqrt').replace(/\s+/g, '');
  if (!text || text.length > 100) throw new Error('请输入长度为 1 到 100 的算式');
  const tokens = text.match(/(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|arccot|arctan|arcsin|arccos|log10|log2|sinh|cosh|tanh|sqrt|sin|cos|tan|cot|sec|csc|exp|abs|ln|lg|pi|e|[-+*/^!()]/gy) || [];
  if (tokens.join('') !== text) throw new Error('请检查输入格式');
  let pos = 0;
  const funcs = {
    sqrt: Math.sqrt, ln: Math.log, lg: Math.log10, log10: Math.log10, log2: Math.log2,
    sin: Math.sin, cos: Math.cos, tan: Math.tan,
    cot: (x) => 1 / Math.tan(x), sec: (x) => 1 / Math.cos(x), csc: (x) => 1 / Math.sin(x),
    arctan: Math.atan, arcsin: Math.asin, arccos: Math.acos, arccot: (x) => Math.PI / 2 - Math.atan(x),
    sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
    exp: Math.exp, abs: Math.abs,
  };
  function take(token) { if (tokens[pos] !== token) return false; pos++; return true; }
  function primary() {
    let value;
    if (take('(')) { value = sum(); if (!take(')')) throw new Error('括号没有配对'); }
    else {
      const token = tokens[pos++];
      if (token === 'pi') value = Math.PI;
      else if (token === 'e') value = Math.E;
      else if (token && funcs[token]) {
        if (!take('(')) throw new Error('函数参数请放在括号内');
        const argument = sum();
        if (!take(')')) throw new Error('括号没有配对');
        value = funcs[token](argument);
      } else if (token && /^[\d.]/.test(token)) value = Number(token);
      else throw new Error('请在运算符旁填写完整的数或算式');
    }
    if (take('!')) value = factorial(value);
    if (!Number.isFinite(value)) throw new Error('算式需要有有限的实数值');
    return value;
  }
  function unary() {
    if (take('-')) return -unary();
    if (take('+')) return unary();
    const value = primary();
    return take('^') ? value ** unary() : value;
  }
  function product() {
    let value = unary();
    while (pos < tokens.length) {
      if (take('*')) value *= unary();
      else if (take('/')) value /= unary();
      else if (/^(?:arccot|arctan|arcsin|arccos|log10|log2|sinh|cosh|tanh|sqrt|sin|cos|tan|cot|sec|csc|exp|abs|ln|lg|pi|e|\()$/.test(tokens[pos])) value *= unary();
      else break;
      if (!Number.isFinite(value)) throw new Error('算式需要有有限的实数值');
    }
    return value;
  }
  function sum() {
    let value = product();
    while (pos < tokens.length) {
      if (take('+')) value += product();
      else if (take('-')) value -= product();
      else break;
    }
    return value;
  }
  const result = sum();
  if (pos !== tokens.length || !Number.isFinite(result)) throw new Error('请检查括号、运算符和定义域');
  return result;
}

function numberAnswer(raw) {
  try { return readNumber(String(raw ?? '')); } catch { return NaN; }
}

function checkAnswer(form, problem) {
  const feedback = form.querySelector('.answer-feedback');
  const heading = feedback.querySelector('.answer-result');
  const nextSlot = feedback.querySelector('.feedback-next-slot');
  const detail = feedback.querySelector('.answer-detail');
  if (problem.open) {
    const level = studyHelp.get(problem.id) ?? 'solo';
    const submitted = hasFilledAnswer(readAnswers(form, problem));
    const expDetails = ui.explanations.querySelector('details');
    if (expDetails) expDetails.open = true;
    feedback.hidden = false;
    feedback.classList.remove('correct', 'wrong');
    nextSlot.replaceChildren();
    detail.replaceChildren();
    heading.textContent = '已展开下方参考解答，请对照自评本题：';
    const row = addText(detail, 'div', '', 'self-grade-row');
    const okBtn = addText(row, 'button', '✓ 已掌握（标为做对）', 'self-grade-btn is-ok');
    okBtn.type = 'button';
    okBtn.onclick = () => {
      answerRevisions.set(problem.id, Symbol());
      recordProblemResult(problem.id, 'correct', false, submitted ? level : 'solution');
      saveProblemResults();
      feedback.classList.remove('wrong'); feedback.classList.add('correct');
      heading.textContent = '已标记为掌握。';
      renderProblemMeta(ui['problem-panel'].querySelector('.problem-meta-row'), problem);
      nextSlot.replaceChildren();
      const next = activeRoute?.questions[activeRoute.index + 1];
      if (next) addText(nextSlot, 'a', '下一题', 'feedback-next').href = questionHref(activeRoute, activeRoute.index + 1);
    };
    const partly = addText(row, 'button', '部分正确', 'self-grade-btn');
    partly.type = 'button';
    partly.onclick = () => {
      answerRevisions.set(problem.id, Symbol());
      recordProblemResult(problem.id, 'partial');
      saveProblemResults();
      heading.textContent = '已标记为部分正确，加入待复习。';
      renderProblemMeta(ui['problem-panel'].querySelector('.problem-meta-row'), problem);
    };
    const noBtn = addText(row, 'button', '✕ 有出入（加入错题本）', 'self-grade-btn is-no');
    noBtn.type = 'button';
    noBtn.onclick = () => {
      answerRevisions.set(problem.id, Symbol());
      recordProblemResult(problem.id, 'wrong');
      saveProblemResults();
      feedback.classList.remove('correct'); feedback.classList.add('wrong');
      heading.textContent = '已加入待重做错题本，可结合下方解析复盘。';
      renderProblemMeta(ui['problem-panel'].querySelector('.problem-meta-row'), problem);
    };
    return;
  }
  const values = readAnswers(form, problem);
  const entries = problem.fields ? values.map(numberAnswer) : [];
  const invalid = problem.fields ? entries.findIndex((entry) => !Number.isFinite(entry)) : -1;
  feedback.hidden = false;
  feedback.classList.remove('correct', 'wrong');
  feedback.classList.add('wrong');
  nextSlot.replaceChildren();
  detail.replaceChildren();
  if (invalid >= 0) {
    const field = form.elements[`answer-${invalid}`];
    field.setAttribute('aria-invalid', 'true');
    field.focus();
    heading.textContent = '请输入有效的数字或实数算式。';
    return;
  }
  if (!problem.fields && values[0] === null) {
    heading.textContent = problem.steps ? '请选择一个步骤。' : '请选择一个答案。';
    form.querySelector('input').focus();
    return;
  }
  const correct = problem.fields
    ? problem.fields.every((field, index) => Math.abs(field.answer - entries[index]) <= 1e-8 + 1e-6 * Math.abs(field.answer))
    : Number(values[0]) === problem.correct;
  feedback.classList.toggle('wrong', !correct);
  feedback.classList.toggle('correct', correct);
  heading.textContent = correct ? '答对了。' : '再试一次。';
  answerRevisions.set(problem.id, Symbol());
  recordProblemResult(problem.id, correct ? 'correct' : 'wrong');
  saveProblemResults();

  if (activeRoute?.isQuiz && quizState) {
    quizState.results.set(problem.id, correct ? 'correct' : 'wrong');
    renderQuizBar();
  }

  if (!correct) {
    addText(detail, 'p', problem.steps ? '重新检查前面每一步所用的条件。' : '可以修改作答，或按需查看提示。');
    renderProblemMeta(ui['problem-panel'].querySelector('.problem-meta-row'), problem);
    return;
  }
  renderProblemMeta(ui['problem-panel'].querySelector('.problem-meta-row'), problem);

  if (problem.steps) addRepair(detail, problem);
  if (activeRoute) {
    const next = activeRoute.questions[activeRoute.index + 1];
    if (next) {
      const nextLink = addText(nextSlot, 'a', '下一题 →', 'feedback-next');
      nextLink.href = questionHref(activeRoute, activeRoute.index + 1);
    } else if (activeRoute.isQuiz) {
      const summaryBtn = addText(nextSlot, 'button', '查看自测结果 →', 'text-button feedback-next');
      summaryBtn.type = 'button';
      summaryBtn.onclick = renderQuizSummary;
    }
  }
}

function navigate(focusHeading = false) {
  resetTutorView();
  const previous = activeRoute;
  const route = readRoute();
  activeRoute = route;
  ui['bank-view'].hidden = Boolean(route);
  ui['focus-view'].hidden = !route;
  ui['review-summary'].hidden = true;
  ui['mock-storage-status'].hidden = !savingFailed || !route?.isMock;
  if (route) {
    if (!route.isQuiz && !route.isReview && !route.isWorkbook) {
      try { localStorage.setItem(lastRouteKey, `#${route.group}/${route.problem.id}`); } catch { /* ignore */ }
    }
    const key = route.isMock ? mockPadKey(quizState.id, route.problem.id)
      : route.isQuiz ? `quiz:${quizState.startedAt}:${route.problem.id}` : `practice:${route.problem.id}`;
    const switched = padKey !== key;
    if (switched) {
      clearPhoto();
      switchPadDraft(key);
      ui['pad-question'].open = true;
    }
    activeProblem = route.problem;
    if (route.isWorkbook && homeworkRecord(activeProblem.id).help) markHelp(activeProblem.id, homeworkRecord(activeProblem.id).help);
    if (route.isMock) {
      if (!quizState.finished) quizState.elapsed = Math.max(0, Math.floor((Date.now() - quizState.startedAt) / 1000));
      if (!quizState.finished && quizState.elapsed >= MOCK_DURATION_SEC) {
        finalizeMock('timeout');
        route.showSummary = true;
      }
      saveMockAttempt();
      history.replaceState(null, '', mockHref(quizState, route.showSummary ? 'result' : route.index));
      if (!quizState.finished) startSessionTimer();
      if (!quizState.finished || route.showSummary) syncExam(quizState);
    } else if (!route.isQuiz) stopQuizTimer();
    else if (!quizState.finished && !quizState.timerId) startSessionTimer();
    ui['load-sample'].hidden = activeProblem.id !== sample.problemId || route.isMock;
    ui['tab-photo'].hidden = Boolean(route.isMock);
    setSubmitMode(route.isWorkbook ? (previous?.isWorkbook ? submitMode : 'draw') : switched ? 'text' : submitMode);
    renderQuizBar();
    renderWorkbookNavigation(route);
    renderFocusNavigation(route);
    renderProblem();
    if (route.isWorkbook && !activePhoto && !ui['preview-image'].getAttribute('src')) restoreHomeworkPhoto(route.problem);
    ui['problem-panel'].inert = Boolean(route.isWorkbook && !workbookReady);
    if (route.isReview && route.showSummary) renderReviewSummary();
    if (route.isMock && route.showSummary) renderQuizSummary();
  } else {
    stopQuizTimer();
    clearPhoto();
    closeFloatingPad();
    switchPadDraft(null);
    activeProblem = undefined;
    refreshFollowup();
    renderBank();
    renderQuestionResults();
    const target = { '#spot-section': ui['spot-section'], '#homework': ui.homework, '#mock-section': ui['mock-section'], '#all-questions-title': ui['all-questions-title'] }[location.hash];
    selectCatalog(target ?? ui['catalog-title']);
  }
  if (focusHeading) {
    window.scrollTo(0, 0);
    document.getElementById(route ? 'problem-title' : 'bank-title')?.focus({ preventScroll: true });
  }
}

// Keyboard shortcuts
document.addEventListener('keydown', (event) => {
  if (!activeRoute || ui['backup-dialog']?.open) return;
  const tag = document.activeElement?.tagName;
  const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if ((event.altKey || !inInput) && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    const dir = event.key === 'ArrowLeft' ? -1 : 1;
    const nextIdx = activeRoute.index + dir;
    if (nextIdx >= 0 && nextIdx < activeRoute.questions.length) {
      event.preventDefault();
      location.hash = questionHref(activeRoute, nextIdx);
    }
  }
});

// Bookmark & Quiz controls
ui['toggle-star'].addEventListener('click', () => {
  if (!activeProblem) return;
  if (starred.has(activeProblem.id)) starred.delete(activeProblem.id);
  else starred.add(activeProblem.id);
  saveIdSet(starKey, starred);
  updateStarButton();
  showProgress();
});

ui['start-quiz']?.addEventListener('click', () => startQuizSession(true));
ui['start-smart-mock']?.addEventListener('click', () => startMockSession('smart'));
ui['toggle-all-papers']?.addEventListener('click', () => {
  showAllPapers = !showAllPapers;
  renderPaperGrid();
});
ui['toggle-flag']?.addEventListener('click', () => {
  if (!activeProblem || !mockInProgress() || deadlinePassed()) return;
  if (quizState.flagged.has(activeProblem.id)) quizState.flagged.delete(activeProblem.id);
  else quizState.flagged.add(activeProblem.id);
  saveMockAttempt();
  updateStarButton();
  renderQuizBar();
});
ui['quiz-timer']?.addEventListener('click', () => {
  if (!mockInProgress() || deadlinePassed()) return;
  quizState.countdown = !quizState.countdown;
  saveMockAttempt();
  updateTimerDisplay();
});
ui['finish-quiz'].addEventListener('click', finishCurrentQuiz);

// Progress Backup Modal
function updateBackupModal() {
  resetConfirmArmed = false;
  ui['reset-progress'].textContent = '清空本浏览器全部记录';
  ui['backup-status'].textContent = '';
  ui['backup-status'].classList.remove('error');
  ui['include-homework'].checked = false;
  ui['include-homework'].disabled = !workbookReady;
  ui['backup-summary'].textContent = `已做对 ${solved.size} 题 · 待重做 ${wrong.size} 题 · 收藏 ${starred.size} 题 · 模考 ${mockRecords.size} 份 · 批改反馈 ${feedbackRecords.length} 条`;
}

ui['open-backup'].addEventListener('click', () => {
  updateBackupModal();
  if (typeof ui['backup-dialog'].showModal === 'function') ui['backup-dialog'].showModal();
  else ui['backup-dialog'].setAttribute('open', '');
});
ui['close-backup'].addEventListener('click', () => ui['backup-dialog'].close());
ui['backup-dialog'].addEventListener('click', (event) => { if (event.target === ui['backup-dialog']) ui['backup-dialog'].close(); });

ui['export-progress'].addEventListener('click', () => {
  const payload = { version: 4, exportedAt: new Date().toISOString(), solved: [...solved], wrong: [...wrong], partial: [...partial],
    study: [...studyRecords.values()], starred: [...starred], mocks: retainMockRecords(), legacyMockScores: normalizeLegacyScores(mockScores), feedback: feedbackRecords };
  if (ui['include-homework'].checked) payload.homework = [...workbookRecords.values()];
  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `weijin-progress-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  ui['backup-status'].classList.remove('error');
  ui['backup-status'].textContent = '已导出进度文件。';
});

ui['import-progress'].addEventListener('click', () => ui['import-progress-file'].click());
ui['import-progress-file'].addEventListener('change', async () => {
  const file = ui['import-progress-file'].files[0];
  ui['import-progress-file'].value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data || typeof data !== 'object' || (data.version != null && ![1, 2, 3, 4].includes(data.version))
      || !['solved', 'wrong', 'partial', 'starred', 'mocks', 'feedback'].some((key) => Array.isArray(data[key]))) throw new Error('文件格式无效');
    const validIds = (arr) => Array.isArray(arr) ? arr.filter((id) => problemById.has(id)) : [];
    const restoredCount = await restoreWorkbookBackup(data.homework);
    mergeStudy(data.study);
    writeStorage(studyKey, [...studyRecords.values()]);
    for (const id of validIds(data.solved)) recordProblemResult(id, 'correct', null);
    for (const id of validIds(data.wrong)) { if (!solved.has(id)) wrong.add(id); }
    for (const id of validIds(data.partial)) { if (!solved.has(id)) recordProblemResult(id, 'partial', null); }
    for (const id of validIds(data.starred)) starred.add(id);
    for (const [id, restored] of mapMockRecords(data.mocks)) {
      const current = mockRecords.get(id);
      if (!current || (!current.finished && restored.finished)) mockRecords.set(id, restored);
    }
    const legacy = normalizeLegacyScores(mockScores);
    for (const [id, record] of Object.entries(normalizeLegacyScores(data.legacyMockScores))) {
      if (!legacy[id] || legacy[id].score < record.score) legacy[id] = record;
    }
    mockScores = legacy;
    const byId = new Map([...normalizeFeedback(data.feedback), ...feedbackRecords].map((record) => [record.id, record]));
    feedbackRecords = normalizeFeedback([...byId.values()]);
    const written = [writeStorage(mockRecordsKey, retainMockRecords()), writeStorage(mockScoresKey, mockScores),
      writeStorage(feedbackKey, feedbackRecords)].every(Boolean);
    saveProblemResults(); saveIdSet(starKey, starred);
    renderBank(); renderQuestionResults(); updateBackupModal();
    ui['backup-status'].textContent = written ? '已合并进度、模考和反馈。' + (data.homework ? '新增作业 ' + restoredCount + ' 题，已有作业保留。' : '') : '已载入本页，浏览器未能保存全部记录，请重新导出备份。';
  } catch (err) {
    ui['backup-status'].classList.add('error');
    ui['backup-status'].textContent = `导入失败：${err.message || '请检查 JSON 文件'}`;
  }
});

ui['reset-progress'].addEventListener('click', async () => {
  if (!resetConfirmArmed) { resetConfirmArmed = true; ui['reset-progress'].textContent = '再次点击确认清空全部记录'; return; }
  solved.clear(); wrong.clear(); partial.clear(); starred.clear();
  mockRecords.clear(); mockScores = {}; feedbackRecords = []; reviewRun = null;
  studyRecords.clear();
  studyHelp.clear();
  repairDrafts.clear();
  for (const thread of tutorThreads.values()) stopTutor(thread);
  tutorThreads.clear();
  answerDrafts.clear();
  answerRevisions.clear();
  padSubmissions.clear();
  photoFeedbackByKey.clear();
  followupThreads.clear();
  switchPadDraft(null);
  padDrafts.clear();
  stopQuizTimer();
  quizState = null;
  saveProblemResults(); saveIdSet(starKey, starred);
  try {
    for (const key of [studyKey, lastRouteKey, mockRecordsKey, mockScoresKey, feedbackKey, reviewRunKey]) localStorage.removeItem(key);
  } catch { /* Storage unavailable. */ }
  renderBank(); renderQuestionResults(); updateBackupModal();
  const cleared = await clearWorkbookStorage();
  ui['backup-status'].textContent = cleared ? '已清空本浏览器的全部记录。' : '常规进度已清空，浏览器未能清空作业库。';
});

const padShell = ui['scratchpad-shell'];
const padViewport = ui['pad-viewport'];
const padPaper = ui['pad-paper'];
const padCanvas = ui['scratchpad-canvas'];
const padCtx = padCanvas.getContext('2d');
const padWidth = padCanvas.width;
const padHeight = padCanvas.height;
const padPenOnlyKey = 'weijin.math-practice.pen-only.v1';
const padEraserSizeKey = 'weijin.math-practice.eraser-size.v1';
const padEraserSize = ui['pad-eraser-size'];
const padEraserGuide = ui['pad-eraser-guide'];
const savedPadEraserSize = readStorage(padEraserSizeKey, null);
if (Number.isFinite(savedPadEraserSize)) padEraserSize.value = savedPadEraserSize;
const padDrafts = new Map();
let padKey = null;
let padTool = 'pen';
let padColor = '#1d2939';
let padLineWidth = 2;
let padPenOnly = readStorage(padPenOnlyKey, false) === true;
let padGesture = null;
let padSpaceHeld = false;
let padStrokes = [];
let padUndo = [];
let padSelection = new Set();
let padSelectionBox = null;
let padFrame = 0;
let padScale = 1;
let padOffsetX = 0;
let padOffsetY = 0;
const padTouches = new Map();
let padTouchStart = null;

function applyPadTransform() {
  padPaper.style.transform = `translate(${padOffsetX}px, ${padOffsetY}px) scale(${padScale})`;
  ui['pad-zoom-label'].textContent = `${Math.round(padScale * 100)}%`;
}

function isPadEraser(tool) {
  return tool === 'eraser' || tool === 'stroke';
}

function hidePadEraserGuide() {
  padEraserGuide.toggleAttribute('hidden', true);
}

function updatePadEraserGuide(event) {
  if (padGesture && padGesture.id !== event.pointerId) return;
  const gesture = padGesture;
  if (!isPadEraser(gesture?.type ?? padTool) || (!gesture && padSpaceHeld)
    || (padPenOnly && event.pointerType !== 'pen') || (event.pointerType === 'touch' && !gesture)
    || (activeRoute?.isMock && quizState.finished)) {
    hidePadEraserGuide();
    return;
  }
  const paper = padPaper.getBoundingClientRect();
  const viewport = padViewport.getBoundingClientRect();
  const { clientX: x, clientY: y } = event;
  if (x < Math.max(paper.left, viewport.left) || x >= Math.min(paper.right, viewport.right)
    || y < Math.max(paper.top, viewport.top) || y >= Math.min(paper.bottom, viewport.bottom)) {
    hidePadEraserGuide();
    return;
  }
  const point = gesture?.raw ?? padPoint(event, paper, { type: padTool, eraserRadius: padEraserSize.valueAsNumber / 2 });
  padEraserGuide.setAttribute('cx', point.x);
  padEraserGuide.setAttribute('cy', point.y);
  padEraserGuide.setAttribute('r', point.r);
  padEraserGuide.removeAttribute('hidden');
}

function updatePadEraserSizeLabel() {
  const diameter = padEraserSize.value;
  ui['pad-eraser-size-label'].textContent = `${diameter} px`;
  padEraserSize.setAttribute('aria-valuetext', `${diameter} 像素`);
}

// Render in paper coordinates while keeping the actual bitmap sharp on high-density displays.
const padPixelRatio = Math.min(Math.max(2, window.devicePixelRatio || 1), 4096 / Math.max(padWidth, padHeight));
padCanvas.width = Math.round(padWidth * padPixelRatio);
padCanvas.height = Math.round(padHeight * padPixelRatio);
padCtx.setTransform(padCanvas.width / padWidth, 0, 0, padCanvas.height / padHeight, 0, 0);

function makePadExport(strokes = padStrokes) {
  const box = padInk.bounds(strokes.flatMap((stroke) => stroke.paths));
  const edge = 24;
  const width = box.right - box.left + edge * 2;
  const height = box.bottom - box.top + edge * 2;
  const scale = Math.min(padPixelRatio, 2400 / Math.max(width, height));
  const image = document.createElement('canvas');
  image.width = Math.ceil(width * scale);
  image.height = Math.ceil(height * scale);
  const context = image.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, image.width, image.height);
  context.setTransform(scale, 0, 0, scale, (edge - box.left) * scale, (edge - box.top) * scale);
  for (const stroke of strokes) padInk.draw(context, stroke.color, stroke.paths);
  return image;
}

function renderPadInk() {
  padCtx.clearRect(0, 0, padWidth, padHeight);
  const moving = padGesture?.type === 'move' ? padGesture : null;
  for (const stroke of padGesture?.preview ?? padStrokes) {
    const selected = moving && padSelection.has(stroke);
    if (selected) { padCtx.save(); padCtx.translate(moving.dx, moving.dy); }
    padInk.draw(padCtx, stroke.color, stroke.paths);
    if (selected) padCtx.restore();
  }
}

function queuePadRender() {
  if (padFrame) return;
  padFrame = requestAnimationFrame(() => {
    padFrame = 0;
    renderPadInk();
  });
}

function updatePadSelection(selection, dx = 0, dy = 0) {
  if (selection !== padSelection) {
    padSelection = selection;
    padSelectionBox = selection.size ? padInk.bounds([...selection].flatMap((stroke) => stroke.paths)) : null;
  }
  const outline = ui['pad-selection-outline'];
  outline.toggleAttribute('hidden', !padSelectionBox);
  if (!padSelectionBox) return;
  const { left, top, right, bottom } = padSelectionBox;
  outline.setAttribute('x', left + dx - 7);
  outline.setAttribute('y', top + dy - 7);
  outline.setAttribute('width', right - left + 14);
  outline.setAttribute('height', bottom - top + 14);
}

function updatePadControls() {
  const locked = activeRoute?.isMock && quizState.finished;
  ui['pad-undo'].disabled = Boolean(locked) || !padUndo.length;
  ui['pad-clear'].disabled = Boolean(locked) || !padStrokes.length;
  ui['pad-preview'].disabled = !padStrokes.length;
  ui['pad-preview'].hidden = Boolean(activeRoute?.isMock);
  const pending = padSubmissions.get(padKey)?.pending;
  ui['pad-to-upload'].disabled = Boolean(locked || pending || (!liveGrading && !activeProblem?.workbook) || !padStrokes.length);
}

function saveWorkbookInk() {
  if (activeProblem?.workbook) {
    saveHomework(activeProblem.id, { strokes: padStrokes, inkRevision: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) });
  }
}

function commitPadInk(strokes) {
  if (strokes === padStrokes) return;
  padUndo.push(padStrokes);
  if (padUndo.length > 40) padUndo.shift();
  padStrokes = strokes;
  saveWorkbookInk();
  updatePadControls();
}

function dismissPadGesture() {
  const id = padGesture?.id;
  padGesture = null;
  hidePadEraserGuide();
  if (id != null && padViewport.hasPointerCapture(id)) padViewport.releasePointerCapture(id);
  cancelPadTouches();
  cancelAnimationFrame(padFrame);
  padFrame = 0;
  ui['pad-lasso-outline'].removeAttribute('points');
  updatePadSelection(new Set());
  renderPadInk();
}

function switchPadDraft(key) {
  if (key === padKey) return;
  if (padKey && (padStrokes.length || padUndo.length)) {
    padDrafts.delete(padKey);
    padDrafts.set(padKey, { strokes: padStrokes, undo: padUndo, scale: padScale, x: padOffsetX, y: padOffsetY });
    if (padDrafts.size > 48) padDrafts.delete(padDrafts.keys().next().value);
  }
  dismissPadGesture();
  padKey = key;
  const saved = padDrafts.get(key);
  padDrafts.delete(key);
  const homeworkId = key?.startsWith('practice:hw-') ? key.slice('practice:'.length) : null;
  padStrokes = saved?.strokes ?? (homeworkId ? homeworkRecord(homeworkId).strokes : []) ?? [];
  padUndo = saved?.undo ?? [];
  padScale = saved?.scale ?? 1;
  padOffsetX = saved?.x ?? 0;
  padOffsetY = saved?.y ?? 0;
  applyPadTransform();
  renderPadInk();
}

function updatePadInputMode() {
  ui['pad-pen-only'].setAttribute('aria-pressed', String(padPenOnly));
  const tip = {
    lasso: '圈住笔迹，再从选框内拖动。',
    eraser: '擦除圆圈覆盖的笔迹。',
    stroke: '圆圈碰到笔迹时，擦除整笔。',
  }[padTool];
  const pointerTip = padPenOnly ? '手写笔作答，单指平移，双指缩放。' : '';
  ui['pad-mode-note'].textContent = [tip, pointerTip].filter(Boolean).join(' ') || '支持手写笔压感。';
}

function setPadTool(tool) {
  if (padGesture) dismissPadGesture();
  cancelPadTouches();
  if (tool !== 'lasso') updatePadSelection(new Set());
  padTool = tool;
  hidePadEraserGuide();
  const erasing = isPadEraser(tool);
  ui['pad-eraser-settings'].hidden = !erasing;
  for (const [id, active] of [['pen', tool === 'pen'], ['pan', tool === 'pan'],
    ['lasso', tool === 'lasso'], ['eraser', erasing]]) {
    ui['pad-' + id].classList.toggle('active', active);
    ui['pad-' + id].setAttribute('aria-pressed', String(active));
  }
  padViewport.classList.toggle('panning', tool === 'pan' || padSpaceHeld);
  updatePadInputMode();
}

function closeFloatingPad() {
  padShell.classList.remove('is-floating', 'is-fullscreen');
  for (const style of ['left', 'top', 'right', 'bottom', 'width', 'height']) padShell.style[style] = '';
  ui['pad-float'].textContent = '悬浮';
  ui['pad-fullscreen'].textContent = '全屏';
}

function toggleFloatingPad(forceOpen = false) {
  setSubmitMode('draw');
  const willFloat = forceOpen || !padShell.classList.contains('is-floating');
  closeFloatingPad();
  padShell.classList.toggle('is-floating', willFloat);
  ui['pad-float'].textContent = willFloat ? '还原' : '悬浮';
}

function padPoint(event, rect, gesture, ending = false) {
  const pressure = event.pointerType === 'pen' && Number.isFinite(event.pressure)
    ? Math.max(0, Math.min(1, event.pressure)) : 0.5;
  const radius = gesture.type === 'pen'
    ? (ending && !pressure ? gesture.raw?.r : undefined) ?? padLineWidth * (0.26 + 0.49 * Math.sqrt(pressure))
    : gesture.eraserRadius ?? 0;
  return {
    x: Math.max(0, Math.min(padWidth, (event.clientX - rect.left) / padScale)),
    y: Math.max(0, Math.min(padHeight, (event.clientY - rect.top) / padScale)),
    r: radius,
  };
}

function updatePadGesture(event, ending = false) {
  const gesture = padGesture;
  const { type, trace } = gesture;
  if (type === 'pan') {
    setPannedPadView(padScale, gesture.ox + event.clientX - gesture.x, gesture.oy + event.clientY - gesture.y);
    return;
  }
  const rect = padPaper.getBoundingClientRect();
  if (type === 'move') {
    const { left, top, right, bottom } = padSelectionBox;
    gesture.dx = Math.max(-left, Math.min(padWidth - right, (event.clientX - gesture.x) / padScale));
    gesture.dy = Math.max(-top, Math.min(padHeight - bottom, (event.clientY - gesture.y) / padScale));
    updatePadSelection(padSelection, gesture.dx, gesture.dy);
    queuePadRender();
    return;
  }
  const samples = event.getCoalescedEvents?.() ?? [];
  const start = trace.length;
  for (const sample of [...samples, event]) {
    const point = padPoint(sample, rect, gesture, ending);
    const last = gesture.raw;
    if (point.x === last.x && point.y === last.y && Math.abs(point.r - last.r) < 0.01) continue;
    if (type === 'pen') padInk.appendCurve(trace, trace.at(-1), last, padInk.mix(last, point, 0.5));
    else trace.push(point);
    gesture.raw = point;
  }
  if (type === 'pen') {
    if (ending) padInk.appendCurve(trace, trace.at(-1), gesture.raw, gesture.raw);
    if (trace.length > start) padInk.draw(padCtx, gesture.color, [trace.slice(start - 1)]);
  } else if (type === 'lasso') {
    ui['pad-lasso-outline'].setAttribute('points', trace.map(({ x, y }) => `${x},${y}`).join(' '));
  } else if (type === 'stroke' && trace.length > start) {
    gesture.preview = padInk.erase(gesture.preview, trace.slice(start - 1), true);
    queuePadRender();
  } else if (type === 'eraser' && trace.length > start) {
    padCtx.globalCompositeOperation = 'destination-out';
    padInk.draw(padCtx, '#000', [trace.slice(start - 1)]);
    padCtx.globalCompositeOperation = 'source-over';
  }
}

function finishPadGesture(event) {
  if (padGesture?.id !== event.pointerId) return;
  const gesture = padGesture;
  if (event.type !== 'pointerup') { dismissPadGesture(); return; }
  updatePadGesture(event, true);
  padGesture = null;
  const { type, trace } = gesture;
  if (type === 'pen') commitPadInk([...padStrokes, padInk.stroke(gesture.color, [trace])]);
  else if (type === 'eraser') commitPadInk(padInk.erase(padStrokes, trace, false));
  else if (type === 'stroke') commitPadInk(gesture.preview);
  else if (type === 'lasso') {
    ui['pad-lasso-outline'].removeAttribute('points');
    updatePadSelection(trace.length >= 3 ? padInk.lasso(padStrokes, trace) : new Set());
  } else if (type === 'move' && (gesture.dx || gesture.dy)) {
    const moved = new Set();
    const strokes = padStrokes.map((stroke) => {
      if (!padSelection.has(stroke)) return stroke;
      const shifted = padInk.translate(stroke, gesture.dx, gesture.dy);
      moved.add(shifted);
      return shifted;
    });
    commitPadInk(strokes);
    updatePadSelection(moved);
  }
  if (type !== 'pen' && type !== 'pan') queuePadRender();
}

function cancelPadTouches() {
  const pointers = [...padTouches.keys()];
  padTouches.clear();
  padTouchStart = null;
  for (const id of pointers) {
    if (padViewport.hasPointerCapture(id)) padViewport.releasePointerCapture(id);
  }
}

function padTouchGeometry() {
  const [first, second] = padTouches.values();
  const rect = padViewport.getBoundingClientRect();
  return {
    x: (second ? (first.x + second.x) / 2 : first.x) - rect.left,
    y: (second ? (first.y + second.y) / 2 : first.y) - rect.top,
    distance: second ? Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)) : 1,
  };
}

function rebasePadTouches() {
  padTouchStart = padTouches.size
    ? { ...padTouchGeometry(), scale: padScale, ox: padOffsetX, oy: padOffsetY }
    : null;
}

function trackPadTouch(event) {
  padTouches.set(event.pointerId, { x: event.clientX, y: event.clientY });
}

function movePadTouches(event) {
  trackPadTouch(event);
  const { x, y, distance } = padTouchGeometry();
  const start = padTouchStart;
  const next = clampPadScale(start.scale * distance / start.distance);
  const ratio = next / start.scale;
  setPannedPadView(next, x - (start.x - start.ox) * ratio, y - (start.y - start.oy) * ratio);
}

function setPannedPadView(scale, x, y) {
  padScale = scale;
  padOffsetX = Math.max(Math.min(0, padViewport.clientWidth - padWidth * scale) - 52, Math.min(52, x));
  padOffsetY = Math.max(Math.min(0, padViewport.clientHeight - padHeight * scale) - 52, Math.min(52, y));
  applyPadTransform();
}

padViewport.addEventListener('pointerdown', (event) => {
  if (padPenOnly && event.pointerType === 'touch') {
    if (padGesture || padTouches.size >= 2) return;
    hidePadEraserGuide();
    event.preventDefault();
    padViewport.setPointerCapture(event.pointerId);
    trackPadTouch(event);
    rebasePadTouches();
    return;
  }
  if (event.pointerType === 'pen') cancelPadTouches();
  if (padGesture?.type === 'pan' && padGesture.pointer === 'touch' && event.pointerType === 'pen') dismissPadGesture();
  if (padGesture || (event.button !== 0 && event.button !== 1)) return;
  const usePan = padTool === 'pan' || padSpaceHeld || event.button === 1;
  if (!usePan && ((padPenOnly && event.pointerType !== 'pen') || (activeRoute?.isMock && quizState.finished))) return;
  const paperRect = padPaper.getBoundingClientRect();
  if (!usePan && (event.clientX < paperRect.left || event.clientX > paperRect.right
    || event.clientY < paperRect.top || event.clientY > paperRect.bottom)) return;
  if (padFrame) {
    cancelAnimationFrame(padFrame);
    padFrame = 0;
    renderPadInk();
  }
  event.preventDefault();
  if (event.pointerType === 'mouse') padViewport.focus({ preventScroll: true });
  padViewport.setPointerCapture(event.pointerId);
  const gesture = { id: event.pointerId, pointer: event.pointerType, type: usePan ? 'pan' : padTool, x: event.clientX, y: event.clientY,
    ox: padOffsetX, oy: padOffsetY, dx: 0, dy: 0, color: padColor, eraserRadius: padEraserSize.valueAsNumber / 2 };
  padGesture = gesture;
  if (usePan) {
    hidePadEraserGuide();
    return;
  }
  const point = padPoint(event, paperRect, gesture);
  gesture.trace = [point];
  gesture.raw = point;
  if (isPadEraser(gesture.type)) updatePadEraserGuide(event);
  const box = padSelectionBox;
  if (gesture.type === 'lasso') {
    if (box && point.x >= box.left - 7 && point.x <= box.right + 7
      && point.y >= box.top - 7 && point.y <= box.bottom + 7) gesture.type = 'move';
    else updatePadSelection(new Set());
  } else if (gesture.type === 'pen') padInk.draw(padCtx, padColor, [gesture.trace]);
  else if (gesture.type === 'stroke') {
    gesture.preview = padInk.erase(padStrokes, gesture.trace, true);
    queuePadRender();
  } else {
    padCtx.globalCompositeOperation = 'destination-out';
    padInk.draw(padCtx, '#000', [gesture.trace]);
    padCtx.globalCompositeOperation = 'source-over';
  }
});

padViewport.addEventListener('pointermove', (event) => {
  if (padTouches.has(event.pointerId)) movePadTouches(event);
  else if (padGesture?.id === event.pointerId) updatePadGesture(event);
  updatePadEraserGuide(event);
});
padViewport.addEventListener('pointerenter', updatePadEraserGuide);
padViewport.addEventListener('pointerleave', (event) => {
  if (!padGesture || padGesture.id === event.pointerId) hidePadEraserGuide();
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  padViewport.addEventListener(type, (event) => {
    if (padTouches.delete(event.pointerId)) rebasePadTouches();
    else finishPadGesture(event);
    if (type === 'pointerup') updatePadEraserGuide(event);
  });
}

function clampPadScale(scale) {
  return Math.min(2.2, Math.max(0.5, scale));
}

function changePadScale(scale, x = 0, y = 0) {
  const next = clampPadScale(scale);
  padOffsetX = x - (x - padOffsetX) * next / padScale;
  padOffsetY = y - (y - padOffsetY) * next / padScale;
  padScale = next;
  applyPadTransform();
  rebasePadTouches();
}

padViewport.addEventListener('wheel', (event) => {
  event.preventDefault();
  if (padGesture || padTouches.size) return;
  if (event.ctrlKey || event.metaKey) {
    const rect = padViewport.getBoundingClientRect();
    changePadScale(padScale * (event.deltaY < 0 ? 1.12 : 0.9), event.clientX - rect.left, event.clientY - rect.top);
  } else {
    setPannedPadView(padScale, padOffsetX - event.deltaX, padOffsetY - event.deltaY);
  }
  updatePadEraserGuide(event);
}, { passive: false });

padViewport.addEventListener('keydown', (event) => {
  if (event.code !== 'Space') return;
  event.preventDefault();
  padSpaceHeld = true;
  if (!padGesture) hidePadEraserGuide();
  padViewport.classList.add('panning');
});
function releasePadSpace() {
  padSpaceHeld = false;
  padViewport.classList.toggle('panning', padTool === 'pan');
}
padViewport.addEventListener('blur', releasePadSpace);
window.addEventListener('keyup', (event) => { if (event.code === 'Space') releasePadSpace(); });

for (const tool of ['pen', 'pan', 'lasso']) ui['pad-' + tool].addEventListener('click', () => setPadTool(tool));
ui['pad-eraser'].addEventListener('click', () => setPadTool(ui['pad-eraser-kind'].value));
ui['pad-eraser-kind'].addEventListener('change', () => setPadTool(ui['pad-eraser-kind'].value));
padEraserSize.addEventListener('input', updatePadEraserSizeLabel);
padEraserSize.addEventListener('change', () => writeStorage(padEraserSizeKey, padEraserSize.valueAsNumber));
ui['pad-pen-only'].addEventListener('click', () => {
  cancelPadTouches();
  padPenOnly = !padPenOnly;
  hidePadEraserGuide();
  writeStorage(padPenOnlyKey, padPenOnly);
  updatePadInputMode();
});
ui['pad-size'].addEventListener('change', () => { padLineWidth = Number(ui['pad-size'].value) || 2; setPadTool('pen'); });
document.querySelectorAll('.color-dot').forEach((dot) => {
  dot.addEventListener('click', () => {
    document.querySelector('.color-dot.active')?.classList.remove('active');
    dot.classList.add('active');
    padColor = dot.dataset.color;
    setPadTool('pen');
  });
});

ui['pad-zoom-in'].addEventListener('click', () => changePadScale(padScale + 0.15));
ui['pad-zoom-out'].addEventListener('click', () => changePadScale(padScale - 0.15));
ui['pad-center'].addEventListener('click', () => { padScale = 1; padOffsetX = 0; padOffsetY = 0; applyPadTransform(); });
ui['pad-undo'].addEventListener('click', () => {
  if (padGesture || !padUndo.length) return;
  padStrokes = padUndo.pop();
  saveWorkbookInk();
  updatePadSelection(new Set());
  renderPadInk();
  updatePadControls();
});
ui['pad-clear'].addEventListener('click', () => {
  if (padGesture || !padStrokes.length) return;
  commitPadInk([]);
  updatePadSelection(new Set());
  renderPadInk();
});
ui['pad-preview'].addEventListener('click', () => {
  if (padGesture || !padStrokes.length || activeRoute?.isMock) return;
  const key = padKey;
  const revision = activeProblem?.workbook ? homeworkRecord(activeProblem.id).inkRevision : undefined;
  makePadExport().toBlob((blob) => {
    if (!blob || key !== padKey) return;
    closeFloatingPad();
    selectPhoto(new File([blob], '手写草稿-' + activeProblem.id + '.png', { type: 'image/png' }), false, revision);
    setSubmitMode('photo');
    ui['pane-photo'].scrollIntoView({ block: 'nearest' });
    ui['tab-photo'].focus({ preventScroll: true });
  }, 'image/png');
});

ui['pad-float'].addEventListener('click', () => toggleFloatingPad());
ui['open-floating-pad'].addEventListener('click', () => toggleFloatingPad(true));
ui['pad-fullscreen'].addEventListener('click', () => {
  const expand = !padShell.classList.contains('is-fullscreen');
  closeFloatingPad();
  padShell.classList.toggle('is-fullscreen', expand);
  ui['pad-fullscreen'].textContent = expand ? '退出全屏' : '全屏';
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && (padShell.classList.contains('is-floating') || padShell.classList.contains('is-fullscreen'))) closeFloatingPad();
});

let padWindowDrag;
ui['pad-dragbar'].addEventListener('pointerdown', (event) => {
  if (padWindowDrag || !padShell.classList.contains('is-floating') || event.target.closest('button')) return;
  const rect = padShell.getBoundingClientRect();
  padWindowDrag = { id: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
  ui['pad-dragbar'].setPointerCapture(event.pointerId);
  padShell.style.right = 'auto';
  padShell.style.bottom = 'auto';
});
ui['pad-dragbar'].addEventListener('pointermove', (event) => {
  if (padWindowDrag?.id !== event.pointerId) return;
  const rect = padShell.getBoundingClientRect();
  padShell.style.left = `${Math.max(0, Math.min(window.innerWidth - rect.width, event.clientX - padWindowDrag.x))}px`;
  padShell.style.top = `${Math.max(0, Math.min(window.innerHeight - 64, event.clientY - padWindowDrag.y))}px`;
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  ui['pad-dragbar'].addEventListener(type, (event) => { if (padWindowDrag?.id === event.pointerId) padWindowDrag = null; });
}

applyPadTransform();
updatePadEraserSizeLabel();
updatePadInputMode();
ui['pad-to-upload'].addEventListener('click', submitPadAnswer);

// Manuscript upload & Bailian grading
function setStatus(message = '', error = false) {
  ui['upload-status'].textContent = message;
  ui['upload-status'].classList.toggle('error', error);
}

function clearPhoto() {
  activeRequest?.abort();
  activeRequest = undefined;
  if (activePhoto?.objectUrl) URL.revokeObjectURL(activePhoto.objectUrl);
  activePhoto = undefined;
  ui.manuscript.value = '';
  ui['preview-image'].removeAttribute('src');
  ui['upload-area'].hidden = false;
  ui['upload-preview'].hidden = true;
  ui['grade-image'].hidden = true;
  ui['grade-image'].disabled = false;
  ui['grade-image'].textContent = '提交批改';
  ui['image-feedback'].hidden = true;
  ui['image-feedback'].replaceChildren();
  setStatus();
}

function showPhoto(url, name) {
  ui['preview-image'].src = url;
  ui['preview-name'].textContent = name;
  ui['upload-area'].hidden = true;
  ui['upload-preview'].hidden = false;
}

function selectPhoto(file, builtIn = false, padRevision) {
  if (!file || mockInProgress()) return;
  if (!photoTypes.has(file.type) || file.size > maxImageBytes || file.size === 0) {
    setStatus('请选择 6 MB 以内的 JPG、PNG 或 WebP 图片。', true);
    ui.manuscript.value = '';
    return;
  }
  clearPhoto();
  activePhoto = { file, builtIn, padRevision, objectUrl: URL.createObjectURL(file) };
  showPhoto(activePhoto.objectUrl, builtIn ? '内置示例 · 第 129 题' : file.name);
  initPhotoActions();
}

function initPhotoActions() {
  if (!activePhoto?.file) return;
  ui['grade-image'].hidden = (!liveGrading && !activeProblem?.workbook) || Boolean(mockInProgress());
  ui['grade-image'].textContent = liveGrading ? '提交批改' : '保存手稿';
  setStatus(liveGrading ? '提交时，照片会发送给百炼用于批改。' : '照片已在本地预览。');
}

function drawSample() {
  const canvas = document.createElement('canvas');
  canvas.width = 660;
  canvas.height = 289;
  const pen = canvas.getContext('2d');
  pen.fillStyle = '#fff9e9';
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.strokeStyle = '#ddd8c0';
  for (let y = 46; y < 289; y += 42) { pen.beginPath(); pen.moveTo(0, y); pen.lineTo(660, y); pen.stroke(); }
  pen.strokeStyle = '#debda9'; pen.beginPath(); pen.moveTo(52, 0); pen.lineTo(52, 289); pen.stroke();
  pen.fillStyle = '#29364a';
  pen.font = 'italic 29px "Segoe Print", Georgia, "Microsoft YaHei", cursive';
  pen.fillText('第 129 题', 76, 75);
  sample.lines.forEach((line, index) => pen.fillText(`${index + 1}.  ${line}`, 76 + (index % 2) * 5, 120 + index * 42));
  return canvas;
}

function displaySample() {
  const canvas = drawSample();
  if (liveGrading) {
    const problem = activeProblem;
    canvas.toBlob((blob) => {
      if (activeProblem !== problem) return;
      if (!blob) { setStatus('无法生成示例图片。', true); return; }
      selectPhoto(new File([blob], '示例手稿-129.png', { type: 'image/png' }), true);
    }, 'image/png');
    return;
  }
  clearPhoto();
  showPhoto(canvas.toDataURL('image/png'), '内置示例 · 第 129 题');
  renderImageFeedback({ ...sample.result, quote: sample.transcription[1], transcription: sample.transcription }, true);
}

function renderImageFeedback(result, example = false) {
  const panel = ui['image-feedback'];
  panel.replaceChildren();
  if (example) addText(panel, 'p', '示例反馈', 'problem-source');
  renderProcessFeedback(panel, result, activeProblem);
  if (Array.isArray(result.transcription) && result.transcription.length) {
    const details = document.createElement('details');
    addText(details, 'summary', '查看手稿转写');
    const lines = document.createElement('ol');
    result.transcription.forEach((line) => addRich(lines, 'li', line));
    details.append(lines);
    panel.append(details);
  }
  if (!example && result.status === 'uncertain' && activePhoto) {
    const form = document.createElement('form');
    form.className = 'answer-form';
    const label = addText(form, 'label', '补充看不清的内容', 'answer-label');
    const input = document.createElement('input');
    input.required = true; input.maxLength = 300;
    label.append(input);
    const actions = addText(form, 'div', '', 'answer-actions');
    const button = addText(actions, 'button', '确认后重新批改', 'button button-outline');
    button.type = 'submit';
    form.addEventListener('submit', (event) => { event.preventDefault(); if (input.value.trim()) gradePhoto(input.value.trim()); });
    panel.append(form);
  }
  panel.hidden = false;
}

function photoData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取这张照片。'));
    reader.onload = () => {
      const dataUrl = reader.result;
      if (file.size <= 1.5 * 1024 * 1024) { resolve(dataUrl); return; }
      const img = new Image();
      img.onerror = () => resolve(dataUrl);
      img.onload = () => {
        const maxSide = 1800;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

async function requestGrading(body, signal) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop);
  const timeout = setTimeout(stop, ['exam-start','exam-finish','exam-result'].includes(body.action) ? 9000 : 82000);
  try {
    const response = await fetch('/api/grade', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal,
    });
    const result = await response.json();
    if (!response.ok || !result || typeof result !== 'object') throw new Error(result?.error || '服务暂未返回有效结果，请重试。');
    return result;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (controller.signal.aborted) throw new Error('请求超时，请稍后重试。');
    if (error instanceof SyntaxError || error instanceof TypeError) throw new Error('暂时无法连接 AI 服务。可以继续作答或查看本地提示。');
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', stop);
  }
}

function mockPadKey(attemptId, problemId) {
  return 'mock:' + attemptId + ':' + problemId;
}

function applyHandVerdict(problem, grade, revision, quiz) {
  if (problem.open || problem.steps || answerRevisions.get(problem.id) !== revision) return;
  const result = verdictStates[grade.verdict];
  if (!recordProblemResult(problem.id, result)) return;
  saveProblemResults();
  if (quiz && !quiz.finished) quiz.results.set(problem.id, result);
  if (activeProblem === problem && !activeRoute?.isMock) {
    const stem = ui['problem-stem-wrap'];
    renderProblemMeta(stem.querySelector('.problem-meta-row'), problem);
    ui['problem-form-wrap'].querySelector('.answer-feedback').hidden = true;
    renderQuizBar();
  }
}

function renderHandFeedback(panel, grade, problem) {
  if (!problem.open && !problem.steps) addText(panel, 'p', '手写作答 · ' + resultLabels[verdictStates[grade.verdict] ?? 'review'], 'hand-verdict');
  renderProcessFeedback(panel, grade, problem);
  if (Array.isArray(grade.transcription) && grade.transcription.length) {
    const details = addText(panel, 'details', '');
    addText(details, 'summary', '查看手稿转写');
    const list = addText(details, 'ol', '');
    grade.transcription.forEach((line) => addRich(list, 'li', line));
  }
}

function refreshPadSubmission() {
  const mock = activeRoute?.isMock;
  const problem = activeProblem;
  const hand = mock ? quizState.handwriting.get(problem.id) : null;
  const current = padSubmissions.get(padKey);
  const button = ui['pad-to-upload'];
  const status = ui['pad-submit-status'];
  const panel = ui['pad-feedback'];
  button.hidden = Boolean(mock && quizState.finished);
  button.textContent = current?.pending ? '正在提交…' : mock ? '提交本次作答'
    : problem.workbook && !liveGrading ? '保存手稿' : '提交手写作答';
  status.classList.toggle('error', Boolean(current?.error));
  if (current?.error) status.textContent = current.error;
  else if (current?.pending) status.textContent = '正在识别手稿并分析作答。';
  else if (mock && !quizState.finished && ['ready', 'sealed'].includes(hand?.state)) {
    status.textContent = quizState.textSelected.has(problem.id) ? '手写已分析，本题采用已提交的文字作答。' : '手写作答已提交，交卷后可查看分析。';
  } else if (mock && !quizState.finished && hand && liveGrading) status.textContent = '上次分析未保存，可重新提交手写作答。';
  else if (!liveGrading && !button.hidden && !problem.workbook) status.textContent = '连接批改服务后可提交手写作答。';
  else status.textContent = current?.message ?? '';
  panel.replaceChildren();
  const savedHand = problem.workbook ? homeworkRecord(problem.id).hand : null;
  const grade = mock ? (quizState.finished ? hand?.grade : null)
    : problem.workbook ? (savedHand?.source === 'pad' ? savedHand.grade : null) : current?.grade;
  panel.hidden = !grade;
  if (grade) renderHandFeedback(panel, grade, problem);
  updatePadControls();
  refreshFollowup();
}

function updateMockHand(attemptId, problem, hand, selection) {
  const current = quizState?.mode === 'mock' && quizState.id === attemptId ? quizState : null;
  const stored = mockRecords.get(attemptId);
  if (!stored) return;
  const handwriting = current?.handwriting ?? new Map(stored.handwriting);
  const textSelected = current?.textSelected ?? new Set(stored.textSelected);
  const results = current?.results ?? new Map(stored.results);
  const answers = current?.answers ?? new Map(stored.answers);
  if (selection === 'hand') textSelected.delete(problem.id);
  if (selection === 'text') textSelected.add(problem.id);
  handwriting.set(problem.id, hand);
  if ((current ?? stored).finished && (selection === 'text' || !textSelected.has(problem.id)) && results.get(problem.id) === 'review') {
    const result = gradeMockQuestion(problem, answers.get(problem.id), hand, textSelected.has(problem.id));
    results.set(problem.id, result);
    if (recordProblemResult(problem.id, result, true)) saveProblemResults();
  }
  if (current) saveMockAttempt(current);
  else {
    mockRecords.set(attemptId, { ...stored, handwriting: [...handwriting], textSelected: [...textSelected], results: [...results] });
    persistMockRecords();
  }
  if (current && activeRoute?.isMock) {
    if (current.finished && !ui['quiz-summary'].hidden) renderQuizSummary();
    else {
      renderQuizBar();
      if (current.finished && activeProblem === problem) {
        renderProblemMeta(ui['problem-stem-wrap'].querySelector('.problem-meta-row'), problem);
      }
    }
  } else if (!activeRoute) renderMockHistory();
}

async function submitPadAnswer() {
  if (deadlinePassed() || padGesture || !activeProblem || (!liveGrading && !activeProblem.workbook) || !padStrokes.length
    || (activeRoute?.isMock && quizState.finished) || padSubmissions.get(padKey)?.pending) return;
  const problem = activeProblem;
  const key = padKey;
  const attempt = activeRoute?.isMock ? quizState.id : null;
  const quiz = activeRoute?.isQuiz && !attempt ? quizState : null;
  const revision = Symbol();
  if (!attempt) answerRevisions.set(problem.id, revision);
  const submission = { pending: true };
  const oldHand = attempt ? quizState.handwriting.get(problem.id) : null;
  const wasText = attempt && quizState.textSelected.has(problem.id);
  padSubmissions.delete(key);
  padSubmissions.set(key, submission);
  if (padSubmissions.size > 64) {
    const oldest = [...padSubmissions].find(([, entry]) => !entry.pending);
    if (oldest) padSubmissions.delete(oldest[0]);
  }
  if (attempt) updateMockHand(attempt, problem, { state: 'pending', grade: null }, 'hand');
  refreshPadSubmission();
  try {
    const image = makePadExport();
    const photo = image.toDataURL('image/png');
    if (photo.length > Math.ceil(maxImageBytes * 4 / 3)) throw new Error('手写图片超过 6 MB，请缩小作答范围后重试。');
    const homeworkHand = problem.workbook
      ? { photo, source: 'pad', revision: homeworkRecord(problem.id).inkRevision, grade: null } : null;
    if (homeworkHand) {
      const saved = await saveHomework(problem.id, { hand: homeworkHand, chat: null });
      if (!liveGrading) {
        submission.pending = false;
        submission.message = saved ? '手稿已保存，可随本组作业导出。' : '手稿暂存于本页，请在离开前导出。';
        return;
      }
    }
    if (attempt) {
      if (!tutorLive) throw new Error('请将服务端更新至 1.5 后提交模考手稿。');
      await examTransition;
      const { receipt } = await requestGrading({ id: problem.id, photo, attemptId: attempt, action: 'exam-grade' });
      if (padSubmissions.get(key) !== submission) return;
      if (typeof receipt !== 'string' || !receipt) throw new Error('未收到手稿回执，请重试。');
      submission.pending = false;
      updateMockHand(attempt, problem, { state: 'sealed', receipt });
      if (mockRecords.get(attempt)?.finished) restoreExamGrades(attempt);
      return;
    }
    const grade = await requestGrading({ id: problem.id, photo });
    if (padSubmissions.get(key) !== submission) return;
    const normalized = normalizeGrade(problem.id, grade);
    if (!normalized) throw new Error('批改服务未返回可用的反馈，请重试。');
    submission.pending = false;
    if (homeworkHand) {
      if (homeworkRecord(problem.id).hand !== homeworkHand) return;
      const saved = await saveHomework(problem.id, { hand: { ...homeworkHand, grade } });
      submission.message = saved ? '手稿和 AI 评价已保存。' : '批改已返回，请在离开前导出作业。';
    } else {
      submission.grade = grade;
      submission.gradedAt = Date.now();
      const saved = keepFeedback(problem, 'pad', normalized);
      submission.message = saved ? '手写反馈已保存。' : '手写反馈已返回，浏览器存储空间不足。';
      applyHandVerdict(problem, normalized, revision, quiz);
    }
  } catch (error) {
    if (padSubmissions.get(key) !== submission) return;
    submission.pending = false;
    submission.error = error.message || '批改失败，请重试。';
    if (attempt) updateMockHand(attempt, problem, oldHand?.state === 'ready' ? oldHand : { state: 'failed', grade: null }, wasText ? 'text' : undefined);
  } finally {
    if (padKey === key && activeProblem === problem) refreshPadSubmission();
  }
}

function restoreHomeworkPhoto(problem) {
  const hand = homeworkRecord(problem.id).hand;
  if (hand?.source !== 'photo') return;
  showPhoto(hand.photo, '已保存手稿');
  if (hand.grade) renderImageFeedback(hand.grade);
  setStatus(hand.grade ? '已保存本次手稿和 AI 评价。' : '手稿已保存。');
}

async function gradePhoto(clarification = '') {
  if ((!liveGrading && !activeProblem?.workbook) || !activePhoto?.file || activeRequest || mockInProgress()) return;
  const request = new AbortController();
  const problem = activeProblem;
  const { file, builtIn, padRevision } = activePhoto;
  const key = padKey;
  const quiz = activeRoute?.isQuiz ? quizState : null;
  const revision = Symbol();
  if (!builtIn) answerRevisions.set(problem.id, revision);
  activeRequest = request;
  ui['grade-image'].disabled = true;
  ui['grade-image'].textContent = '正在批改…';
  setStatus('正在识别手稿并检查推导。');
  try {
    const photo = await photoData(file);
    if (activeRequest !== request) return;
    const homeworkHand = problem.workbook ? { photo, source: 'photo', revision: padRevision, grade: null } : null;
    if (homeworkHand) {
      const saved = await saveHomework(problem.id, { hand: homeworkHand, chat: null });
      if (activeRequest !== request) return;
      refreshFollowup();
      if (!liveGrading) {
        setStatus(saved ? '手稿已保存，可随本组作业导出。' : '手稿暂存于本页，请在离开前导出。');
        return;
      }
    }
    const body = await requestGrading({ id: problem.id, photo, clarification }, request.signal);
    if (activeRequest === request) {
      if (homeworkHand && homeworkRecord(problem.id).hand !== homeworkHand) return;
      const saved = homeworkHand ? await saveHomework(problem.id, { hand: { ...homeworkHand, grade: body } })
        : !builtIn && keepFeedback(problem, 'photo', body);
      if (activeRequest !== request) return;
      if (!builtIn && !homeworkHand) {
        applyHandVerdict(problem, body, revision, quiz);
        photoFeedbackByKey.set(key, { grade: body, gradedAt: Date.now() });
      }
      setStatus(saved ? '反馈已保存，可补充或重新提交手稿。' : '反馈已返回，浏览器未能保存记录。');
      if (builtIn) setStatus('示例手稿批改完成。');
      renderImageFeedback(body, builtIn);
      refreshFollowup();
    }
  } catch (error) {
    if (activeRequest === request) setStatus(error.message || '批改失败，请重试。', true);
  } finally {
    if (activeRequest === request) {
      activeRequest = undefined;
      ui['grade-image'].disabled = false;
      ui['grade-image'].textContent = liveGrading ? '提交批改' : '保存手稿';
    }
  }
}

ui['choose-file'].addEventListener('click', () => ui.manuscript.click());
ui.manuscript.addEventListener('change', () => selectPhoto(ui.manuscript.files[0]));
ui['remove-file'].addEventListener('click', () => { clearPhoto(); ui['choose-file'].focus(); });
ui['grade-image'].addEventListener('click', () => gradePhoto());
ui['preview-image'].addEventListener('error', () => {
  if (!activePhoto) return;
  clearPhoto();
  setStatus('无法预览这张照片，请重新选择。', true);
});

ui['load-sample'].addEventListener('click', displaySample);
ui['upload-area'].addEventListener('dragover', (event) => { event.preventDefault(); ui['upload-area'].classList.add('dragging'); });
ui['upload-area'].addEventListener('dragleave', () => ui['upload-area'].classList.remove('dragging'));
ui['upload-area'].addEventListener('drop', (event) => {
  event.preventDefault();
  ui['upload-area'].classList.remove('dragging');
  selectPhoto(event.dataTransfer.files[0]);
});

document.querySelector('.skip-link').addEventListener('click', (event) => { event.preventDefault(); ui.main.focus(); });
initStudy();
initTutor();
renderBank();
initQuestionFilters();
initWorkbook();
initFollowup();
navigate(location.hash === '#homework');
window.addEventListener('hashchange', () => navigate(true));
window.addEventListener('storage', (event) => {
  if (event.key !== mockRecordsKey || !event.newValue) return;
  const incoming = mapMockRecords(readStorage(mockRecordsKey, []));
  for (const [id, record] of incoming) {
    if (!mockRecords.has(id) || record.finished || id !== quizState?.id) mockRecords.set(id, record);
  }
  if (mockInProgress() && incoming.get(quizState.id)?.finished) {
    loadMockSession(incoming.get(quizState.id));
    location.hash = mockHref(quizState, 'result');
  }
  if (!activeRoute) { renderPaperGrid(); renderMockHistory(); }
});
async function connectService() {
  if (location.protocol === 'file:' || tutorLive || ui['retry-service'].disabled) return;
  const button = ui['retry-service'];
  button.disabled = true;
  button.textContent = '正在连接…';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch('/api/status', {cache: 'no-store', signal: controller.signal});
    const status = response.ok ? await response.json() : null;
    if (status?.live === true) {
      liveGrading = true;
      tutorLive = status.tutor === true;
      if (activeRoute?.isMock) syncExam(quizState);
      renderTutor();
      ui['upload-note'].textContent = '使用百炼手稿批改';
      const textButton = document.getElementById('grade-text');
      if (textButton) textButton.hidden = false;
      initPhotoActions();
      if (activeProblem) refreshPadSubmission();
    }
  } catch {
    // Offline practice is available even when the status endpoint cannot be reached.
  } finally {
    clearTimeout(timer);
    button.disabled = false;
    button.textContent = '重新连接';
  }
}
ui['retry-service'].hidden = location.protocol === 'file:';
ui['retry-service'].onclick = connectService;
connectService();
