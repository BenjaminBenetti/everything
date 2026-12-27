# everything

one agent at the center of everything

See [planning](planning/README.md) for the concept, architecture, user surfaces, and interactive UI reference.

The implementation is a pnpm workspace organized by service and container:

```text
lib/
  persistence/     TypeORM entity foundations, scoped repository defaults, transactions
  security/        Verified identity, Keycloak token verification, Fastify authentication
  errors/          Expected application failure contract
  agent-contracts/ Browser-safe agent DTOs and validation limits
  artifact-contracts/ App representations and limits shared by services and the UI
  conversation-contracts/ Browser-safe chat messages, pagination, and progress
  workspace-contracts/ File and shell request schemas and bounded result contracts
  ui/              Shared React controls, branding, and fourteen-theme design tokens
  telemetry-contracts/ Telemetry filters, records, and limits shared by the API and the UI
services/
  everything/      API + main-agent lifecycle + Pi runtime + fleetd supervision
    src/           <domain>/<type>/<file>
    container/     Everything image
  ui/              React + Tailwind PWA and stateless UI host
  artifact/        App records, files, builds, workloads, and hosting
  teammate/        Internal file and Bash API, one always-running pod per teammate
  keycloak/        Authentication: optimized Keycloak image
testing/
  api/             Bruno requests, environments, and assertions
  ui/              Playwright checks against the deployed app and real Keycloak
deployment/
  helm/            The Helm chart: generic templates, one values entry per service, Keycloak realm, PostgreSQL setup, prod values
  cluster/         Namespaces applied before the release
  script/          Local cluster commands, chart checks, restart orchestration
planning/          Architecture documents and archived UI concept
.github/workflows/ CI checks, and tagged releases of images and the chart
```

Everything and Pi share a process and pod because their lifecycle is coupled. Keycloak and PostgreSQL communicate across service boundaries; they do not import Everything's code. Each service under `services/` owns its image, while PostgreSQL, the image registry for apps and Fleet, and the Docker engine sidecar fleetd builds with run their published images unchanged; one Helm chart in `deployment/helm` deploys them all, and adding a service is a values entry (see [adding a service](deployment/documentation/foundation.md#adding-a-service)). Application database migrations belong to Everything. Agents run on the model provider connected through the application; no provider or model is a deployment setting. The UI is a separate stateless Deployment, serving the React/Tailwind app at `/`. The artifact service tracks the apps teammates share, builds and runs dynamic ones, and serves them on an origin of their own (see [apps](deployment/documentation/foundation.md#apps)). fleetd, Fleet's daemon, runs inside Everything's container in the version the chart pins, connected to the cluster, and every teammate gets its MCP tools to run work in Fleet instances (see [Fleet](deployment/documentation/foundation.md#fleet)).

Shared libraries follow the same domain/type structure as services and have specific responsibilities. `@everything/persistence` provides `BaseEntity`, `OwnedEntity`, the `Repository` contract, `OwnerScope`, and an abstract `BaseRepository` with TypeORM-backed lookup/list/delete implementations. `@everything/security` provides the verified `Identity`, `TokenVerifier` contract, Keycloak verification, a Fastify authentication adapter, browser session contracts, the confidential password-grant adapter, and session encryption. `@everything/errors` provides `ApplicationError`. Services consume each library through public package exports and `workspace:*` dependencies. TypeScript packages extend `tsconfig.base.json`; each package's `tsconfig.json` type-checks sources and tests, and `tsconfig.build.json` emits `build/` without tests. See [repository conventions](AGENTS.md) for the rules.

Use Node 24.11+ and pnpm 10.34.6 (`corepack enable`, then `corepack prepare pnpm@10.34.6 --activate`). Building and testing the teammate service also requires Linux and a C compiler (`cc`) for its command supervisor. The devcontainer includes these tools.

```sh
pnpm install --frozen-lockfile
pnpm build           # Compile code, type-check tests, lint and render the Helm chart, check scripts
pnpm test            # All workspace unit tests
pnpm build:images    # Build all service container images
pnpm cluster:up      # Build, load, and deploy the local stack
pnpm cluster:forward # Serve the stack at http://localhost:8080 and apps at :8081
pnpm cluster:down    # Delete the local stack and all of its data (asks first; --yes skips)
pnpm test:api        # Bruno API collection against the local stack
pnpm test:ui         # Desktop/phone browser checks; requires cluster:forward and Chromium
pnpm test:restart    # Bruno checks before and after replacing every pod
pnpm test:telemetry  # Telemetry against a disposable OpenObserve container; --browser adds the page
pnpm test:all        # Build + checks + unit tests + Bruno + pod-replacement verification
```

The Bruno commands require the deployed Minikube stack; they use a running `cluster:forward`, or forward the ingress themselves. `test:restart` and `test:all` restart all application pods. To work on one service, use `pnpm --filter @everything/everything... build` (or `test`, `start`, `build:image`).

The UI implements welcome, Home, team, teammate chat, Channels, updates, apps, and, on desktops, telemetry surfaces with all fourteen themes. The welcome form authenticates through the API’s Keycloak back channel. Teammate profiles, avatars, and provider/model/effort selections, with an optional Fast mode request on models whose provider’s model list offers it, persist through the API. Each model offers only the effort levels, limits, image input, and speeds its provider’s model list reports (Anthropic’s `capabilities`, xAI’s `capabilities` and `input_modalities`, or `supported_reasoning_levels`, `service_tiers`, and `input_modalities` when the ChatGPT sign-in model list includes them), never ones inferred from its name; a model whose list reports no levels offers only the provider’s default effort, and validation and requests use the same levels. A saved choice the list no longer offers stays saved and is flagged until the owner picks another. Each teammate opens one ongoing conversation with paginated saved history, reply progress, and a stop action. Pi automatically compacts older model context into durable summaries without removing visible messages. A model request that fails for a passing reason, such as a stream cut off before it finished, an overloaded or unavailable provider, a timeout, or an ordinary rate limit, is sent again in the same turn up to twice, one and then two seconds later, without sending the message again or repeating tool calls already made; a reply can take a few seconds longer, Stop cancels the wait, and if every attempt fails the turn reports the usual error. A Fast or Ultrafast limit or refusal and credential, quota, or invalid-request failures are reported at once. The Apps page lists the apps teammates share and opens them on the artifact host. Settings → Keys stores SSH keys and generic credentials, encrypted named secrets that dynamic apps can receive as environment variables of their backend (see [generic credentials](deployment/documentation/foundation.md#generic-credentials)). Provider connections are configured in the application. Home and Updates list unread updates, starting with messages from teammates, each with a cached one-sentence summary of why it needs attention, durable read receipts, and a link to the original message; push delivery remains deferred. See [frontend setup](services/ui/README.md).

[Channels](services/everything/documentation/channels.md) let you bring one or more teammates into a shared conversation. Everyone can read the channel history. Each teammate keeps a separate private working history for that channel and still has one direct chat. You can limit follow-up rounds or stop replies at any time.

[Grok readback](services/everything/documentation/readback.md) can read replies from any teammate aloud. Pick an AI voice in **Edit teammate → Voice**, then play a saved reply or turn on the speaker for new replies in a chat or channel. Playing sends reply text to Grok and may use your plan or incur API charges.

Teammates can use `fork` to start a private background session with the same instructions, provider, model, effort, speed, tools, and workspace. Its `context` parameter defaults to `false`, so it starts with only the assigned task and shared instructions; `context: true` copies the parent's current conversation history. `send_fork_message` exchanges messages using a fork ID, `main`, or `parent`; busy recipients process messages after their current turn. `list_forks` reports private session status, and `stop_fork` stops a descendant and its children. Up to eight forks run concurrently; additional messages wait for a free slot. Bash commands have no application concurrency limit: each runs independently, and completion or interruption cleans up only that command's descendants. `monitor` runs a Bash command in the background and returns at once; when it ends, a temporary fresh-context session receives its exit status and output through the wakeup path and reports to main (see [monitors](deployment/documentation/foundation.md)). Fork replies return to the parent, and only the main session writes to the user's conversation. New user messages leave background work running, while Stop cancels the whole family. Histories live under each teammate's private `.pi/forks/<main-session-id>` directory; after a restart or settings change, messaging a saved fork resumes its history using the main teammate's current settings.

Pushing a semantic version tag such as `v1.2.3` publishes multi-architecture images and the Helm chart to GitHub Container Registry and creates a GitHub release (see [releases](deployment/documentation/foundation.md#releases)). Install or upgrade a cluster with the interactive installer: `curl -fsSL https://github.com/BenjaminBenetti/everything/releases/latest/download/install.sh | bash` (see [deploy to a cluster](deployment/documentation/foundation.md#deploy-to-a-cluster)). To try it on one Linux computer instead, each release's notes also give a command for `install-k3s.sh`, which installs k3s and serves Everything at `https://everything.internal` with locally trusted HTTPS (see [install on one Linux computer](deployment/documentation/foundation.md#install-on-one-linux-computer)). After that, Everything upgrades itself from Settings → Version (see [upgrades from Everything](deployment/documentation/foundation.md#upgrades-from-everything)).

In **Settings → Backup and restore**, the designated operator can export an encrypted file or review a backup before replacing saved data. Keep the backup password or recovery key safe. Everything stops Fleet while it copies the reusable files in `/fleet/.fleet`, then restarts it. Workers and machine credentials stay out of the backup. [Storage coverage, limits and recovery](deployment/documentation/backup.md)

Telemetry records model and provider errors, requests, and teammate work with OpenTelemetry in a single OpenObserve node for a week, and the desktop Telemetry page searches them, each owner seeing only their own (see [Telemetry](deployment/documentation/telemetry.md)).

See the [setup and review guide](deployment/documentation/foundation.md) for deploying to a cluster, security configuration, API endpoints, persistence, and Bruno instructions.
