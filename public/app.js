
const $ = selector => document.querySelector(selector);

const POLL_INTERVAL = 1000;
const LONG_PENDING_MS = 20_000;
const TOAST_DURATION = 4500;

const STATUS_LABELS = {
    draft: 'Draft',
    routing: 'Routing',
    offered: 'Awaiting acceptance',
    accepted: 'Accepted',
    recovery: 'Needs attention'
};

const FILTERS = [
    ['all', 'All'],
    ['routing', 'Routing'],
    ['offered', 'Offers'],
    ['attention', 'Attention'],
    ['accepted', 'Accepted'],
    ['draft', 'Drafts']
];

const SCENARIOS = [
    ['random', 'Normal behavior'],
    ['match', 'Force match'],
    ['never', 'Force unresolved'],
    ['no-match', 'Force no match']
];

const JSON_HEADERS = {
    'Content-Type': 'application/json'
};

// Application state
let state = null;
let selected = null;
let filter = 'all';
let busy = false;
let connected = false;
let refreshPromise = null;
let lastDetail = '';
let toastTimer;

const dialog = $('#create-dialog');
const createForm = $('#create-form');

// --------------------------------------------------
// Utility functions
// --------------------------------------------------

function esc(value) {
    const entities = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    };

    return String(value ?? '').replace(
        /[&<>"']/g,
        char => entities[char]
    );
}

function age(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));

    if (seconds < 60) {
        return `${seconds}s`;
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    }

    if (seconds < 86400) {
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);

        return `${hours}h ${minutes}m`;
    }

    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);

    return `${days}d ${hours}h`;
}

function person(id) {
    return state.contributors.find(
        contributor => contributor.id === id
    )?.name ?? '—';
}

function selectedTask() {
    return state?.tasks.find(task => task.id === selected);
}

function isLongPending(task) {
    return (
        task.state === 'routing' &&
        task.routing_started != null &&
        state.now - task.routing_started >= LONG_PENDING_MS
    );
}

function needsAttention(task) {
    return task.state === 'recovery' || isLongPending(task);
}

function eligibleContributors(task) {
    return state.contributors.filter(
        contributor => contributor.skills.includes(task.expertise)
    );
}

function badge(task) {
    return `
        <span class="badge ${esc(task.state)}">
            ${esc(STATUS_LABELS[task.state] ?? task.state)}
        </span>
    `;
}

function toast(message) {
    const element = $('#toast');

    element.textContent = message;
    element.hidden = false;

    clearTimeout(toastTimer);

    toastTimer = setTimeout(() => {
        element.hidden = true;
    }, TOAST_DURATION);
}

// --------------------------------------------------
// API communication
// --------------------------------------------------

async function api(url, options = {}) {
    const response = await fetch(url, options);

    let data;

    try {
        data = await response.json();
    } catch {
        throw new Error(
            `Invalid server response (${response.status})`
        );
    }

    if (!response.ok) {
        throw new Error(
            data?.error || `Request failed (${response.status})`
        );
    }

    return data;
}

function post(url, payload) {
    return api(url, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(payload)
    });
}

// --------------------------------------------------
// Connection and polling
// --------------------------------------------------

function updateConnection(online) {
    connected = online;

    const element = $('#connection');

    element.textContent = online
        ? 'Live · updated just now'
        : 'Offline · reconnecting';

    element.classList.toggle('offline', !online);
}

async function loadState() {
    try {
        state = await api('/api/state');

        updateConnection(true);

        const selectionExists = state.tasks.some(
            task => task.id === selected
        );

        if (!selectionExists) {
            selected = state.tasks[0]?.id ?? null;
        }

        render();
    } catch (error) {
        updateConnection(false);

        if (state) {
            render();
        }
    }
}

// Share an in-flight refresh instead of starting
// overlapping requests.
function refresh() {
    if (!refreshPromise) {
        refreshPromise = loadState().finally(() => {
            refreshPromise = null;
        });
    }

    return refreshPromise;
}

// Ensure a fresh snapshot after a mutation, even if
// an earlier polling request was already in progress.
async function refreshAfterMutation() {
    if (refreshPromise) {
        await refreshPromise;
    }

    return refresh();
}

// --------------------------------------------------
// Dashboard metrics
// --------------------------------------------------

function renderMetrics() {
    const tasks = state.tasks;

    const counts = Object.fromEntries(
        Object.keys(STATUS_LABELS).map(status => [
            status,
            tasks.filter(task => task.state === status).length
        ])
    );

    const metrics = [
        {
            label: 'Total tasks',
            value: tasks.length,
            description:
                `${counts.draft} draft · ` +
                `${counts.offered} awaiting acceptance`
        },
        {
            label: 'Routing now',
            value: counts.routing,
            description: 'Background requests pending'
        },
        {
            label: 'Needs attention',
            value: tasks.filter(needsAttention).length,
            description: 'Recovery or pending ≥20s'
        },
        {
            label: 'Accepted',
            value: counts.accepted,
            description: 'Routing complete'
        }
    ];

    $('#metrics').innerHTML = metrics.map(metric => `
        <div class="metric">
            <span>${metric.label}</span>
            <strong>${metric.value}</strong>
            <small>${metric.description}</small>
        </div>
    `).join('');
}

// --------------------------------------------------
// Task filters and search
// --------------------------------------------------

function renderFilters() {
    $('#filters').innerHTML = FILTERS.map(([id, label]) => `
        <button
            data-filter="${id}"
            class="${filter === id ? 'active' : ''}"
            aria-pressed="${filter === id}"
        >
            ${label}
        </button>
    `).join('');
}

function visibleTasks() {
    const search = $('#search').value.trim().toLowerCase();

    return state.tasks.filter(task => {
        const matchesFilter =
            filter === 'all' ||
            (
                filter === 'attention'
                    ? needsAttention(task)
                    : task.state === filter
            );

        const searchableText = [
            task.title,
            task.expertise,
            person(task.assignee)
        ].join(' ').toLowerCase();

        return matchesFilter && searchableText.includes(search);
    });
}

// --------------------------------------------------
// Task table
// --------------------------------------------------

function renderTasks() {
    const tasks = visibleTasks();

    $('#count').textContent = `(${tasks.length})`;

    $('#rows').innerHTML = tasks.map(task => `
        <tr class="${task.id === selected ? 'selected' : ''}">
            <td>
                <button
                    class="task-link"
                    data-task="${esc(task.id)}"
                >
                    ${esc(task.title)}
                </button>

                <small>${esc(task.expertise)}</small>
            </td>

            <td class="${task.priority === 'High' ? 'high' : ''}">
                ${esc(task.priority)}
            </td>

            <td>
                ${badge(task)}
                ${isLongPending(task)
                    ? '<small>Long pending</small>'
                    : ''}
            </td>

            <td>${esc(person(task.assignee))}</td>

            <td>${age(state.now - task.created)}</td>
        </tr>
    `).join('') || `
        <tr>
            <td colspan="5" class="empty">
                No tasks match this filter.
            </td>
        </tr>
    `;
}

// --------------------------------------------------
// Contributor directory
// --------------------------------------------------

function renderContributors() {
    $('#people').innerHTML = state.contributors.map(contributor => {
        const openOffers = state.tasks.filter(task =>
            task.assignee === contributor.id &&
            task.state === 'offered'
        ).length;

        return `
            <div class="person">
                <strong>${esc(contributor.name)}</strong>

                <small>
                    ${contributor.skills.map(esc).join(' · ')}
                </small>

                <small>${openOffers} open offers</small>
            </div>
        `;
    }).join('');
}

// --------------------------------------------------
// Task detail: status notices
// --------------------------------------------------

function renderNotice(task) {
    if (task.state === 'routing') {
        const long = isLongPending(task);

        const title = long
            ? 'Long-running request'
            : 'Automatic routing in progress';

        const description = long
            ? 'No response yet; this does not prove failure. ' +
              'You can retry or assign manually.'
            : 'You may intervene at any time.';

        return `
            <div class="notice ${long ? 'warn' : ''}">
                <strong>${title}</strong>
                <br>
                Pending for <span id="routing-age"></span>.
                ${description}
            </div>
        `;
    }

    if (task.state === 'recovery') {
        return `
            <div class="notice warn">
                <strong>Operator action needed</strong>
                <br>
                Review history, then retry routing
                or assign an eligible contributor.
            </div>
        `;
    }

    if (task.state === 'accepted') {
        return `
            <div class="notice">
                <strong>Routing complete</strong>
                <br>
                Contributor accepted. This task cannot
                be reassigned within this workflow.
            </div>
        `;
    }

    return '';
}

// --------------------------------------------------
// Task detail: routing controls
// --------------------------------------------------

function renderRoutingControls(task) {
    const canRoute = [
        'draft',
        'routing',
        'recovery'
    ].includes(task.state);

    if (!canRoute) {
        return '';
    }

    return `
        <label>
            Simulation mode

            <select id="scenario">
                ${SCENARIOS.map(([value, label]) => `
                    <option value="${value}">
                        ${label}
                    </option>
                `).join('')}
            </select>
        </label>

        <button data-action="route">
            ${task.state === 'draft'
                ? 'Start routing'
                : 'Retry routing'}
        </button>
    `;
}

// --------------------------------------------------
// Task detail: contributor responses
// --------------------------------------------------

function renderContributorResponse(task) {
    if (task.state !== 'offered') {
        return '';
    }

    return `
        <div class="section">
            <h3>Simulate contributor response</h3>

            <p class="muted">
                Demo controls, not a separate contributor portal.
            </p>

            <div class="actions">
                <button data-action="accept">
                    Accept
                </button>

                <button data-action="decline">
                    Decline
                </button>

                <button data-action="fail" class="danger">
                    Simulate failure
                </button>
            </div>
        </div>
    `;
}

// --------------------------------------------------
// Task detail: operator controls
// --------------------------------------------------

function renderOperatorControls(task) {
    if (task.state === 'accepted') {
        return '';
    }

    const eligible = eligibleContributors(task);

    const disabled = busy || !connected;

    const canWithdraw = [
        'routing',
        'offered'
    ].includes(task.state);

    return `
        <div class="section">
            <h3>Operator controls</h3>

            <fieldset
                ${disabled ? 'disabled' : ''}
                style="border:0;padding:0;margin:0;min-width:0"
            >
                <label>
                    Eligible contributor

                    <select
                        id="contributor"
                        ${eligible.length ? '' : 'disabled'}
                    >
                        ${eligible.length
                            ? eligible.map(contributor => `
                                <option value="${esc(contributor.id)}">
                                    ${esc(contributor.name)}
                                </option>
                            `).join('')
                            : '<option>No eligible contributors</option>'}
                    </select>
                </label>

                <div class="actions">
                    <button
                        data-action="assign"
                        class="primary"
                        ${eligible.length ? '' : 'disabled'}
                    >
                        ${task.state === 'offered'
                            ? 'Replace offer'
                            : 'Assign manually'}
                    </button>

                    ${canWithdraw ? `
                        <button
                            data-action="cancel"
                            class="danger"
                        >
                            Withdraw
                        </button>
                    ` : ''}
                </div>

                ${renderRoutingControls(task)}
                ${renderContributorResponse(task)}
            </fieldset>
        </div>
    `;
}

// --------------------------------------------------
// Activity history
// --------------------------------------------------

function renderHistory(events) {
    return `
        <div class="section">
            <h3>
                Activity history
                <span class="muted">(${events.length})</span>
            </h3>

            <ol class="history">
                ${events.map(event => `
                    <li>
                        ${esc(event.message)}

                        <small>
                            ${esc(event.actor)}
                            ·
                            ${esc(new Date(event.at).toLocaleString())}
                        </small>
                    </li>
                `).join('')}
            </ol>
        </div>
    `;
}

// --------------------------------------------------
// Task detail panel
// --------------------------------------------------

function renderTaskDetail() {
    const detail = $('#detail');
    const task = selectedTask();

    if (!task) {
        detail.innerHTML = '<p>Select a task to inspect it.</p>';

        delete detail.dataset.task;
        lastDetail = '';

        return;
    }

    const events = state.events.filter(
        event => event.task_id === task.id
    );

    // Rebuild the panel only when relevant state changes.
    // Otherwise update the elapsed-time labels in place.
    const key = JSON.stringify([
        task.id,
        task.version,
        events.length,
        isLongPending(task),
        busy,
        connected
    ]);

    if (key !== lastDetail) {
        const sameTask = detail.dataset.task === task.id;

        const previousContributor = $('#contributor')?.value;
        const previousScenario = $('#scenario')?.value;

        const previousHistoryScroll =
            detail.querySelector('.history')?.scrollTop ?? 0;

        detail.dataset.task = task.id;

        detail.innerHTML = `
            <div class="detail-top">
                <span class="eyebrow">TASK DETAILS</span>
                ${badge(task)}
            </div>

            <h2>${esc(task.title)}</h2>

            <div class="facts">
                <div>
                    <span>Expertise</span>
                    ${esc(task.expertise)}
                </div>

                <div>
                    <span>Priority</span>
                    ${esc(task.priority)}
                </div>

                <div>
                    <span>Current contributor</span>
                    ${esc(person(task.assignee))}
                </div>

                <div>
                    <span>Created</span>
                    <span id="detail-age"></span>
                </div>
            </div>

            ${renderNotice(task)}
            ${renderOperatorControls(task)}
            ${renderHistory(events)}
        `;

        const contributor = $('#contributor');
        const scenario = $('#scenario');

        // Preserve operator selections during live updates.
        if (contributor) {
            const preferred = sameTask && previousContributor
                ? previousContributor
                : task.assignee;

            if (
                preferred &&
                Array.from(contributor.options).some(
                    option => option.value === preferred
                )
            ) {
                contributor.value = preferred;
            }
        }

        if (sameTask && previousScenario && scenario) {
            scenario.value = previousScenario;
        }

        if (sameTask) {
            const history = detail.querySelector('.history');

            if (history) {
                history.scrollTop = previousHistoryScroll;
            }
        }

        lastDetail = key;
    }

    $('#detail-age').textContent =
        `${age(state.now - task.created)} ago`;

    const routingAge = $('#routing-age');

    if (routingAge) {
        routingAge.textContent = age(
            state.now - task.routing_started
        );
    }
}

// --------------------------------------------------
// Main rendering
// --------------------------------------------------

function render() {
    if (!state) {
        return;
    }

    renderMetrics();
    renderFilters();
    renderTasks();
    renderContributors();
    renderTaskDetail();

    $('#new').disabled = busy || !connected;
}

// --------------------------------------------------
// Task actions
// --------------------------------------------------

async function handleTaskAction(event) {
    const button = event.target.closest('[data-action]');

    if (!button || busy || !connected) {
        return;
    }

    const task = selectedTask();

    if (!task) {
        return;
    }

    const payload = {
        action: button.dataset.action,
        version: task.version,
        contributor: $('#contributor')?.value,
        scenario: $('#scenario')?.value
    };

    busy = true;
    render();

    try {
        await post(
            `/api/tasks/${encodeURIComponent(task.id)}/actions`,
            payload
        );

        toast('Task updated');
    } catch (error) {
        toast(error.message);
    } finally {
        await refreshAfterMutation();

        busy = false;
        render();
    }
}

// --------------------------------------------------
// Task creation
// --------------------------------------------------

function openCreateDialog() {
    if (!state || !connected) {
        toast('Connect to the server first.');
        return;
    }

    if (busy) {
        return;
    }

    createForm.reset();
    $('#form-error').textContent = '';

    const expertiseSelect = createForm.querySelector(
        'select[name="expertise"]'
    );

    expertiseSelect.innerHTML = state.expertise.map(skill => `
        <option value="${esc(skill)}">
            ${esc(skill)}
        </option>
    `).join('');

    dialog.showModal();
}

function setFormDisabled(disabled) {
    createForm.querySelectorAll(
        'button[type="submit"]'
    ).forEach(button => {
        button.disabled = disabled;
    });

    $('#close').disabled = disabled;
}

async function handleCreateTask(event) {
    event.preventDefault();

    if (busy) {
        return;
    }

    if (!connected) {
        $('#form-error').textContent =
            'Server is offline. Please try again.';

        return;
    }

    const data = Object.fromEntries(
        new FormData(createForm)
    );

    data.submit = event.submitter?.value !== 'draft';

    $('#form-error').textContent = '';

    busy = true;

    setFormDisabled(true);
    render();

    try {
        const task = await post('/api/tasks', data);

        filter = 'all';
        $('#search').value = '';

        // Wait for the post-mutation snapshot before
        // selecting the newly created task.
        await refreshAfterMutation();

        selected = task.id;

        dialog.close();

        toast('Task created');
    } catch (error) {
        $('#form-error').textContent = error.message;
    } finally {
        busy = false;

        setFormDisabled(false);
        render();
    }
}

// --------------------------------------------------
// Event listeners
// --------------------------------------------------

$('#search').addEventListener('input', () => {
    if (state) {
        renderTasks();
    }
});

$('#filters').addEventListener('click', event => {
    const button = event.target.closest('[data-filter]');

    if (!button || !state) {
        return;
    }

    filter = button.dataset.filter;

    renderFilters();
    renderTasks();
});

$('#rows').addEventListener('click', event => {
    const button = event.target.closest('[data-task]');

    if (!button || !state) {
        return;
    }

    selected = button.dataset.task;

    renderTasks();
    renderTaskDetail();
});

$('#detail').addEventListener(
    'click',
    handleTaskAction
);

$('#new').addEventListener(
    'click',
    openCreateDialog
);

$('#close').addEventListener('click', () => {
    if (!busy) {
        dialog.close();
    }
});

dialog.addEventListener('cancel', event => {
    if (busy) {
        event.preventDefault();
    }
});

createForm.addEventListener(
    'submit',
    handleCreateTask
);

// --------------------------------------------------
// Application initialization
// --------------------------------------------------

refresh();

setInterval(refresh, POLL_INTERVAL);
