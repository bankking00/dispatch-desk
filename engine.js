
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export const expertise = [
    'Finance',
    'Healthcare',
    'Data analysis',
    'Operations'
];

export class DomainError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

export function createEngine(
    path = 'dispatch.sqlite',
    {
        now = Date.now,
        random = Math.random,
        seed = true
    } = {}
) {
    const db = new DatabaseSync(path);

    // Database configuration and schema
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS contributors (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            skills TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            expertise TEXT NOT NULL,
            priority TEXT NOT NULL,
            created INTEGER NOT NULL,
            state TEXT NOT NULL CHECK (
                state IN (
                    'draft',
                    'routing',
                    'offered',
                    'accepted',
                    'recovery'
                )
            ),
            assignee TEXT REFERENCES contributors(id),
            request_id TEXT,
            version INTEGER NOT NULL DEFAULT 0,

            CHECK (
                (
                    state IN ('offered', 'accepted')
                    AND assignee IS NOT NULL
                )
                OR
                (
                    state NOT IN ('offered', 'accepted')
                    AND assignee IS NULL
                )
            )
        );

        CREATE TABLE IF NOT EXISTS requests (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL REFERENCES tasks(id),
            created INTEGER NOT NULL,
            due INTEGER,
            result TEXT,
            processed INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL REFERENCES tasks(id),
            at INTEGER NOT NULL,
            actor TEXT NOT NULL,
            message TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS metadata (
            key TEXT PRIMARY KEY
        );
    `);

    // Database helpers
    const all = (sql, ...args) =>
        db.prepare(sql).all(...args);

    const get = (sql, ...args) =>
        db.prepare(sql).get(...args);

    const run = (sql, ...args) =>
        db.prepare(sql).run(...args);

    // Keep state changes and activity events atomic.
    function tx(fn) {
        db.exec('BEGIN IMMEDIATE');

        try {
            const result = fn();
            db.exec('COMMIT');
            return result;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    // Activity history
    function event(id, actor, message) {
        run(
            `INSERT INTO events (
                task_id, at, actor, message
            ) VALUES (?, ?, ?, ?)`,
            id,
            now(),
            actor,
            message
        );
    }

    // Retrieve a task or return a domain error.
    function task(id) {
        const record = get(
            'SELECT * FROM tasks WHERE id = ?',
            id
        );

        if (!record) {
            throw new DomainError('Task not found', 404);
        }

        return record;
    }

    function contributors() {
        return all(
            'SELECT * FROM contributors ORDER BY name'
        ).map(contributor => ({
            ...contributor,
            skills: JSON.parse(contributor.skills)
        }));
    }

    // Match contributors by required expertise.
    function eligible(t) {
        return contributors().filter(contributor =>
            contributor.skills.includes(t.expertise)
        );
    }

    // Every state transition increments the task version.
    function change(
        t,
        state,
        assignee = null,
        request = null
    ) {
        return run(
            `UPDATE tasks
             SET state = ?,
                 assignee = ?,
                 request_id = ?,
                 version = version + 1
             WHERE id = ?`,
            state,
            assignee,
            request,
            t.id
        );
    }

    // The following state transition removes or replaces
    // the current request's authority to modify the task.
    function invalidate(t) {
        if (t.request_id) {
            event(
                t.id,
                'Operator',
                'Pending request superseded; any later result will be ignored.'
            );
        }
    }

    // Task creation
    function add({
        title,
        expertise: skill,
        priority = 'Normal'
    }) {
        if (
            typeof title !== 'string' ||
            !title.trim() ||
            title.trim().length > 120 ||
            !expertise.includes(skill) ||
            !['Normal', 'High'].includes(priority)
        ) {
            throw new DomainError(
                'Enter a title (1–120 characters), expertise and valid priority.'
            );
        }

        const id = randomUUID();

        run(
            `INSERT INTO tasks (
                id, title, expertise, priority, created, state
            ) VALUES (?, ?, ?, ?, ?, ?)`,
            id,
            title.trim(),
            skill,
            priority,
            now(),
            'draft'
        );

        event(id, 'Operator', 'Task created.');

        return task(id);
    }

    // Persist the simulated routing response so that
    // pending requests survive application restarts.
    function route(t, scenario = 'random') {
        const scenarios = [
            'random',
            'match',
            'never',
            'no-match'
        ];

        if (!scenarios.includes(scenario)) {
            throw new DomainError(
                'Invalid simulation scenario'
            );
        }

        invalidate(t);

        const options = eligible(t);

        // Normal routing has a 20% chance of never returning.
        const stuck =
            scenario === 'never' ||
            (scenario === 'random' && random() < 0.2);

        const result =
            scenario === 'no-match' || !options.length
                ? null
                : options[
                    Math.min(
                        options.length - 1,
                        Math.floor(random() * options.length)
                    )
                ].id;

        const id = randomUUID();

        // Successful responses arrive after 5–20 seconds.
        // A null due date represents an unresolved request.
        const due = stuck
            ? null
            : now() + 5000 + Math.floor(random() * 15001);

        run(
            `INSERT INTO requests (
                id, task_id, created, due, result
            ) VALUES (?, ?, ?, ?, ?)`,
            id,
            t.id,
            now(),
            due,
            result
        );

        change(t, 'routing', null, id);

        event(
            t.id,
            'Router',
            `Routing requested (${id.slice(0, 8)}).`
        );
    }

    // Operator actions and simulated contributor responses
    function act(
        id,
        {
            action,
            version,
            contributor,
            scenario = 'random'
        }
    ) {
        return tx(() => {
            const t = task(id);

            // Optimistic concurrency protection.
            if (
                !Number.isInteger(version) ||
                version !== t.version
            ) {
                throw new DomainError(
                    'Task changed. Refresh and try again.',
                    409
                );
            }

            // Acceptance is terminal within this workflow.
            if (t.state === 'accepted') {
                throw new DomainError(
                    'Accepted tasks are final.',
                    409
                );
            }

            switch (action) {
                case 'route': {
                    if (
                        !['draft', 'routing', 'recovery']
                            .includes(t.state)
                    ) {
                        throw new DomainError(
                            'Resolve the current offer first.',
                            409
                        );
                    }

                    route(t, scenario);
                    break;
                }

                case 'assign': {
                    const c = eligible(t).find(
                        item => item.id === contributor
                    );

                    if (!c) {
                        throw new DomainError(
                            'Choose a contributor with matching expertise.'
                        );
                    }

                    invalidate(t);

                    change(t, 'offered', c.id);

                    const replacement = t.assignee
                        ? ' (replacing previous offer)'
                        : '';

                    event(
                        id,
                        'Operator',
                        `Manually offered to ${c.name}${replacement}.`
                    );

                    break;
                }

                case 'cancel': {
                    if (
                        !['routing', 'offered'].includes(t.state)
                    ) {
                        throw new DomainError(
                            'Nothing active to cancel.',
                            409
                        );
                    }

                    invalidate(t);
                    change(t, 'recovery');

                    event(
                        id,
                        'Operator',
                        'Assignment or routing withdrawn.'
                    );

                    break;
                }

                case 'accept':
                case 'decline':
                case 'fail': {
                    if (t.state !== 'offered') {
                        throw new DomainError(
                            'No active offer.',
                            409
                        );
                    }

                    const c = contributors().find(
                        item => item.id === t.assignee
                    );

                    const accepted = action === 'accept';

                    change(
                        t,
                        accepted ? 'accepted' : 'recovery',
                        accepted ? t.assignee : null
                    );

                    const messages = {
                        accept: 'accepted assignment',
                        decline: 'declined offer',
                        fail: 'assignment failed before work began'
                    };

                    event(
                        id,
                        action === 'fail'
                            ? 'System'
                            : 'Contributor',
                        `${c.name}: ${messages[action]}.`
                    );

                    break;
                }

                default:
                    throw new DomainError('Unknown action');
            }

            return task(id);
        });
    }

    // Background worker: process all routing responses
    // that have reached their scheduled completion time.
    function tick() {
        return tx(() => {
            const due = all(
                `SELECT *
                 FROM requests
                 WHERE processed = 0
                   AND due IS NOT NULL
                   AND due <= ?
                 ORDER BY due, id`,
                now()
            );

            for (const request of due) {
                const t = task(request.task_id);

                run(
                    `UPDATE requests
                     SET processed = 1
                     WHERE id = ?`,
                    request.id
                );

                // Only the current routing request may
                // modify the task. Ignore stale responses.
                if (
                    t.state !== 'routing' ||
                    t.request_id !== request.id
                ) {
                    event(
                        t.id,
                        'Router',
                        `Late result ignored (${request.id.slice(0, 8)}): request superseded.`
                    );

                    continue;
                }

                const c = eligible(t).find(
                    item => item.id === request.result
                );

                change(
                    t,
                    c ? 'offered' : 'recovery',
                    c?.id ?? null
                );

                event(
                    t.id,
                    'Router',
                    c
                        ? `Matched ${c.name}; awaiting acceptance.`
                        : 'No eligible match returned.'
                );
            }

            return due.length;
        });
    }

    // Public application state.
    // Internal routing outcomes are deliberately excluded.
    function snapshot() {
        return {
            now: now(),
            expertise,
            contributors: contributors(),

            tasks: all(`
                SELECT
                    t.*,
                    r.created AS routing_started
                FROM tasks t
                LEFT JOIN requests r
                    ON t.request_id = r.id
                ORDER BY t.created DESC
            `),

            events: all(`
                SELECT *
                FROM events
                ORDER BY id DESC
            `)
        };
    }

    // Seed initial data only once.
    if (seed) {
        tx(() => {
            if (
                get(
                    "SELECT key FROM metadata WHERE key = 'seeded'"
                )
            ) {
                return;
            }

            const initialContributors = [
                [
                    'c1',
                    'Amara Chen',
                    ['Finance', 'Data analysis']
                ],
                [
                    'c2',
                    'Mateo Rivera',
                    ['Healthcare']
                ],
                [
                    'c3',
                    'Priya Shah',
                    ['Operations', 'Data analysis']
                ],
                [
                    'c4',
                    'Jordan Lee',
                    ['Finance', 'Operations']
                ],
                [
                    'c5',
                    'Sam Okafor',
                    ['Healthcare', 'Data analysis']
                ]
            ];

            for (
                const [id, name, skills]
                of initialContributors
            ) {
                run(
                    'INSERT INTO contributors VALUES (?, ?, ?)',
                    id,
                    name,
                    JSON.stringify(skills)
                );
            }

            const a = add({
                title: 'Validate quarterly revenue labels',
                expertise: 'Finance'
            });

            change(a, 'offered', 'c1');

            event(
                a.id,
                'Router',
                'Matched Amara Chen; awaiting acceptance.'
            );

            add({
                title: 'Review clinical annotation guide',
                expertise: 'Healthcare',
                priority: 'High'
            });

            const c = add({
                title: 'Audit warehouse exception records',
                expertise: 'Operations'
            });

            change(c, 'recovery');

            event(
                c.id,
                'Contributor',
                'Jordan Lee declined offer.'
            );

            const d = add({
                title: 'Check survey dataset quality',
                expertise: 'Data analysis'
            });

            change(d, 'accepted', 'c3');

            event(
                d.id,
                'Contributor',
                'Priya Shah accepted assignment.'
            );

            run("INSERT INTO metadata VALUES ('seeded')");
        });
    }

    // Public engine interface
    return {
        create: input => tx(() => {
            const t = add(input);

            if (input.submit !== false) {
                route(t, input.scenario ?? 'random');
            }

            return task(t.id);
        }),

        act,
        tick,
        snapshot,
        close: () => db.close()
    };
}
