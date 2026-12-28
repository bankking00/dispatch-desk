
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '../engine.js';

const START_TIME = 100_000;
const MAX_DELAY = 20_000;

// Each test gets an isolated database and a deterministic clock.
function fixture(t, random = () => 0.5) {
    let time = START_TIME;

    const directory = mkdtempSync(join(tmpdir(), 'dispatch-'));
    const path = join(directory, 'test.sqlite');
    const options = { now: () => time, random };

    let engine = createEngine(path, options);

    t.after(() => {
        engine.close();
        rmSync(directory, { recursive: true, force: true });
    });

    const get = id =>
        engine.snapshot().tasks.find(task => task.id === id);

    return {
        get e() {
            return engine;
        },

        get,

        advance(ms) {
            time += ms;
            return engine.tick();
        },

        restart() {
            engine.close();
            engine = createEngine(path, options);
        },

        act(id, action, extra = {}) {
            return engine.act(id, {
                action,
                version: get(id).version,
                ...extra
            });
        },

        create(scenario = 'match') {
            return engine.create({
                title: 'Example task',
                expertise: 'Finance',
                scenario
            });
        },

        history(id) {
            return engine.snapshot().events.filter(
                event => event.task_id === id
            );
        }
    };
}

// Test 1: Routine matching and acceptance
test('routine match and terminal acceptance', t => {
    const f = fixture(t);
    const task = f.create();

    assert.equal(task.state, 'routing');

    f.advance(12_499);

    assert.equal(f.get(task.id).state, 'routing');

    f.advance(1);

    const offer = f.get(task.id);

    assert.equal(offer.state, 'offered');
    assert.ok(['c1', 'c4'].includes(offer.assignee));

    f.act(task.id, 'accept');

    assert.equal(f.get(task.id).state, 'accepted');
    assert.equal(f.get(task.id).assignee, offer.assignee);

    assert.throws(
        () => f.act(task.id, 'assign', { contributor: 'c1' }),
        { status: 409, message: /final/ }
    );
});

// Test 2: Unresolved routing and outcome privacy
test('unresolved routing remains pending without exposing its outcome', t => {
    const f = fixture(t, () => 0.1);
    const task = f.create('random');

    f.advance(1_000_000);

    const pending = f.get(task.id);

    assert.equal(pending.state, 'routing');
    assert.equal(pending.routing_started, START_TIME);
    assert.equal(pending.assignee, null);

    assert.equal('due' in pending, false);
    assert.equal('result' in pending, false);

    f.act(task.id, 'assign', { contributor: 'c1' });

    assert.equal(f.get(task.id).assignee, 'c1');
});

// Test 3: Manual intervention and late response protection
test('late response cannot overwrite accepted manual assignment', t => {
    const f = fixture(t);
    const task = f.create();

    f.act(task.id, 'assign', { contributor: 'c1' });
    f.act(task.id, 'accept');

    const accepted = f.get(task.id);

    assert.equal(f.advance(MAX_DELAY), 1);

    assert.deepEqual(
        f.get(task.id),
        accepted
    );

    assert.ok(
        f.history(task.id).some(
            event => event.message.includes('Late result ignored')
        )
    );

    // A processed request must not execute twice.
    assert.equal(f.advance(MAX_DELAY), 0);
});

// Test 4: Concurrent routing and retry
test('retry supersedes old routing without blocking another task', t => {
    const f = fixture(t);

    const first = f.create();
    const second = f.create();

    f.act(first.id, 'route', {
        scenario: 'never'
    });

    const retry = f.get(first.id);

    assert.notEqual(
        retry.request_id,
        first.request_id
    );

    f.advance(MAX_DELAY);

    assert.deepEqual(
        f.get(first.id),
        retry
    );

    assert.equal(
        f.get(second.id).state,
        'offered'
    );

    assert.ok(
        f.history(first.id).some(
            event => event.message.includes('Late result ignored')
        )
    );
});

// Test 5: Decline, failure and recovery
test('decline, no match, failure and recovery', t => {
    const f = fixture(t);
    const task = f.create();

    f.advance(MAX_DELAY);

    // Contributor declines the initial offer.
    f.act(task.id, 'decline');

    assert.equal(f.get(task.id).state, 'recovery');
    assert.equal(f.get(task.id).assignee, null);

    // Retry returns no match.
    f.act(task.id, 'route', {
        scenario: 'no-match'
    });

    f.advance(MAX_DELAY);

    assert.equal(f.get(task.id).state, 'recovery');
    assert.equal(f.get(task.id).assignee, null);

    // Simulate an assignment failure.
    f.act(task.id, 'assign', {
        contributor: 'c1'
    });

    f.act(task.id, 'fail');

    assert.equal(f.get(task.id).state, 'recovery');
    assert.equal(f.get(task.id).assignee, null);

    // Recover and accept a new assignment.
    f.act(task.id, 'assign', {
        contributor: 'c4'
    });

    f.act(task.id, 'accept');

    assert.equal(f.get(task.id).state, 'accepted');
    assert.equal(f.get(task.id).assignee, 'c4');

    // All important transitions remain in history.
    for (const message of [
        'declined offer',
        'No eligible match',
        'assignment failed',
        'accepted assignment'
    ]) {
        assert.ok(
            f.history(task.id).some(
                event => event.message.includes(message)
            )
        );
    }
});

// Test 6: Database restart persistence
test('restart preserves requests and history without duplicate processing', t => {
    const f = fixture(t);

    const matching = f.create();
    const unresolved = f.create('never');

    const before = f.e.snapshot();

    f.restart();

    assert.deepEqual(f.e.snapshot(), before);

    f.advance(MAX_DELAY);

    assert.equal(f.get(matching.id).state, 'offered');
    assert.equal(f.get(unresolved.id).state, 'routing');

    const completed = f.e.snapshot();

    f.restart();

    assert.equal(f.advance(MAX_DELAY), 0);

    const after = f.e.snapshot();

    assert.deepEqual(after.tasks, completed.tasks);
    assert.deepEqual(after.events, completed.events);
    assert.deepEqual(
        after.contributors,
        completed.contributors
    );
});

// Test 7: Invalid expertise and stale write protection
test('invalid expertise and stale writes leave state unchanged', t => {
    const f = fixture(t);
    const task = f.create();

    const before = f.e.snapshot();

    // Healthcare contributor cannot receive a Finance task.
    assert.throws(
        () => f.act(task.id, 'assign', {
            contributor: 'c2'
        }),
        /matching expertise/
    );

    assert.deepEqual(f.e.snapshot(), before);

    f.act(task.id, 'assign', {
        contributor: 'c1'
    });

    const offered = f.e.snapshot();

    // An outdated task version must be rejected.
    assert.throws(
        () => f.e.act(task.id, {
            action: 'cancel',
            version: task.version
        }),
        { status: 409, message: /changed/ }
    );

    assert.deepEqual(f.e.snapshot(), offered);
});

// Test 8: Draft submission and withdrawal
test('draft submission and withdrawal ignore late results', t => {
    const f = fixture(t);

    const task = f.e.create({
        title: 'Draft',
        expertise: 'Finance',
        submit: false
    });

    assert.equal(task.state, 'draft');
    assert.equal(task.request_id, null);

    f.act(task.id, 'route', {
        scenario: 'match'
    });

    f.act(task.id, 'cancel');

    f.advance(MAX_DELAY);

    assert.equal(f.get(task.id).state, 'recovery');
    assert.equal(f.get(task.id).assignee, null);

    assert.ok(
        f.history(task.id).some(
            event => event.message.includes('Late result ignored')
        )
    );
});

// Test 9: Routing response time boundaries
test('routing responses respect the 5–20 second delay bounds', t => {
    for (const [random, delay] of [
        [0, 5_000],
        [0.99999, 20_000]
    ]) {
        const f = fixture(t, () => random);
        const task = f.create();

        f.advance(delay - 1);

        assert.equal(f.get(task.id).state, 'routing');

        f.advance(1);

        assert.equal(f.get(task.id).state, 'offered');
    }
});

// Test 10: Transaction rollback
test('invalid creation rolls back task and history together', t => {
    const f = fixture(t);

    const before = f.e.snapshot();

    assert.throws(
        () => f.e.create({
            title: 'Invalid scenario',
            expertise: 'Finance',
            scenario: 'unsupported'
        }),
        /Invalid simulation scenario/
    );

    assert.deepEqual(f.e.snapshot(), before);

    assert.throws(
        () => f.e.create({
            title: ' ',
            expertise: 'Finance'
        }),
        { status: 400 }
    );

    assert.deepEqual(f.e.snapshot(), before);
});

// Test 11: Illegal state transitions
test('illegal transitions cannot mutate a pending task', t => {
    const f = fixture(t);
    const task = f.create();

    const before = f.e.snapshot();

    // These actions are only valid for an existing offer.
    for (const action of [
        'accept',
        'decline',
        'fail'
    ]) {
        assert.throws(
            () => f.act(task.id, action),
            { status: 409 }
        );
    }

    assert.deepEqual(f.e.snapshot(), before);
});

// Test 12: Unresolved probability boundary
test('normal routing matches at the 20 percent probability boundary', t => {
    const f = fixture(t, () => 0.2);
    const task = f.create('random');

    f.advance(MAX_DELAY);

    assert.equal(f.get(task.id).state, 'offered');
});
