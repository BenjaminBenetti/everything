# Everything architecture

Exported from [ChatGPT Pages](https://chatgpt.com/space/page_2b6d7736601c8191bdf3ef991520ee7c) on 2026-10-11. Source last updated 2026-10-10.

[Back to the concept and high-level map](overview.md)

## Main agent harness

**Decision: Pi powers the main agents.** Everything directly controls one or more main agents whose names are chosen by the user using Pi. Fleet manages the delegated agents and their runtimes through its own separate system; Pi is selected only for the main agents.

### User interruption

A user message interrupts the main agent's current execution and is injected into its conversation so the agent can respond promptly. The agent replies through its explicit messaging tool. After replying, it can attempt to resume its previous work or continue according to the user's new direction.

```mermaid
flowchart TD
    U["User"]
    subgraph APP["Everything"]
        M["Named main agents powered by Pi"]
    end
    subgraph FLEET["Fleet"]
        F["Orchestration and instance management"]
        A["Delegated agents with Fleet-managed runtimes"]
    end
    U -->|"Messages interrupt the main agent"| M
    M -->|"Explicit messaging tool"| U
    M -->|"Delegate and control through Fleet MCP"| F
    F -->|"Launch and manage"| A
    A -->|"May message the main agent"| F
    F -->|"Deliver message and wake main agent"| M
```

## Kubernetes deployment

Everything will be self-hosted on Kubernetes with six core pods. The artifact service adds one pod for each running dynamic artifact and a short-lived Job for each image build.

| Pod | Responsibility |
| --- | --- |
| Keycloak | Authentication and user management for the single user. |
| Everything | Application API, conversation and message handling, Web Push delivery, main-agent management, and Pi running one or more named main agents. |
| UI | Serve the React progressive web app (PWA), styled with Tailwind CSS. |
| Artifact service | Track shared artifacts in PostgreSQL, store published files and build sources, build images, run dynamic artifacts, and serve artifacts on the artifact host. |
| Registry | Store artifact images, with access controlled by the artifact service. |
| PostgreSQL | Persistent database server with separate databases for Keycloak, Everything, and the artifact service, plus a database holding each dynamic artifact's own schema. Everything stores main-agent definitions and settings here. |

This is a single-user system. Keycloak provides login; no multi-user authorization or role model is planned.

The Everything pod is the application's core. Its API lets the UI send and retrieve messages and access conversations. The API, main-agent management, and Pi runtime share this pod because they are closely coupled. It also handles Web Push delivery for the installed PWA, as described in [User Surfaces](user-surfaces.md).

```mermaid
flowchart TD
    B["User browser or installed PWA"]
    subgraph K8S["Everything on Kubernetes - six core pods"]
        UI["UI pod / React PWA and Tailwind CSS"]
        KC["Keycloak pod / single-user authentication"]
        PG["PostgreSQL pod / Keycloak, Everything, artifact, and artifact data databases"]
        PGV["Persistent PVC for PostgreSQL data"]
        KC <-->|"Store authentication data"| PG
        PG <-->|"Persist database files"| PGV
        subgraph EP["Everything pod"]
            API["Application API / messages and conversations"]
            M["Main-agent management / Pi main agents"]
            API <-->|"Manage and interact with main agents"| M
        end
        API <-->|"Store main-agent definitions and settings"| PG
        P["Per-agent PVCs / separate mounted folders"]
        C["Persistent mounts / Pi JSONL sessions, configuration and state"]
        M <-->|"Read and write agent files"| P
        M <-->|"Preserve Pi state"| C
        ART["Artifact service pod / records, files, builds, routing"]
        REG["Registry pod / artifact images"]
        AP["Dynamic artifact pods / separate namespace"]
        M -->|"Artifact tools"| ART
        API -->|"List artifacts and issue view grants"| ART
        ART <-->|"Store artifact records"| PG
        ART -->|"Build and store images"| REG
        ART -->|"Run and route requests"| AP
        AP <-->|"Own schemas"| PG
    end
    UI -->|"Serve the application"| B
    ART -->|"Serve artifacts on the artifact host"| B
    B <-->|"Sign in"| KC
    B <-->|"Send messages and retrieve conversations through the UI"| API
    M <-->|"Fleet MCP"| F["Fleet / delegated agents and their separate runtimes"]
```

Fleet continues to own delegated-agent execution. The Pi agents in the Everything pod are the main agents only.

### Persistence and restart behavior

Each main agent has its own folder in the Everything pod, backed by its own persistent volume claim (PVC). Notes, memory, and work files stay in that agent's storage, including the source of artifacts it is working on. Published artifacts belong to the artifact service described below, not to any agent's folder.

For now, Pi sessions use Pi's native JSONL files on persistent disk backed by a PVC. Everything reopens the appropriate session when restoring a main agent after a restart. The initial implementation keeps Pi's existing session persistence; a custom PostgreSQL session adapter is deferred.

All application and agent data must survive pod restarts and replacement. Alongside agent files, this includes conversations, saved messages, agent sessions and stored runtime state, Pi and application configuration, credentials, Keycloak data, published artifacts, artifact images, and the databases and disks of dynamic artifacts. Persistent storage must cover all of this state; it must not rely on a pod's ephemeral filesystem.

Losing an in-flight message during a restart is acceptable. Strict message-delivery guarantees are not required. This exception does not extend to already stored messages, conversations, or other persistent data.

### Database storage

A PostgreSQL container runs in its own pod with a persistent PVC for database files. Keycloak stores its data in a dedicated database on this server. PostgreSQL is supported directly by Keycloak. [Keycloak database documentation](https://www.keycloak.org/server/db)

Everything stores its main-agent definitions, user-chosen names, and settings in a separate application database on the same PostgreSQL server. Everything owns the list of agents and uses their saved definitions to create or restore Pi sessions. An agent's definition persists independently of whether that agent is currently running. Agent names are not hard-coded.

The artifact service stores artifact records, revisions, builds, and deployments in its own database. Dynamic artifacts that request persistence each get a role and schema in a separate `artifact_data` database, so artifact code never shares a database with application data.

## Apps

The product and teammate tools use apps. The backing service and stored/API identifiers retain the name `artifact`. Tools identify an existing app with the `app` argument, and `list_apps` returns an `apps` list.

**Decision: apps are tracked, shared records served by a dedicated app service.** An app is a named, linkable piece of work that main agents publish for the user: static files, or a containerized application built from a Dockerfile. The app service keeps every app in PostgreSQL, so main agents list, inspect, version, and manage apps through tool calls instead of writing loose files to a shared volume.

### Shared ownership

Apps belong to the user, not to a main agent. Every main agent can list, check out, publish, build, deploy, stop, and delete any app; app queries are scoped to the user's account. The app service records which main agent created each app and which made each revision, build, and deployment. Authorship is shown to the user and to other main agents; it never limits access. Deleting a main agent leaves its apps in place.

### Kinds and releases

Each app has a kind, chosen when it is created and fixed afterwards:

- A **static** app serves files. Each publish creates a revision, and one revision is live.
- A **dynamic** app runs a container image built from a Dockerfile. Each build creates an image, and one deployment, a build with its runtime settings, is live.

Main agents are coding agents with their own workspaces. A main agent writes an app's source in its workspace and sends a directory to the app service through a tool call; the app service stores an immutable snapshot. The workspace is the working copy, and the app service holds the published history. Re-activating an earlier revision, or deploying an earlier build, rolls an app back.

The app service keeps the full source of every static revision and every build, so any main agent can check out an app, change it, and publish again, including work another main agent started. Files are stored by content hash, with PostgreSQL mapping each path to its hash; a publish uploads only files the service does not already have. Each app keeps its 20 newest revisions, builds, and deployments, always including the live ones. Reclaiming unreferenced content and registry storage is deferred.

### Agent tools

Main agents manage apps only through these tools, which call the app service's internal API. Directory paths are relative to the calling agent's workspace, or absolute under `/workspace` as its pod names it; paths that resolve outside it or into its private `.pi` directory, including through symbolic links, are refused.

| Tool | Kind | Purpose |
| --- | --- | --- |
| `create_app` | Both | Create a static or dynamic app with a slug, title, and description. The link can be shared before anything is published. |
| `list_apps` | Both | List every app with its kind, live release, status, and authors. |
| `get_app` | Both | Show metadata, the live release, recent revisions or builds, and runtime status. |
| `update_app` | Both | Change the title or description. The slug and kind never change, so links stay valid. |
| `delete_app` | Both | Remove the app with its revisions or images, and any pod, database schema, and disk. |
| `checkout_app` | Both | Copy the source of the live release, or of a given revision or build, into a workspace directory. |
| `publish_app` | Static | Snapshot a workspace directory as a revision and make it live, or re-activate an earlier revision. |
| `build_app` | Dynamic | Upload a workspace directory as build source, respecting `.dockerignore`, and start an image build from its Dockerfile. Returns a build ID immediately. |
| `get_app_build` | Dynamic | Show build status, image digest, and the end of the build log, optionally waiting briefly. |
| `deploy_app` | Dynamic | Make a build live with its CPU, memory, port, environment, database, disk, and health-check settings. Defaults to the latest successful build. |
| `stop_app` | Dynamic | Stop the app's pod and keep its database and disk. |
| `get_app_logs` | Dynamic | Show recent container logs, including those from the last crash. |
| `view_app` | Both | Return a short-lived pass and in-cluster links that open the app from the main agent's own pod as the user sees it, with ready-to-run curl and headless Chromium commands for reading its HTML, calling its API, or taking a screenshot. |

Builds return immediately so a main agent stays responsive to the user, and waiting tools return early when the user interrupts. A later version may wake the main agent when a build finishes.

`publish_app` and `deploy_app` accept an optional `basedOn` release. If another main agent has released the app since, the call fails with a conflict naming the newer release and its author; the caller checks it out, merges its changes, and tries again. The app service applies one change per app at a time.

The main-agent prompt says to look for an existing app before creating another, and how dynamic apps must behave: listen on `PORT`, serve routes from `/` because requests arrive without the app's prefix, use `BASE_PATH` only to build absolute links and asset URLs, and run without root. It also says to check an app with `view_app` after publishing or deploying, before sharing its link.

Images are always built by the app service from uploaded source; nothing pushes images to the registry directly. A way for main agents to query an app's database while debugging is deferred.

### Dynamic apps

1. **Build.** The app service stores the uploaded source, records the build, and starts a rootless BuildKit Job in a separate `everything-builds` namespace. The Job fetches the source from the app service, builds the image, and pushes it to the registry. The app service records the image digest and keeps the build log.
2. **Store.** The registry runs CNCF Distribution with one account: the chart renders its password file, the push credential build jobs use, and the pull credential app pods name. The app service reads each pushed image's digest through the registry's API and records it with the build, so images reach the registry only through builds.
3. **Deploy.** The app service stores the desired deployment in PostgreSQL and reconciles Kubernetes to match: a Secret with database credentials, a persistent volume claim when a disk is requested, the workload, and an internal Service. Images are referenced by digest. An app with a disk runs as a one-replica StatefulSet; one without a disk runs as a Deployment. Reconciliation runs on startup and after every change, so restarts and lost pods repair themselves.
4. **Serve.** The app service forwards the app's requests to its pod, as described under [Serving and access](#serving-and-access).

Each app pod receives:

- `PORT`, the port it must listen on, and `BASE_PATH`, the app's `/slug` prefix. The app service removes that prefix before forwarding a request, so the app serves its routes from `/` and uses `BASE_PATH` only to build absolute links and asset URLs. Root-relative redirects are kept under the prefix.
- When it requests a database, its own PostgreSQL role and schema in the `artifact_data` database, as `DATABASE_URL` and the standard `PG*` variables. The role owns only that schema, uses it as its search path, and has a connection limit.
- When it requests a disk, a persistent volume mounted at `/data`.
- A writable `/tmp`.

Artifact pods run in a separate `everything-artifacts` namespace as a non-root user without a Kubernetes API token. Each dynamic app release stores its own CPU and memory requests and limits. Teammates can change them with `deploy_app` and inspect them with `get_app`. Requests from the internet reach a pod through the app host and the app service, and pods can open connections to the internet. An app's database and disk survive stops and redeployments. Deleting the app removes them.

### Serving and access

**Decision: apps are served from a separate app hostname, routed by path.** `global.externalArtifactHostname` sits beside `global.externalHostname`, and a second Ingress routes it to the app service. Each app lives at `<artifact origin>/<slug>/`. An app page on the application's own origin could call the Everything API with the user's session cookie and pass its origin checks, so apps never share that origin.

The app hostname shares the application's registrable domain, such as `artifacts.example.com` beside `everything.example.com`. The two are then different origins but the same site, so the app host's login cookie still works inside the application's split view in browsers that block third-party cookies. Artifact pages cannot act as the user: the API rejects cookie-authenticated changes from any other origin and sends no CORS headers, so cross-origin pages cannot read its responses.

Locally, the app origin is `http://localhost:8081`: the same hostname on a second forwarded port, which is also a different origin on the same site. An Ingress routes by hostname, not port, so the local Ingress controller listens on a second entrypoint for the app Ingress.

**Decision: apps are private.** Viewing any app requires the user's login. Public apps come later, once private apps work end to end; until then, external callers such as webhooks cannot reach a dynamic app.

- From the UI, opening an app asks the Everything API for a one-time view grant, which it requests from the app service for the signed-in user. The app host exchanges the grant for its own host-only session cookie.
- Opening an app link without that cookie, such as one sent in a message, redirects to an application page that obtains a grant, after sign-in if needed, and returns to the requested page.
- The app host routes only to the app service. Artifact pods are never exposed directly.
- Static revisions are served from the content store: `index.html` by default, content types from file extensions, and ETags from content hashes.
- Requests for a dynamic app are forwarded to its Service with the slug prefix removed and `X-Forwarded-Prefix` set. The app service removes its own and the application's login cookies before forwarding, keeping the app's own cookies and headers, and keeps root-relative redirects under the app's path. WebSocket handshakes go through the same routes and decisions, and the app service relays each socket message by message, with the same credential protection as HTTP responses and periodic rechecks of the viewer's access.
- The UI lists apps through the Everything API, which calls the app service, so Everything remains the browser's only login authority.
- Main agents view apps from their own pods with short-lived passes that Everything requests from the app service's internal API on their behalf; pods never hold Keycloak credentials. A pass is opaque, stored hashed, limited to one app of one owner, and valid for ten minutes. It is sent as a bearer token, or a sign-in link stores it in a cookie for a headless browser; the cookie is `Secure` only over HTTPS because main agents reach the app host over plain HTTP inside the cluster. The app host strips the pass before forwarding to a dynamic app and leaves the app's own `Authorization` headers alone.

Everything authenticates to the app service's internal API with a Keycloak service client, verified through `@everything/security`. Each call carries the user's scope and the acting main agent for authorship. The internal API is reachable only inside the cluster.

### Deployment requirements

- **Build privileges.** Rootless BuildKit generally needs looser seccomp and AppArmor profiles than the restricted Pod Security Standard allows. Builds run in their own namespace with that exception.
- **Registry address.** Nodes, not pods, pull images. They pull through the registry's NodePort on their own localhost, which container runtimes reach over plain HTTP; this works in Minikube and wherever kube-proxy serves node ports on localhost. Other clusters set `artifactRegistry.pullHost` to an address their nodes trust.
- **Chart support.** The generic chart gains service-account and RBAC settings (`apiAccess`) and node ports in `serviceDefaults`, a second Ingress for `global.externalArtifactHostname` with its own origin and annotations, a template rendering the registry's credentials, and the two additional namespaces. The app service's Role is limited to the `everything-artifacts` and `everything-builds` namespaces. Apps no longer use the chart's `sharedVolumes`.

```mermaid
flowchart TD
    B["User browser or installed PWA"]
    subgraph EP["Everything pod"]
        API["Application API"]
        T["Main agents / workspace source and artifact tools"]
    end
    subgraph AS["Artifact service pod"]
        AR["Artifact records, revisions, builds / artifact database"]
        CS["Content store / published files and build sources"]
        RC["Reconciler"]
        RT["Routing and access / artifact host"]
    end
    REG["Registry pod / artifact images"]
    subgraph BN["everything-builds namespace"]
        BJ["Build Job / rootless BuildKit"]
    end
    subgraph AN["everything-artifacts namespace"]
        AP["Dynamic artifact pod / PORT, BASE_PATH, /data"]
    end
    PG["PostgreSQL / artifact_data schema per artifact"]
    T -->|"Create, check out, publish, build, deploy"| AR
    API -->|"List artifacts and issue view grants"| AR
    AR --- CS
    AR -->|"Start build"| BJ
    BJ -->|"Fetch build source"| CS
    BJ -->|"Push image"| REG
    RC -->|"Create workload, Secret, and disk"| AP
    REG -->|"Image pulled by digest"| AP
    AP <-->|"Own schema"| PG
    B -->|"Open artifact with view grant"| RT
    RT -->|"Static files"| CS
    RT -->|"Forward without user cookies"| AP
```
