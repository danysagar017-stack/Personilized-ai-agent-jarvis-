const $ = id => document.getElementById(id);
let selectedAge = null;
let selectedDateOfBirth = null;
let authMode = 'signup';
let runId = null;
let pollTimer = null;

async function api(path, method = 'GET', body) {
  const response = await fetch('/api/' + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-goalpath': '1' },
    body: body && JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(screen => { screen.hidden = true; });
  const screen = $(id);
  screen.hidden = false;
  screen.classList.remove('screen-entering');
  void screen.offsetWidth;
  screen.classList.add('screen-entering');
}

function ageFromDob(dob) {
  const [year, month, day] = dob.split('-').map(Number);
  const birth = new Date(year, month - 1, day);
  if (Number.isNaN(birth.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const monthDifference = today.getMonth() - birth.getMonth();
  if (monthDifference < 0 || (monthDifference === 0 && today.getDate() < birth.getDate())) age--;
  return age;
}

function setAuthMode(mode) {
  authMode = mode;
  const isLogin = mode === 'login';
  $('account-step').textContent = isLogin ? 'Welcome back' : 'Step 2 of 2';
  $('account-title').textContent = isLogin ? 'Log in to GoalPath' : 'Create your account';
  $('account-subtitle').textContent = isLogin ? 'Continue to your personal workspace.' : 'Your personal planning workspace is almost ready.';
  $('account-name').closest('.field').hidden = isLogin;
  $('account-back').hidden = isLogin;
  $('create-account').textContent = isLogin ? 'Log in' : 'Create account';
  $('switch-auth').textContent = isLogin ? 'New here? Create an account' : 'Already have an account? Log in';
  $('account-password').autocomplete = isLogin ? 'current-password' : 'new-password';
  $('account-error').textContent = '';
}

function appendMessage(role, text) {
  $('welcome')?.remove();
  const message = document.createElement('article');
  message.className = `message ${role}`;
  const avatar = document.createElement('div');
  avatar.className = 'message-avatar';
  avatar.textContent = role === 'assistant' ? 'G' : 'You';
  const body = document.createElement('div');
  body.className = 'message-body';
  const label = document.createElement('strong');
  label.textContent = role === 'assistant' ? 'GoalPath AI' : 'You';
  body.append(label);
  const content = document.createElement('span');
  content.textContent = text;
  body.append(content);
  message.append(avatar, body);
  $('messages').append(message);
  $('messages').scrollTop = $('messages').scrollHeight;
  return body;
}

function showContext(tab) {
  document.querySelector('.context-tabs').dataset.active = tab;
  for (const name of ['goals', 'memory', 'activity']) {
    $('tab-' + name).classList.toggle('active', name === tab);
    $('section-' + name).classList.toggle('active', name === tab);
  }
}

async function loadDashboard() {
  const data = await api('dashboard');
  $('app').hidden = false;
  document.querySelectorAll('.screen').forEach(screen => { screen.hidden = true; });
  $('profile-name').textContent = data.name;
  $('profile-avatar').textContent = data.name.trim().charAt(0).toUpperCase();
  renderGoals(data.goals);
  renderMemory(data.memoryItems || [], data.memories || []);
  renderActivity(data.activity || []);
  return data;
}

function renderGoals(goals) {
  const section = $('section-goals');
  section.replaceChildren();
  if (!goals.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No goals created yet.';
    empty.style.color = 'var(--muted)';
    section.append(empty);
    return;
  }
  for (const goal of goals) {
    const card = document.createElement('article');
    card.className = 'context-card';
    const title = document.createElement('h3');
    title.textContent = goal.title;
    card.append(title);
    const progress = document.createElement('div');
    progress.className = 'goal-progress';
    const progressValue = document.createElement('span');
    const completedCount = goal.milestones?.length
      ? goal.milestones.filter(item => item.isCompleted).length
      : (goal.tasks || []).filter(item => item.done).length;
    const totalCount = goal.milestones?.length || (goal.tasks || []).length;
    const percentage = totalCount ? Math.round((completedCount / totalCount) * 100) : (goal.progressPercent || 0);
    progressValue.style.width = `${percentage}%`;
    progress.append(progressValue);
    card.append(progress);
    const entries = goal.milestones?.length
      ? goal.milestones.map(item => ({ ...item, done: item.isCompleted, milestone: true }))
      : (goal.tasks || []).map(item => ({ ...item, milestone: false }));
    for (const task of entries) {
      const row = document.createElement('div');
      row.className = 'context-task' + (task.done ? ' done' : '');
      const label = document.createElement('span');
      label.textContent = task.title;
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'milestone-check';
      checkbox.checked = task.done;
      checkbox.setAttribute('aria-label', `Mark ${task.title} complete`);
      checkbox.onchange = async () => {
        checkbox.disabled = true;
        try {
          if (task.milestone) await api(`milestones/${task._id}/toggle`, 'PATCH');
          else await api(`tasks/${task._id}/complete`, 'POST');
          await loadDashboard();
        } catch (error) {
          checkbox.checked = task.done;
          checkbox.disabled = false;
          appendMessage('assistant', error.message);
        }
      };
      row.append(label, checkbox);
      card.append(row);
    }
    if (goal.milestones?.some(item => !item.isCompleted)) {
      const lifeHappens = document.createElement('button');
      lifeHappens.className = 'life-happens';
      lifeHappens.textContent = 'Life Happens — adjust timeline';
      lifeHappens.onclick = () => proposeRecalibration(goal);
      card.append(lifeHappens);
    }
    section.append(card);
  }
}

function renderMemory(memoryItems, legacyMemories) {
  const list = $('memory-list');
  list.replaceChildren();
  if (!memoryItems.length && !legacyMemories.length) {
    const empty = document.createElement('p');
    empty.textContent = 'Nothing remembered yet.';
    empty.style.color = 'var(--muted)';
    list.append(empty);
  }
  for (const memory of memoryItems) {
    const row = document.createElement('div');
    row.className = 'memory-row';
    const text = document.createElement('span');
    text.textContent = `${memory.fact} · ${memory.category.toLowerCase().replace('_', ' ')}`;
    const controls = document.createElement('div');
    controls.className = 'memory-controls';
    const pin = document.createElement('button');
    pin.textContent = memory.pinned ? 'Pinned' : 'Pin';
    pin.className = memory.pinned ? 'pinned' : '';
    pin.onclick = async () => {
      await api(`memory/${memory._id}`, 'PATCH', { pinned: !memory.pinned });
      loadDashboard();
    };
    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.setAttribute('aria-label', 'Delete memory');
    remove.onclick = async () => {
      await api(`memory/${memory._id}`, 'DELETE');
      loadDashboard();
    };
    controls.append(pin, remove);
    row.append(text, controls);
    list.append(row);
  }
  for (const memory of legacyMemories) {
    const row = document.createElement('div');
    row.className = 'memory-row';
    const text = document.createElement('span');
    text.textContent = memory.value;
    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.setAttribute('aria-label', 'Forget memory');
    remove.onclick = async () => {
      await api(`memories/${memory._id}`, 'DELETE');
      loadDashboard();
    };
    row.append(text, remove);
    list.append(row);
  }
}

function renderActivity(activity) {
  const list = $('activity-list');
  list.replaceChildren();
  if (!activity.length) {
    const empty = document.createElement('p');
    empty.textContent = 'Your recent actions will appear here.';
    empty.style.color = 'var(--muted)';
    list.append(empty);
    return;
  }
  for (const item of activity) {
    const entry = document.createElement('div');
    entry.className = 'activity-entry';
    const action = document.createElement('strong');
    action.textContent = item.actionType.replaceAll('_', ' ').toLowerCase();
    const summary = document.createElement('span');
    summary.textContent = item.summary;
    const date = document.createElement('small');
    date.textContent = new Date(item.createdAt).toLocaleString();
    entry.append(action, summary, date);
    list.append(entry);
  }
}

function renderPlanCard(parent, plan, runId) {
  const card = document.createElement('section');
  card.className = 'plan-card';
  const heading = document.createElement('h3');
  heading.textContent = plan.title;
  card.append(heading);
  if (plan.description) {
    const description = document.createElement('p');
    description.className = 'plan-description';
    description.textContent = plan.description;
    card.append(description);
  }
  if (plan.category) {
    const category = document.createElement('span');
    category.className = 'calibration-badge';
    category.textContent = plan.category;
    card.append(category);
  }
  if (plan.ageCalibrationNote) {
    const note = document.createElement('div');
    note.className = 'calibration-badge';
    note.textContent = `Age-aware plan · ${plan.ageCalibrationNote}`;
    card.append(note);
  }
  if (plan.feasibilityWarning) {
    const warning = document.createElement('p');
    warning.className = 'feasibility-warning';
    warning.textContent = plan.feasibilityWarning;
    card.append(warning);
  }
  const milestones = document.createElement('div');
  const items = plan.milestones || (plan.tasks || []).map((title, orderIndex) => ({ title, orderIndex }));
  for (const milestone of items) {
    const item = document.createElement('label');
    item.className = 'proposal-milestone';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.disabled = true;
    const copy = document.createElement('span');
    copy.textContent = milestone.title;
    const meta = document.createElement('small');
    const details = [];
    if (milestone.dueDate) details.push(new Date(milestone.dueDate).toLocaleDateString());
    if (milestone.estimatedMinutesPerDay) details.push(`${milestone.estimatedMinutesPerDay} min/day`);
    meta.textContent = details.join(' · ');
    copy.append(meta);
    item.append(checkbox, copy);
    milestones.append(item);
  }
  card.append(milestones);
  const approve = document.createElement('button');
  approve.className = 'primary-btn';
  approve.textContent = 'Approve & Save to Goals';
  approve.onclick = async () => {
    approve.disabled = true;
    $('send').disabled = true;
    try {
      await api('goals/approve', 'POST', { runId });
      startRunPoll();
    } catch (error) {
      approve.disabled = false;
      $('send').disabled = false;
      appendMessage('assistant', error.message);
    }
  };
  card.append(approve);
  parent.append(card);
}

function renderRecalibrationCard(parent, proposal) {
  const card = document.createElement('section');
  card.className = 'recalibration-card';
  const heading = document.createElement('h3');
  heading.textContent = 'A more realistic timeline';
  card.append(heading);
  const explanation = document.createElement('p');
  explanation.className = 'proposal-explanation';
  explanation.textContent = proposal.explanation || 'Review these proposed date changes.';
  card.append(explanation);
  for (const milestone of proposal.milestones || []) {
    const item = document.createElement('div');
    item.className = 'proposal-milestone';
    const copy = document.createElement('span');
    copy.textContent = milestone.title;
    const previous = document.createElement('small');
    previous.className = 'diff-old';
    previous.textContent = milestone.previousDueDate ? new Date(milestone.previousDueDate).toLocaleDateString() : 'No date';
    const next = document.createElement('small');
    next.className = 'diff-new';
    next.textContent = milestone.dueDate ? new Date(milestone.dueDate).toLocaleDateString() : 'No new date';
    copy.append(previous, next);
    item.append(copy);
    card.append(item);
  }
  const apply = document.createElement('button');
  apply.className = 'primary-btn';
  apply.textContent = 'Apply revised dates';
  apply.onclick = async () => {
    apply.disabled = true;
    try {
      await api(`goals/${proposal.goalId}/recalibrate`, 'POST', {
        milestones: proposal.milestones.map(item => ({
          milestoneId: item.milestoneId,
          dueDate: item.dueDate,
          estimatedMinutesPerDay: item.estimatedMinutesPerDay
        }))
      });
      apply.textContent = 'Timeline updated';
      await loadDashboard();
    } catch (error) {
      apply.disabled = false;
      appendMessage('assistant', error.message);
    }
  };
  card.append(apply);
  parent.append(card);
}

function renderBriefingCard(parent, briefing) {
  const card = document.createElement('section');
  card.className = 'briefing-card';
  const heading = document.createElement('h3');
  heading.textContent = `Today · ${briefing.date || new Date().toISOString().slice(0, 10)}`;
  const summary = document.createElement('p');
  summary.className = 'proposal-explanation';
  summary.textContent = briefing.summary || '';
  card.append(heading, summary);
  for (const priority of briefing.priorities || []) {
    const item = document.createElement('div');
    item.className = 'proposal-milestone';
    const copy = document.createElement('span');
    copy.textContent = priority.title;
    const reason = document.createElement('small');
    reason.textContent = `${priority.goalTitle ? `${priority.goalTitle} · ` : ''}${priority.reason || ''}`;
    copy.append(reason);
    item.append(copy);
    card.append(item);
  }
  parent.append(card);
}

async function proposeRecalibration(goal) {
  const reason = window.prompt('What changed in your schedule?', 'I fell behind and need a realistic updated timeline.');
  if (!reason) return;
  appendMessage('user', `Adjust the timeline for “${goal.title}”: ${reason}`);
  try {
    const proposal = await api(`goals/${goal._id}/recalibrate/propose`, 'POST', { reason });
    const body = appendMessage('assistant', '');
    body.querySelector('span').textContent = proposal.explanation;
    renderRecalibrationCard(body, proposal);
  } catch (error) {
    appendMessage('assistant', error.message);
  }
}

async function authenticate() {
  const email = $('account-email').value.trim();
  const password = $('account-password').value;
  $('account-error').textContent = '';
  try {
    if (authMode === 'signup') {
      const name = $('account-name').value.trim();
      if (!name) throw new Error('Enter your name.');
      if (!selectedAge || selectedAge < 12 || selectedAge > 20) throw new Error('GoalPath supports ages 12 to 20.');
      await api('auth/signup', 'POST', { name, email, password, age: selectedAge, dateOfBirth: selectedDateOfBirth });
    } else {
      await api('auth/login', 'POST', { email, password });
    }
    await loadDashboard();
  } catch (error) {
    $('account-error').textContent = error.message;
  }
}

function startRunPoll() {
  clearTimeout(pollTimer);
  pollRun();
}

async function pollRun() {
  if (!runId) return;
  try {
    const run = await api(`agent/runs/${runId}`);
    const oldStatus = [...$('messages').querySelectorAll('[data-run-status]')]
      .find(message => message.dataset.runId === run._id);
    if (oldStatus) oldStatus.closest('.message').remove();

    if (run.status === 'running' || run.status === 'approving') {
      $('send').disabled = true;
      pollTimer = setTimeout(pollRun, 1000);
      return;
    }

    const statusBody = appendMessage('assistant', '');
    statusBody.dataset.runStatus = 'true';
    statusBody.dataset.runId = run._id;
    const text = statusBody.querySelector('span');
    if (run.status === 'needs_info') text.textContent = run.summary || 'I need a little more detail to build a useful plan.';
    else if (run.status === 'failed') text.textContent = run.summary || 'I could not complete that. Please try again.';
    else if (run.status === 'cancelled') text.textContent = 'I stopped that plan.';
    else if (run.status === 'awaiting_approval') text.textContent = 'Here is a draft plan. Review it and approve when you are ready.';
    else text.textContent = run.summary || 'Done.';

    if (run.status === 'awaiting_approval' && run.plan) {
      renderPlanCard(statusBody, run.plan, runId);
      const stop = document.createElement('button');
      stop.className = 'secondary-btn';
      stop.textContent = 'Discard plan';
      stop.onclick = async () => {
        $('send').disabled = true;
        try {
          await api(`agent/runs/${runId}/stop`, 'POST');
          startRunPoll();
        } catch (error) {
          $('send').disabled = false;
          appendMessage('assistant', error.message);
        }
      };
      statusBody.append(stop);
    } else if (run.plan?.type === 'MEMORY_SAVED') {
      const pill = document.createElement('div');
      pill.className = 'memory-saved-pill';
      pill.textContent = run.plan.saved
        ? `✦ Saved to Memory: ${run.plan.fact}`
        : `✦ Already in Memory: ${run.plan.fact}`;
      statusBody.append(pill);
    } else if (run.plan?.type === 'RECALIBRATION_PROPOSAL') {
      renderRecalibrationCard(statusBody, run.plan);
    } else if (run.plan?.type === 'DAILY_BRIEFING') {
      renderBriefingCard(statusBody, run.plan);
    }

    $('send').disabled = false;
    if (run.status === 'completed') {
      loadDashboard();
      return;
    }
  } catch (error) {
    $('send').disabled = false;
    appendMessage('assistant', error.message);
  }
}

$('splash-next').onclick = () => showScreen('dob-screen');
$('dob-back').onclick = () => showScreen('splash');
$('dob').max = new Date(Date.now() - 10 * 86400000).toISOString().split('T')[0];
$('dob-next').onclick = () => {
  const age = ageFromDob($('dob').value);
  if (!age || age < 12 || age > 20) {
    $('dob-error').textContent = 'Please enter a valid date of birth. GoalPath supports ages 12 to 20.';
    return;
  }
  selectedAge = age;
  selectedDateOfBirth = $('dob').value;
  showScreen('account-screen');
};
$('account-back').onclick = () => showScreen('dob-screen');
$('switch-auth').onclick = () => setAuthMode(authMode === 'login' ? 'signup' : 'login');
$('create-account').onclick = authenticate;
$('logout').onclick = async () => {
  await api('auth/logout', 'POST');
  location.reload();
};

$('send').onclick = async () => {
  const goal = $('goal').value.trim();
  if (!goal) return;
  appendMessage('user', goal);
  $('goal').value = '';
  $('goal').style.height = '';
  $('send').disabled = true;
  try {
    const run = await api('agent/runs', 'POST', { goal });
    runId = run._id;
    startRunPoll();
  } catch (error) {
    $('send').disabled = false;
    appendMessage('assistant', error.message);
  }
};

$('goal').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('send').click();
  }
});
$('goal').addEventListener('input', () => {
  $('goal').style.height = 'auto';
  $('goal').style.height = `${Math.min($('goal').scrollHeight, 150)}px`;
});
document.querySelectorAll('[data-prompt]').forEach(button => {
  button.addEventListener('click', () => {
    $('goal').value = button.dataset.prompt;
    $('goal').dispatchEvent(new Event('input'));
    $('goal').focus();
  });
});

$('new-chat').onclick = () => {
  clearTimeout(pollTimer);
  runId = null;
  setActiveNavigation('nav-chat', 'goals');
  $('goal').value = '';
  $('goal').style.height = '';
  $('messages').replaceChildren();
  const welcome = document.createElement('div');
  welcome.id = 'welcome';
  welcome.className = 'welcome-message';
  const icon = document.createElement('div');
  icon.className = 'mini-avatar';
  icon.textContent = '✦';
  const kicker = document.createElement('span');
  kicker.className = 'welcome-kicker';
  kicker.textContent = 'YOUR AI COMPANION';
  const title = document.createElement('h2');
  title.textContent = 'What can I help you with?';
  const copy = document.createElement('p');
  copy.textContent = 'Talk through an idea, ask a question, or turn a goal into a plan you can actually follow.';
  const suggestions = document.createElement('div');
  suggestions.className = 'prompt-suggestions';
  for (const [label, prompt] of [
    ['Help me focus today', 'Help me focus on what matters today'],
    ['Plan a new goal', 'I want to set a new goal and make a plan'],
    ['Save a preference', 'I have a preference I want you to remember']
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.prompt = prompt;
    button.onclick = () => {
      $('goal').value = prompt;
      $('goal').dispatchEvent(new Event('input'));
      $('goal').focus();
    };
    suggestions.append(button);
  }
  welcome.append(icon, kicker, title, copy, suggestions);
  $('messages').append(welcome);
  $('goal').focus();
};

$('save-memory').onclick = async () => {
  const fact = $('memory-input').value.trim();
  if (!fact) return;
  try {
    await api('memory', 'POST', { fact, category: 'PREFERENCE' });
    $('memory-input').value = '';
    loadDashboard();
  } catch (error) {
    appendMessage('assistant', error.message);
  }
};
$('tab-goals').onclick = () => setActiveNavigation('nav-goals', 'goals');
$('tab-memory').onclick = () => setActiveNavigation('nav-memory', 'memory');
$('tab-activity').onclick = () => setActiveNavigation('nav-activity', 'activity');
function setContextOpen(open) {
  $('context-panel').classList.toggle('open', open);
  $('context-panel').classList.toggle('mobile-open', open && window.innerWidth <= 820);
  $('context-toggle').setAttribute('aria-expanded', String(open));
}
$('context-toggle').onclick = () => {
  setContextOpen(!$('context-panel').classList.contains('open'));
};
$('context-close').onclick = () => setContextOpen(false);
function setActiveNavigation(id, tab) {
  const nav = document.querySelector('.side-section');
  nav.dataset.active = id;
  const navIndex = ['nav-chat', 'nav-goals', 'nav-memory', 'nav-activity'].indexOf(id);
  nav.style.setProperty('--active-nav-offset', `${navIndex * 42}px`);
  document.querySelectorAll('.side-item').forEach(item => item.classList.toggle('active', item.id === id));
  setContextOpen(id !== 'nav-chat');
  showContext(tab);
}
$('nav-chat').onclick = () => setActiveNavigation('nav-chat', 'goals');
$('nav-goals').onclick = () => setActiveNavigation('nav-goals', 'goals');
$('nav-memory').onclick = () => setActiveNavigation('nav-memory', 'memory');
$('nav-activity').onclick = () => setActiveNavigation('nav-activity', 'activity');
$('load-briefing').onclick = async () => {
  const button = $('load-briefing');
  button.disabled = true;
  try {
    const briefing = await api('briefing');
    $('briefing-content').replaceChildren();
    renderBriefingCard($('briefing-content'), briefing);
    renderActivity(briefing.activity || []);
  } catch (error) {
    appendMessage('assistant', error.message);
  } finally {
    button.disabled = false;
  }
};

loadDashboard().catch(() => {
  $('app').hidden = true;
  showScreen('splash');
});
