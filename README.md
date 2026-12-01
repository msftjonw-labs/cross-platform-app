# cross-platform-app

A TypeScript task-management REST API for Node.js 24, Linux containers, and Windows Nano Server containers.

## Run locally

Install Node.js 24, then:

```sh
npm ci
npm run build
```

Set `Api__Key` to a secret of at least 32 characters before starting:

```sh
# Linux / macOS
export Api__Key="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
npm start
```

```powershell
# Windows PowerShell
$env:Api__Key = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
npm start
```

Use `npm run dev` for native TypeScript execution with automatic restarts.
Run `npm test` for type checking and tests, or `npm run check` for type checking alone.
`npm run build` compiles the application into `dist/`; no .NET SDK is required.

## Configuration

| Environment variable | Default | Description |
| --- | --- | --- |
| `Api__Key` | Required | Secret of at least 32 characters, sent as `X-Api-Key`. |
| `Storage__Directory` | `./data` | Directory containing `tasks.json`, relative to the working directory. |
| `Overdue__IntervalSeconds` | `60` | Overdue scan interval, from 1 to 86400 seconds. |
| `PORT` | `8080` | HTTP port. The server listens on all interfaces. |

The JSON store retains the previous API's camel-case data format and string statuses.
Point `Storage__Directory` at the existing data directory when migrating, with the old process stopped first.
Writes are serialized and atomically replace the store. A heartbeat-backed lock prevents concurrent
Node.js processes from writing the same file and automatically recovers stale locks after a crash.
Use one application instance per data directory; containers need a persistent volume to retain data.
Overdue flags are refreshed at startup and periodically, and completed tasks are never overdue.

## API

`GET /healthz` returns `{"status":"ok"}` without authentication.
All other endpoints require exactly one `X-Api-Key` header. Send JSON bodies with `Content-Type: application/json`.
Validation failures return HTTP 400, invalid credentials return 401, and missing resources return 404.

| Method | Path | Body / query |
| --- | --- | --- |
| GET | `/projects` | List projects. |
| POST | `/projects` | `{"name":"Example"}` |
| GET | `/projects/{id}` | Get a project. |
| GET | `/tasks` | Optional `projectId`, `status`, and `overdue=true\|false` query filters. |
| POST | `/tasks` | `{"projectId":"<uuid>","title":"Example","description":null,"assignee":null,"dueAt":null}` |
| GET | `/tasks/{id}` | Get a task. |
| PUT | `/tasks/{id}/assignment` | `{"assignee":"Alex"}` or `{"assignee":null}` to unassign. |
| POST | `/tasks/{id}/status-updates` | `{"status":"InProgress"}` |
| GET | `/tasks/{id}/status-updates` | Get status history. |

Names, titles, and assignees must be non-blank and at most 200 characters after trimming.
Descriptions may contain at most 4000 characters. Due dates are ISO 8601 timestamps with a timezone.
Statuses are `Todo`, `InProgress`, and `Done`. New tasks start as `Todo`.
Project and task creation return HTTP 201 and a `Location` header.

## Containers

Linux:

```sh
docker build -f Dockerfile.linux -t task-api .
docker run --rm -p 8080:8080 --env Api__Key -v task-data:/data task-api
```

Windows (run on a compatible Windows host with Docker in Windows-container mode):

```powershell
docker build -f Dockerfile.windows -t task-api .
docker run --rm -p 8080:8080 --env Api__Key -v task-data:C:/data task-api
```

Both images run as a non-administrator/non-root user and listen on port 8080.
The Windows image builds on Server Core and copies the Node.js runtime and compiled application
into Nano Server LTSC 2022. Its Node.js download is checksum-verified; override both `NODE_VERSION`
and `NODE_SHA256` build arguments together when upgrading.
