
# Dispatch Desk

Dispatch Desk is a lightweight full-stack application for
expertise-based task assignment and operational monitoring.

The application combines automated background routing with manual
operator intervention, providing visibility into pending requests,
assignment failures, recovery workflows, and activity history.

No external services, credentials, or third-party runtime
dependencies are required.

## Features

- Live assignment dashboard with operational metrics.
- Task creation, draft management, search, and filtering.
- Expertise-based contributor matching.
- Asynchronous background routing.
- Simulation of delayed and unresolved requests.
- Manual assignment and assignment replacement.
- Contributor acceptance, decline, and failure simulation.
- Recovery through manual reassignment or routing retry.
- Persistent task, assignment, and activity history.
- Concurrent routing of independent tasks.
- Protection against stale updates and late routing responses.
- Responsive desktop, tablet, and mobile layouts.

## Technology Stack

| Layer | Technology |
|---|---|
| Frontend | HTML5, CSS3, JavaScript |
| Backend | Node.js |
| API | REST |
| Database | SQLite |
| Background Processing | Node.js interval worker |
| Testing | Node.js built-in test runner |

The application uses native Node.js modules to minimize setup
requirements and unnecessary dependencies.

## Getting Started

### Prerequisites

- Node.js 22.13 or newer.
- A modern web browser.

### Start the Application

Open a terminal in the project directory:

```bash
npm start
```

On Windows PowerShell, if script execution is restricted:

```powershell
npm.cmd start
```

Open the application:

http://localhost:3000

No dependency installation or external database configuration
is required.

The built-in SQLite module may emit an experimental-feature
warning when using Node.js 22.

### Configuration

| Variable | Default | Description |
|---|---|---|
| PORT | 3000 | HTTP server port |
| DB_PATH | dispatch.sqlite | SQLite database location |

The application binds to localhost for local operation.

### Database Initialization

The database is automatically created and seeded on the first
application startup.

Initial data includes five contributors with expertise across:

- Finance
- Healthcare
- Data analysis
- Operations

Sample tasks demonstrate draft, offered, accepted, and recovery
states.

Existing data is preserved when the application restarts.

### Reset the Database

To restore the initial demonstration data:

1. Stop the server.
2. Remove dispatch.sqlite.
3. Remove dispatch.sqlite-wal and dispatch.sqlite-shm if present.
4. Restart the application.

This permanently removes existing local task and activity data.

## Project Structure

```text
dispatch-desk/
├── public/
│   ├── index.html
│   ├── style.css
│   └── app.js
├── test/
│   └── engine.test.js
├── engine.js
├── server.js
├── package.json
├── .gitignore
├── README.md
├── TEST-RESULTS.txt
├── WALKTHROUGH.md
└── SUBMISSION.md
```

### Module Responsibilities

| Module | Responsibility |
|---|---|
| engine.js | Domain logic, persistence and routing simulation |
| server.js | HTTP API, background worker and static files |
| app.js | Client state, API communication and UI rendering |
| index.html | Semantic dashboard structure |
| style.css | Responsive layout and visual styling |
| engine.test.js | Deterministic automated domain tests |

## System Architecture

```mermaid
flowchart TD
    UI[Operator Dashboard]
    API[Node.js REST API]
    Engine[Assignment Engine]
    Worker[Background Routing Worker]
    DB[(SQLite Database)]

    UI <-->|HTTP / JSON| API
    API --> Engine
    Worker -->|Every 500 ms| Engine
    Engine <-->|Transactions| DB
```

The system separates frontend rendering, HTTP communication,
domain logic, and persistent storage.

The background worker operates independently of browser sessions.

## Database Design

```mermaid
erDiagram
    CONTRIBUTORS ||--o{ TASKS : assigned_to
    TASKS ||--o{ REQUESTS : generates
    TASKS ||--o{ EVENTS : records

    CONTRIBUTORS {
        text id PK
        text name
        text skills
    }

    TASKS {
        text id PK
        text title
        text expertise
        text priority
        integer created
        text state
        text assignee FK
        text request_id
        integer version
    }

    REQUESTS {
        text id PK
        text task_id FK
        integer created
        integer due
        text result
        integer processed
    }

    EVENTS {
        integer id PK
        text task_id FK
        integer at
        text actor
        text message
    }
```

The database contains four primary domain tables and a metadata
table used to prevent duplicate initialization.

Routing requests and activity events are stored independently
from the current task state, preserving operational history.

## Task Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Draft: Create task

    Draft --> Routing: Submit
    Draft --> Offered: Manual assignment

    Routing --> Offered: Match or manual assignment
    Routing --> Routing: Retry
    Routing --> Recovery: No match or withdrawal

    Offered --> Offered: Replace offer
    Offered --> Accepted: Accept
    Offered --> Recovery: Decline, failure or withdrawal

    Recovery --> Routing: Retry
    Recovery --> Offered: Manual assignment

    Accepted --> [*]
```

### Task States

| State | Description |
|---|---|
| Draft | Task created but not submitted |
| Routing | Automatic matching request is pending |
| Offered | Contributor selected; awaiting acceptance |
| Accepted | Contributor accepted; routing is complete |
| Recovery | Operator intervention is required |

Accepted is a terminal state within the assignment workflow.

### Assignment Invariant

Each task can have at most one active assignee.

- Draft, routing, and recovery require a null assignee.
- Offered and accepted require a valid assignee.

SQLite constraints enforce these rules.

## Routing Engine

Submitting a task creates a persistent routing request.

The engine identifies contributors whose areas of expertise
match the task requirements.

Under normal behavior:

- A request has a 20% probability of remaining unresolved.
- Otherwise, its simulated response is scheduled between
  5 and 20 seconds after submission.
- The response selects an eligible contributor or reports
  that no match was found.

A background worker processes due requests every 500 milliseconds.

An unresolved request has no scheduled completion time and
remains pending until an operator intervenes.

### Simulation Modes

| Mode | Behavior |
|---|---|
| Normal behavior | Standard probabilistic routing |
| Force match | Returns an eligible contributor if available |
| Force unresolved | Request remains pending indefinitely |
| Force no match | Returns an unsuccessful matching result |

Deterministic scenarios make important operational conditions
easy to demonstrate and test.

### Long-Running Requests

Requests pending for at least 20 seconds appear in the
Needs attention category.

This is an advisory threshold, not a timeout.

The system does not claim that an overdue request has failed.
Operators can continue waiting, retry routing, withdraw the
request, or assign an eligible contributor manually.

## Concurrency and Data Integrity

### Request Identity

Every routing request receives a unique immutable identifier.

A task stores the identifier of its currently authoritative
routing request.

Before applying a routing result, the engine verifies that:

1. The task is still in the routing state.
2. The response belongs to the current request.

If either condition is false, the response is ignored and the
event is recorded in the activity history.

This prevents late automatic responses from overwriting
manual assignments or newer routing requests.

### Optimistic Concurrency

Every task contains a version number.

Operator actions must include the version observed when the
action was initiated.

If the stored version has changed, the request is rejected
with HTTP 409 Conflict.

This prevents outdated actions from overwriting newer changes.

### Transactional Updates

Task transitions, routing request changes, and associated
activity events are committed within SQLite transactions.

If an operation fails, related changes are rolled back.

Transactions preserve consistent task and assignment state.

### Duplicate Processing Protection

Completed routing requests are marked as processed.

A previously processed response cannot execute again after
a subsequent worker iteration or application restart.

## Restart Persistence

Tasks, contributors, routing requests, and activity events
are persisted in SQLite.

When the server restarts:

- Existing tasks and assignments remain intact.
- Scheduled routing requests retain their due timestamps.
- Overdue scheduled responses are processed by the worker.
- Unresolved requests remain unresolved.
- Processed requests are not executed again.
- Seed data is not duplicated.

Browser refreshes do not interrupt server-side routing.

## Operator Dashboard

The dashboard polls the application state once per second.

Operators can:

- Monitor task age, priority, contributor, and status.
- Search tasks and filter by assignment state.
- Inspect long-running routing requests.
- View contributor expertise.
- Intervene before assignment acceptance.
- Recover declined or failed assignments.
- Inspect chronological activity history, newest first.

The dashboard also displays connection status and prevents
task mutations while disconnected or while another mutation
is being processed.

## REST API

### Endpoints

| Method | Endpoint | Description |
|---|---|---|
| GET | /api/state | Retrieve application state |
| POST | /api/tasks | Create and optionally submit a task |
| POST | /api/tasks/:id/actions | Execute a task action |

### Create a Task

POST /api/tasks

```json
{
    "title": "Review financial records",
    "expertise": "Finance",
    "priority": "High",
    "scenario": "match",
    "submit": true
}
```

Set submit to false to create a draft without initiating routing.

### Execute a Task Action

POST /api/tasks/:id/actions

```json
{
    "action": "assign",
    "version": 1,
    "contributor": "c1"
}
```

Use the current version returned by GET /api/state.

### Supported Actions

| Action | Description |
|---|---|
| route | Start or retry automatic routing |
| assign | Manually assign or replace an offer |
| cancel | Withdraw an active request or offer |
| accept | Accept an active offer |
| decline | Decline an active offer |
| fail | Simulate an assignment failure |

The route action optionally accepts a scenario value.

### HTTP Status Codes

| Status | Description |
|---|---|
| 200 | Successful retrieval or action |
| 201 | Task created |
| 400 | Invalid request or input |
| 404 | Task or endpoint not found |
| 409 | Stale version or invalid state transition |
| 413 | Request body exceeds size limit |
| 500 | Unexpected server error |

## Demonstration Scenarios

### 1. Routine Assignment

1. Create a Finance task.
2. Select Force matching response.
3. Click Create & route.
4. Wait for automatic matching.
5. Accept the contributor's assignment.

Expected result: the task reaches Accepted.

### 2. Unresolved Routing

1. Create a high-priority task.
2. Select Force unresolved request.
3. Wait at least 20 seconds.
4. Inspect the long-running request warning.
5. Select an eligible contributor and assign manually.

Expected result: the pending request is superseded and the
task receives a manual offer.

### 3. Late Routing Response

1. Create a task with Force matching response.
2. Immediately assign a contributor manually before the
   automatic response arrives.
3. Wait at least 20 seconds.
4. Inspect the activity history.

Expected result: the original response is ignored and the
manual assignment remains unchanged.

### 4. Assignment Recovery

1. Select a task awaiting acceptance.
2. Click Decline or Simulate failure.
3. Inspect the recorded event.
4. Retry routing or manually assign another contributor.
5. Accept the new offer.

Expected result: the task is successfully recovered and the
previous assignment history is preserved.

### 5. Concurrent Routing

1. Create a task with Force unresolved request.
2. Create another task with Force matching response.
3. Wait for the second task to receive its response.

Expected result: the unresolved request does not prevent
the second task from being assigned.

### 6. Restart Persistence

1. Create a task with Force matching response.
2. Stop the server before the routing response arrives.
3. Restart the server.
4. Refresh the browser.

Expected result: the persisted routing request completes
when due, without losing or duplicating task data.

## Automated Testing

Execute the automated test suite:

```bash
npm test
```

On Windows PowerShell:

```powershell
npm.cmd test
```

The tests use temporary SQLite databases, an injected clock,
and deterministic random values.

Tests do not modify the application's local database or wait
for real-time routing delays.

### Test Coverage

| Test | Result |
|---|---|
| Routine matching and terminal acceptance | Pass |
| Unresolved routing and outcome privacy | Pass |
| Manual assignment and late response protection | Pass |
| Concurrent routing and retry | Pass |
| Decline, no match, failure and recovery | Pass |
| Restart persistence and duplicate prevention | Pass |
| Invalid expertise and stale write protection | Pass |
| Draft submission and withdrawal | Pass |
| Routing response time boundaries | Pass |
| Transaction rollback | Pass |
| Illegal state transitions | Pass |
| Unresolved probability boundary | Pass |

### Latest Local Test Results

```text
Tests:     12
Passed:    12
Failed:    0
Cancelled: 0
Skipped:   0
Duration:  approximately 228.4 ms
```

All twelve automated tests passed on Windows.

Core browser workflows were also manually exercised, including
automatic matching, unresolved routing, manual intervention,
late response handling, recovery, concurrent routing, browser
refresh, and server restart persistence.

The final frontend refinements require a complete browser
regression check before release.

## Design Decisions and Tradeoffs

### Lightweight Native Stack

Node.js and SQLite were chosen to minimize setup complexity,
external dependencies, and infrastructure requirements.

### Human-Controlled Recovery

Unresolved requests are not automatically marked as failed.

Operators decide when to retry, withdraw, or manually assign
a task based on the available operational context.

### Simple Matching

Contributor matching uses exact expertise membership.

High priority is an operator-visible indicator rather than
an automatic scheduling preference.

Contributors may receive multiple tasks. Declining an offer
does not permanently exclude a contributor from future routing.

### Snapshot Polling

The frontend uses one-second polling rather than WebSockets.

This provides sufficient responsiveness for a small local
application while reducing implementation complexity.

### Local Persistence

SQLite provides transactional consistency and restart
persistence without a separate database service.

A distributed deployment would require additional coordination,
operational monitoring, and database capacity planning.

## Intentional Omissions

The following capabilities are outside the current scope:

- Authentication and role-based authorization.
- Separate contributor portal.
- Email or push notifications.
- Contributor capacity and availability scheduling.
- Advanced contributor ranking algorithms.
- Automatic retries and hard routing timeouts.
- Distributed job queues and external routing integrations.
- Pagination and long-term activity log retention.
- Post-acceptance work tracking.
- Comprehensive automated browser testing.
- Production deployment infrastructure.

These omissions keep the application focused on reliable
assignment routing, operator control, recovery, and persistence.

## Future Improvements

Potential next steps include:

- Authenticated operator and contributor roles.
- Contributor availability and workload management.
- Idempotency keys for task creation.
- Real-time updates through server-sent events or WebSockets.
- Paginated task and activity history.
- Routing performance metrics and operational monitoring.
- Automated browser and accessibility regression testing.
- Integration with a durable external routing service.

## Summary

Dispatch Desk demonstrates a complete local task assignment
workflow with persistent asynchronous routing, operator
intervention, safe state transitions, and recoverable failures.

The implementation prioritizes data consistency, operational
visibility, maintainability, and predictable behavior.
