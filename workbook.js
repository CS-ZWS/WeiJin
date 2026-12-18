'use strict';

const workbookGroups = new Map(workbookContent.groups.map(group => [group.id, group]));
const workbookProblems = new Map(workbookContent.problems.map(problem => [problem.id, problem]));
const workbookRecords = new Map();
const workbookSummaries = new Map();
const emptyHomework = { strokes: [], text: '' };
let workbookReady = false;
let workbookStorageIssue = false;
let workbookDb;

function homeworkRecord(id) {
  return workbookRecords.get(id) ?? emptyHomework;
}

function openWorkbookStore() {
  if (!workbookDb) workbookDb = new Promise((resolve, reject) => {
    const request = indexedDB.open('weijin-workbook', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('answers', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('本地作业库正被其他窗口占用。'));
  });
  return workbookDb;
}

function workbookTransaction(db, mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('answers', mode);
    const request = action(tx.objectStore('answers'));
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

async function saveHomework(id, patch) {
  workbookRecords.set(id, { ...homeworkRecord(id), ...patch, id });
  updateWorkbookProgress();
  try {
    const db = await openWorkbookStore();
    await workbookTransaction(db, 'readwrite', (store) => {
      const existing = store.get(id);
      existing.onsuccess = () => store.put({ ...existing.result, ...patch, id });
    });
    return true;
  } catch {
    workbookStorageIssue = true;
    updateWorkbookProgress();
    return false;
  }
}

async function clearWorkbookStorage() {
  workbookRecords.clear();
  updateWorkbookProgress();
  try {
    const db = await openWorkbookStore();
    await workbookTransaction(db, 'readwrite', (store) => store.clear());
    return true;
  } catch {
    workbookStorageIssue = true;
    updateWorkbookProgress();
    return false;
  }
}

function workbookQuestionHref(group, id) {
  return '#homework/' + group.id + '/' + (id ?? group.questionIds[0]);
}

function workbookRoute(hash) {
  const [, groupId, id] = hash.split('/');
  const chapterGroup = workbookGroups.get(groupId);
  if (!chapterGroup) return null;
  const questions = chapterGroup.questionIds.map(id => workbookProblems.get(id));
  const index = Math.max(0, questions.findIndex(problem => problem.id === id));
  return { group: groupId, chapter: chapterGroup, questions, index, problem: questions[index], isWorkbook: true };
}

function appendWorkbookStem(container, problem) {
  const stem = addText(container, 'div', '', 'workbook-stem');
  for (const [index, part] of problem.images.entries()) {
    const img = document.createElement('img');
    img.src = 'workbook/' + part.file + '?v=1.4.0';
    img.width = part.width;
    img.height = part.height;
    img.alt = problem.topic + ' · ' + problem.title + (index ? '（续）' : '') + '，习题册第 ' + part.page + ' 页';
    stem.append(img);
  }
}

function workbookCounts(group) {
  let answered = 0;
  let graded = 0;
  for (const id of group.questionIds) {
    const entry = homeworkRecord(id);
    if (entry.hand?.photo || entry.strokes?.length || entry.text?.trim()) answered++;
    if (entry.hand?.grade || entry.textFeedback?.grade) graded++;
  }
  return { answered, graded };
}

function updateWorkbookProgress() {
  const storageMessage = workbookStorageIssue ? '浏览器无法持久保存作业，请在离开前导出 PDF。' : '';
  for (const [group, summary] of workbookSummaries) {
    const { answered, graded } = workbookCounts(group);
    summary.textContent = '已作答 ' + answered + ' / ' + group.questionIds.length + ' · 已批改 ' + graded;
  }
  ui['workbook-catalog-status'].textContent = storageMessage;
  ui['workbook-session-status'].textContent = storageMessage;
  if (!activeRoute?.isWorkbook) return;
  const { answered, graded } = workbookCounts(activeRoute.chapter);
  ui['workbook-session-progress'].textContent = '已作答 ' + answered + ' / ' + activeRoute.questions.length + ' · AI 已批改 ' + graded;
  for (const card of ui['workbook-question-list'].children) {
    const entry = homeworkRecord(card.dataset.problem);
    const reviewed = Boolean(entry.hand?.grade || entry.textFeedback?.grade);
    const started = Boolean(entry.hand?.photo || entry.strokes?.length || entry.text?.trim());
    card.classList.toggle('reviewed', reviewed);
    card.classList.toggle('answered', started && !reviewed);
    card.setAttribute('aria-label', card.textContent + (reviewed ? '，已批改' : started ? '，已作答' : '，未作答'));
  }
}

function renderWorkbookNavigation(route) {
  ui['workbook-session'].hidden = !route?.isWorkbook;
  const list = ui['workbook-question-list'];
  list.replaceChildren();
  if (!route?.isWorkbook) return;
  for (const problem of route.questions) {
    const card = addText(list, 'a', problem.edition + problem.number, 'quiz-pill');
    card.href = workbookQuestionHref(route.chapter, problem.id);
    card.dataset.problem = problem.id;
    if (problem === route.problem) {
      card.classList.add('current');
      card.setAttribute('aria-current', 'page');
    }
  }
  updateWorkbookProgress();
}

function initWorkbook() {
  const container = ui['workbook-chapters'];
  ui['workbook-count'].textContent = workbookProblems.size + ' 题 · ' + workbookGroups.size + ' 组';
  for (const chapter of workbookContent.chapters) {
    const groups = workbookContent.groups.filter(group => group.chapter === chapter.number);
    const details = addText(container, 'details', '', 'workbook-chapter');
    details.open = chapter.number === 1;
    addText(details, 'summary', '第' + '一二三四'[chapter.number - 1] + '章 · ' + chapter.title, 'workbook-chapter-summary');
    const list = addText(details, 'div', '', 'workbook-group-list');
    for (const group of groups) {
      const card = addText(list, 'div', '', 'workbook-group');
      addText(card, 'a', group.title, 'feedback-next').href = workbookQuestionHref(group);
      workbookSummaries.set(group, addText(card, 'span', '', 'section-stat'));
    }
    const exportButton = addText(details, 'button', '导出本章 PDF', 'text-button');
    exportButton.type = 'button';
    exportButton.onclick = () => printWorkbook(groups, '第' + '一二三四'[chapter.number - 1] + '章 · ' + chapter.title);
  }
  ui['export-workbook-group'].onclick = () => {
    if (activeRoute?.isWorkbook) printWorkbook([activeRoute.chapter], activeRoute.chapter.title);
  };
  openWorkbookStore().then(db => workbookTransaction(db, 'readonly', store => store.getAll()))
    .then(records => {
      for (const entry of records) if (workbookProblems.has(entry.id)) workbookRecords.set(entry.id, entry);
    }).catch(() => { workbookStorageIssue = true; })
    .finally(() => {
      workbookReady = true;
      if (activeRoute?.isWorkbook) {
        switchPadDraft(null);
        navigate();
      }
      updateWorkbookProgress();
    });
}

let printingWorkbook = false;
async function printWorkbook(groups, title) {
  if (printingWorkbook || !workbookReady) return;
  printingWorkbook = true;
  const host = ui['workbook-print'];
  const status = activeRoute?.isWorkbook ? ui['workbook-session-status'] : ui['workbook-catalog-status'];
  const oldTitle = document.title;
  const cleanup = () => {
    document.body.classList.remove('print-workbook');
    document.title = oldTitle;
    host.replaceChildren();
    printingWorkbook = false;
  };
  try {
    addText(host, 'h1', title + ' · 作业练习');
    addText(host, 'p', '工科数学分析基础 · 2026 秋');
    for (const group of groups) {
      const section = addText(host, 'section', '');
      addText(section, 'h2', group.title);
      for (const id of group.questionIds) {
        const problem = workbookProblems.get(id);
        const entry = homeworkRecord(id);
        const item = addText(section, 'article', '');
        addText(item, 'h3', problem.title);
        appendWorkbookStem(item, problem);
        if (entry.text?.trim()) {
          addText(item, 'h4', '文字作答');
          addRich(item, 'div', entry.text, 'print-text');
        }
        const draft = entry.strokes?.length && (!entry.hand?.photo || entry.hand.revision !== entry.inkRevision);
        if (entry.hand?.photo || draft) {
          if (entry.hand?.photo) {
            addText(item, 'h4', '已保存手稿');
            const image = addText(item, 'img', '', 'print-hand');
            image.alt = problem.title + '的已保存手稿';
            image.src = entry.hand.photo;
          }
          if (draft) {
            addText(item, 'h4', '未提交草稿');
            const image = addText(item, 'img', '', 'print-hand');
            image.alt = problem.title + '的未提交草稿';
            image.src = makePadExport(entry.strokes).toDataURL('image/png');
          }
        }
        if (!entry.hand?.photo && !draft && !entry.text?.trim() && !entry.textFeedback?.grade) {
          addText(item, 'p', '未作答');
          continue;
        }
        addText(item, 'h4', 'AI 评价');
        if (entry.hand?.grade) renderProcessFeedback(addText(item, 'div', '', 'print-feedback'), entry.hand.grade, problem);
        if (entry.textFeedback?.grade) {
          if (entry.hand?.grade) addText(item, 'h4', '文字推导评价');
          if (entry.textFeedback.text !== entry.text) addRich(item, 'div', '受评文字：' + entry.textFeedback.text, 'print-text');
          renderProcessFeedback(addText(item, 'div', '', 'print-feedback'), entry.textFeedback.grade, problem);
        }
        if (!entry.hand?.grade && !entry.textFeedback?.grade) addText(item, 'p', '尚未批改');
      }
    }
    await Promise.all([...host.querySelectorAll('img')].map(image => image.decode()));
    document.title = title + ' - 作业练习';
    document.body.classList.add('print-workbook');
    window.addEventListener('afterprint', cleanup, { once: true });
    window.print();
  } catch {
    cleanup();
    status.textContent = '作业图片未能完整载入，刷新页面后可重新导出。';
  }
}

const photoFeedbackByKey = new Map();
const followupThreads = new Map();
let followupContext;

function refreshFollowup() {
  const problem = activeProblem;
  const hand = problem?.workbook ? homeworkRecord(problem.id).hand
    : activeRoute?.isMock ? (quizState.finished ? quizState.handwriting.get(problem.id) : null) : null;
  const pad = padSubmissions.get(padKey);
  const photo = photoFeedbackByKey.get(padKey);
  const newest = (pad?.gradedAt ?? 0) >= (photo?.gradedAt ?? 0) ? pad : photo;
  const grade = problem?.workbook || activeRoute?.isMock ? hand?.grade : newest?.grade;
  const token = grade?.askToken;
  if (!liveGrading || !token || !problem) {
    followupContext = undefined;
    ui['followup-section'].hidden = true;
    ui['followup-section'].open = false;
    return;
  }
  if (followupContext?.token === token && followupContext.id === problem.id) return;
  const stored = problem.workbook ? homeworkRecord(problem.id).chat : null;
  if (!followupThreads.has(token)) followupThreads.set(token, { pending: false, turns: stored?.token === token ? stored.turns : [] });
  followupContext = { id: problem.id, token, thread: followupThreads.get(token), workbook: Boolean(problem.workbook) };
  ui['followup-section'].hidden = false;
  ui['followup-section'].open = false;
  ui['followup-input'].value = '';
  renderFollowupThread();
}

function renderFollowupThread() {
  const host = ui['followup-thread'];
  host.replaceChildren();
  const thread = followupContext?.thread;
  if (!thread) return;
  for (const turn of thread.turns) conversationEntry(host, turn);
  host.scrollTop = host.scrollHeight;
  ui['followup-submit'].disabled = thread.pending;
  const status = ui['followup-status'];
  status.classList.toggle('error', Boolean(thread.error));
  status.textContent = thread.pending ? '正在整理回答…' : thread.error ?? '';
}

function initFollowup() {
  ui['followup-form'].addEventListener('submit', async (event) => {
    event.preventDefault();
    const context = followupContext;
    const input = ui['followup-input'];
    const question = input.value.trim();
    if (!context || !question || context.thread.pending) return;
    const { id, token, thread } = context;
    thread.pending = true;
    thread.error = null;
    renderFollowupThread();
    try {
      const history = [...thread.turns.slice(-8), { role: 'user', content: question }];
      const result = await requestGrading({ id, action: 'followup', token, history });
      if (typeof result.reply !== 'string' || !result.reply.trim()) throw new Error('AI 暂未返回回答。');
      thread.turns = [...thread.turns, { role: 'user', content: question }, { role: 'assistant', content: result.reply }].slice(-24);
      if (context.workbook && homeworkRecord(id).hand?.grade?.askToken === token) {
        await saveHomework(id, { chat: { token, turns: thread.turns } });
      }
      if (followupContext === context && input.value.trim() === question) input.value = '';
    } catch (error) {
      thread.error = error.message || '追问未完成，请重试。';
    } finally {
      thread.pending = false;
      if (followupContext?.token === token) renderFollowupThread();
    }
  });
}

// Optional migration across origins. Never overwrite an existing assignment.
async function restoreWorkbookBackup(records) {
  if (records == null) return 0;
  if (!workbookReady || !Array.isArray(records) || records.length > workbookProblems.size) throw new Error('无法读取作业备份。');
  const pending = new Map();
  const text = (v, max = 2400) => typeof v === 'string' ? v.slice(0, max) : '';
  for (const row of records) {
    if (!workbookProblems.has(row?.id) || workbookRecords.has(row.id)) continue;
    const id = row.id;
    const strokes = (row.strokes ?? []).map(({ color, paths }) => {
      if (!/^#[0-9a-f]{6}$/i.test(color) || !paths.length) throw new Error('笔迹格式错误。');
      return padInk.stroke(color, paths.map(path => {
        if (!path.length) throw new Error('缺少笔迹。');
        return path.map(({ x, y, r }) => {
          if (![x,y,r].every(Number.isFinite) || Math.abs(x)>10000 || Math.abs(y)>10000 || r<0 || r>100) throw new Error('笔迹范围异常。');
          return { x,y,r };
        });
      }));
    });
    const item = { id, strokes, text: text(row.text), inkRevision: text(row.inkRevision,100) };
    if (helpOrder.includes(row.help)) item.help = row.help;
    const hand = row.hand;
    if (hand) {
      if (!['photo','pad'].includes(hand.source) || typeof hand.photo !== 'string' ||
          !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(hand.photo)) throw new Error('手稿图片无效。');
      item.hand = { photo: hand.photo, source: hand.source, revision: text(hand.revision,100), grade: normalizeGrade(id,hand.grade) };
      if (item.hand.grade?.askToken && row.chat?.token === item.hand.grade.askToken && Array.isArray(row.chat.turns)) {
        item.chat = { token: row.chat.token, turns: row.chat.turns.slice(-24).map(turn => ({
          role: turn.role === 'user' ? 'user' : 'assistant', content: text(turn.content,1600)
        })) };
      }
    }
    if (row.textFeedback?.grade) item.textFeedback = { text: text(row.textFeedback.text), grade: normalizeGrade(id,row.textFeedback.grade) };
    pending.set(id,item);
  }
  if (pending.size) {
    const db = await openWorkbookStore();
    await workbookTransaction(db, 'readwrite', store => { for (const item of pending.values()) store.add(item); });
    for (const [id,item] of pending) workbookRecords.set(id,item);
    updateWorkbookProgress();
  }
  return pending.size;
}
