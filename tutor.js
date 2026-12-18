'use strict';

const tutorThreads = new Map();
let tutorLive = false;
let tutorThread;
let returnInput, returnScroll, padReturn;
const finishing = new Set();
let examTransition = Promise.resolve();
const activeExams = new Set();
const recovering = new Set();

function syncExam(record) {
  if (!tutorLive || !record?.id) return;
  const { id, finished } = record;
  if (finished ? finishing.has(id) : activeExams.has(id)) return;
  if (finished) finishing.add(id);
  const ids = record.ids ?? record.questions.map(q => q.id);
  const action = finished ? 'exam-finish' : 'exam-start';
  if (!finished) activeExams.add(id);
  else activeExams.delete(id);
  examTransition = examTransition.then(async () => {
    await requestGrading({ action, attemptId: id, ids });
    if (finished) restoreExamGrades(id);
  }).catch(() => {
    activeExams.delete(id);
    if (activeRoute?.isMock && quizState?.id === id) {
      ui['quiz-submit-status'].hidden = false;
      ui['quiz-submit-status'].textContent = '模考服务暂时无法连接。作答保存在本机，可稍后重新打开试卷。';
    }
  }).finally(() => finishing.delete(id));
}

async function restoreExamGrades(attemptId) {
  const record = mockRecords.get(attemptId);
  if (!record?.finished) return;
  for (const [id, saved] of record.handwriting) {
    const key = mockPadKey(attemptId, id);
    if (!saved.receipt || recovering.has(key)) continue;
    recovering.add(key);
    try {
      const grade = normalizeGrade(id, await requestGrading({ id, attemptId, action: 'exam-result', receipt: saved.receipt }));
      if (!grade) throw new Error();
      updateMockHand(attemptId, problemById.get(id), { state: 'ready', grade });
    } catch {
      if (activeRoute?.isMock && quizState.id === attemptId) {
        ui['quiz-submit-status'].hidden = false;
        ui['quiz-submit-status'].textContent = '手稿反馈暂未恢复，请稍后重新打开成绩单或对照解析自评。';
      }
    } finally { recovering.delete(key); }
  }
}

function conversationEntry(host, turn) {
  const entry = addText(host, 'div', '', 'followup-turn ' + turn.role);
  addText(entry, 'strong', turn.role === 'user' ? '你' : '助教');
  addRich(entry, 'div', turn.content);
}

function closeTutor(restore = false) {
  ui['tutor-panel'].hidden = true;
  ui['study-layout'].classList.remove('with-tutor');
  ui['open-tutor'].setAttribute('aria-expanded', 'false');
  ui['share-answer'].checked = false;
  ui['share-note'].hidden = true;
  if (submitMode !== 'draw') padReturn = null;
  if (restore && padReturn === 'full') ui['pad-fullscreen'].click();
  if (restore && padReturn === 'float') toggleFloatingPad(true);
  padReturn = null;
  if (restore && returnInput?.isConnected) returnInput.focus({ preventScroll: true });
  if (restore && returnScroll != null) window.scrollTo({ top: returnScroll, behavior: "instant" });
  returnInput = returnScroll = null;
}

function resetTutorView() {
  closeTutor();
  tutorThread = null;
  ui['tutor-thread'].replaceChildren();
  ui['tutor-input'].value = '';
  ui['local-hints'].replaceChildren();
  ui['local-hint'].hidden = false;
  ui['local-hint'].textContent = '查看第一条提示';
}

function showTutor(explain = false) {
  if (!activeProblem || mockInProgress() || ui['problem-panel'].hidden) return;
  if (padShell.classList.contains('is-floating') || padShell.classList.contains('is-fullscreen')) {
    padReturn = padShell.classList.contains('is-floating') ? 'float' : 'full';
    closeFloatingPad();
  }
  if (ui['tutor-panel'].hidden) returnScroll = window.scrollY;
  const key = padKey;
  if (!tutorThreads.has(key)) tutorThreads.set(key, { turns: [], draft: '', key });
  tutorThread = tutorThreads.get(key);
  tutorThread.explain = explain;
  ui['tutor-panel'].hidden = false;
  ui['study-layout'].classList.add('with-tutor');
  ui['open-tutor'].setAttribute('aria-expanded', 'true');
  ui['tutor-input'].value = tutorThread.draft;
  renderTutor();
  if (matchMedia('(max-width: 1000px)').matches) ui['tutor-panel'].scrollIntoView({ block: 'nearest' });
}

function renderTutor() {
  const thread = tutorThread;
  if (!thread || thread.key !== padKey || mockInProgress()) return;
  const pending = Boolean(thread.request);
  ui['tutor-title'].textContent = thread.explain ? '讨论解析' : '一起想一想';
  ui['tutor-form'].hidden = !tutorLive;
  ui['tutor-offline'].hidden = tutorLive;
  ui['tutor-choices'].hidden = !tutorLive || pending || Boolean(thread.turns.length || thread.explain);
  ui['tutor-solution'].hidden = Boolean(activeProblem.workbook || thread.explain);
  ui['tutor-input'].placeholder = thread.explain ? '哪一步还不清楚？' : '写下你的想法或卡住的一步…';
  ui['tutor-input'].disabled = pending;
  ui['tutor-send'].disabled = !ui['tutor-input'].value.trim();
  ui['share-answer'].disabled = pending;
  ui['tutor-send'].hidden = pending;
  ui['tutor-stop'].hidden = !pending;
  const status = ui['tutor-status'];
  status.textContent = pending ? '正在思考…' : thread.error ?? '';
  const host = ui['tutor-thread'];
  host.replaceChildren();
  for (const turn of thread.turns) conversationEntry(host, turn);
  if (pending) conversationEntry(host, { role: 'user', content: thread.draft });
  host.scrollTop = host.scrollHeight;
}

function updateSharing() {
  const note = ui['share-note'];
  note.hidden = !ui['share-answer'].checked;
  const material = { text: '当前文字作答或已选选项', draw: '当前画板上的全部笔迹', photo: '当前预览的手稿图片' };
  note.textContent = '本次发送会将' + material[submitMode] + '随问题发给百炼。';
}

async function sharedAnswer(problem, mode) {
  if (mode === 'draw') {
    if (!padStrokes.length || padGesture) throw new Error('请先在画板上写下思路。');
    const photo = makePadExport().toDataURL('image/png');
    if (photo.length > Math.ceil(maxImageBytes * 4 / 3)) throw new Error('手稿超过 6 MB，请缩小作答范围。');
    return { photo };
  }
  if (mode === 'photo') {
    if (activePhoto?.file) return { photo: await photoData(activePhoto.file) };
    const saved = problem.workbook && homeworkRecord(problem.id).hand;
    if (saved?.source === 'photo' && !ui['upload-preview'].hidden) return { photo: saved.photo };
    throw new Error('请先选择手稿图片。');
  }
  const values = activeRoute.isMock ? quizState.answers.get(problem.id)
    : readAnswers(ui['problem-form-wrap'].querySelector('form'), problem);
  if (!hasFilledAnswer(values)) throw new Error('请先作答，或取消勾选后直接提问。');
  return { text: problem.open ? values[0] : formatUserSubmission(problem, values) };
}

function stopTutor(thread) {
  thread.request?.abort();
  thread.request = null;
}

async function askTutor() {
  const thread = tutorThread;
  const problem = activeProblem;
  const input = ui['tutor-input'];
  const question = input.value.trim();
  if (!tutorLive || !thread || thread.key !== padKey || thread.request || !question || mockInProgress()) return;
  const request = new AbortController();
  const mode = activeRoute.isMock ? 'review' : 'practice';
  const share = ui['share-answer'].checked;
  const solutionViewed = Boolean(ui.explanations.querySelector('details')?.open && !problem.workbook);
  thread.draft = question;
  thread.request = request;
  thread.error = '';
  renderTutor();
  try {
    const attachment = share ? await sharedAnswer(problem, submitMode) : {};
    const history = [...thread.turns.slice(-8), { role: 'user', content: question }];
    await examTransition;
    if (thread.request !== request || thread.key !== padKey || mockInProgress()) return;
    const result = await requestGrading({ action: 'tutor', mode, id: problem.id, history,
      solutionViewed, share, ...attachment }, request.signal);
    if (thread.request !== request) return;
    if (typeof result.reply !== 'string' || !result.reply.trim()) throw new Error('未收到有效提示，请重试。');
    thread.turns.push(history.at(-1), { role: 'assistant', content: result.reply });
    thread.draft = '';
    if (mode === 'practice' && tutorThreads.get(thread.key) === thread) markHelp(problem.id, 'tutor');
    if (tutorThread === thread) input.value = '';
  } catch (error) {
    if (thread.request === request) thread.error = error.message || '请求未完成，可以重试。';
  } finally {
    if (thread.request === request) {
      thread.request = null;
      if (tutorThread === thread) {
        ui['share-answer'].checked = false;
        updateSharing();
        renderTutor();
      }
    }
  }
}

function initTutor() {
  const compact = matchMedia('(max-width: 1000px)');
  const place = () => {
    if (compact.matches) ui['study-help'].after(ui['tutor-panel']);
    else ui['study-layout'].append(ui['tutor-panel']);
  };
  place();
  compact.addEventListener('change', place);
  const rememberInput = () => {
    if (ui['tutor-panel'].hidden && document.activeElement.closest('.answer-workspace')) returnInput = document.activeElement;
  };
  ui['open-tutor'].onpointerdown = rememberInput;
  ui['open-tutor'].onclick = () => ui['tutor-panel'].hidden ? showTutor() : closeTutor(true);
  ui['pad-help'].onclick = () => showTutor();
  ui['tutor-close'].onclick = () => closeTutor(true);
  ui['share-answer'].onchange = updateSharing;
  ui['tutor-input'].oninput = event => { tutorThread.draft = event.target.value; ui['tutor-send'].disabled = !tutorThread.draft.trim(); };
  ui['tutor-form'].onsubmit = event => { event.preventDefault(); askTutor(); };
  for (const option of ui['tutor-choices'].children) option.onclick = () => {
    ui['tutor-input'].value = option.textContent;
    askTutor();
  };
  ui['tutor-stop'].onclick = () => {
    stopTutor(tutorThread);
    tutorThread.error = '已停止生成。';
    renderTutor();
  };
  ui['tutor-clear'].onclick = () => {
    stopTutor(tutorThread);
    tutorThreads.delete(padKey);
    resetTutorView();
    showTutor();
  };
  ui['tutor-solution'].onclick = () => { closeTutor(); showSolution(); };
  ui['local-hint'].onclick = () => presentHint(activeProblem, ui['local-hints'], ui['local-hint']);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !ui['tutor-panel'].hidden && !event.isComposing) closeTutor(true);
  });
}
