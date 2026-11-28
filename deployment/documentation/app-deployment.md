# App deployment configuration

In **Settings → App deployment configuration**, the deployment owner selects the cluster for future builds, static publishes, revision activations and dynamic deployments. This policy applies to every app, including existing apps. Changing it does no placement work by itself. A new app starts private. The existing visibility action in Apps controls anonymous access independently.

## Local installation

Local is the default for an installation with no selection record. Leave the optional profile unset. Static content uses Artifact’s volume, dynamic apps use the installation’s separate artifact namespace, and builds use its build namespace and registry. Existing records migrate to Local. Selecting **Use local cluster** restores that policy for future operations. Fleet workers continue to use the platform registry in either mode.

## Remote installation example

This example uses one private home installation and one independent remote app installation named `example-apps`. The owner selects an enrolled profile. Only the installer supplies connection details and credentials. Inventory, authorizations, Keycloak provisioning, source files, release pointers and Settings stay private at home.

| Path | What traverses it |
| --- | --- |
| Home Artifact → remote Kubernetes HTTPS API | An identity restricted to the remote installation’s roles |
| Home Artifact → remote registry HTTPS | Static snapshots, build contexts, image digest reads |
| Home viewer → remote serving gateway | Already-admitted requests over mutual TLS. Only the home viewer has the client key |
| Remote build → remote registry | Source image pull and built image push |
| Remote workload → private capability endpoint | Only the app’s own provisioned identity, when explicitly enabled |

1. Reserve the remote installation, workload and build namespaces. The supplied namespace names, labels and Roles are a worked example. Install the RBAC with an operator identity. Give the home controller a rotatable credential for the `artifact-controller` ServiceAccount. Kubernetes must allow self-access reviews and normal API discovery. The workload namespace must enforce restricted Pod Security. The build namespace must support this platform’s rootless BuildKit security context. Set the same Linux node architecture (`amd64` or `arm64`) in the marker and the profile. Build and app pods select nodes of this architecture. Nodes and their container runtime must support Kubernetes read-only **image volumes**. Run a benign image-volume build when commissioning a target before certifying the marker.
2. Install Distribution with persistent storage on **this remote cluster**. Adapt the registry manifest and private DNS so `registry.apps.example.invalid` reaches its `app-registry` Service from home, remote builders and remote nodes. Supply `registry-tls` with the TLS key pair and `registry-htpasswd` with two bcrypt files. Include every account in `readers` and only the Artifact publisher and BuildKit publisher in `publishers`. Supply distinct read-only pull and site-reader accounts. Create the `registry-push` Docker config in the build namespace and `registry-pull` in the app namespace. Both configs use the exact TLS hostname. Configure the remote nodes **and the BuildKit image** to trust its issuing CA. A publicly trusted server certificate also works for a private address. No insecure registry flag is used on Remote.
3. Install the serving manifest using the matching Artifact image and your approved pinned nginx image. Supply `serving-tls` with `tls.crt`, `tls.key` and `client-ca.crt`. Use a dedicated CA for the single home viewer client and a server certificate covering `*.upstream.apps.example.invalid`. Supply `site-reader` with `username`, `password` and the registry CA PEM in `ca`. The static server listens only on pod loopback. Point the private wildcard DNS name at the gateway’s TLS port over your private link. Adapt the gateway resolver to the remote cluster’s DNS service. The gateway accepts mutually authenticated traffic and routes only static reads and the fixed app Service naming scheme inside the remote app namespace.
4. Use a CNI enforcing NetworkPolicy. The example admits traffic to app pods only from the serving gateway. Apply cloud firewall, mesh and admission policy so untrusted pods have no path to management endpoints, metadata services, the home network or peers. Limit build egress to the remote registry and approved dependency mirrors. The sample allows DNS and in-cluster registry pushes. Add the precise DNS, mirror and gateway destinations needed by your network, including any destination NAT performed for private ingress. Keep build pods on nodes suitable for running untrusted builds. App and build pods do not mount Kubernetes management tokens.
5. Complete remote TLS, namespace, registry, image-volume and serving checks before creating the immutable `app-deployment-target` ConfigMap from the prerequisites manifest. Use its Kubernetes-assigned UID in the home profile. The UID pins releases to this installation. The registry’s annotated Service must have ready Pod endpoints in the declared registry namespace. The authenticated registry endpoint serves its own downward-API Pod UID. Artifact checks it against the ready endpoints and checks each account’s publisher or reader access. Keep that namespace exclusive to trusted infrastructure.
6. Supply the private chart with the example overlay and the profile below through your install-time secret mechanism. The generic chart Secret has the name `app-target` and a `profile.json` key. Enroll the **human user's verified OIDC subject** on Everything and the **service account’s verified OIDC subject** on Artifact. Everything requires an exact-origin browser session for Settings. Artifact independently checks the internal service identity on writes. Use encrypted secret storage and restrict Helm release, Secret and etcd access to installation administrators.

The templates contain example hostnames and placeholders. The remote manifests are administered independently of the home release. [Namespace, RBAC and policy example](../remote-apps/prerequisites.yaml) · [Registry example](../remote-apps/registry.yaml) · [Serving example](../remote-apps/serving.yaml) · [Private installation overlay](../remote-apps/home-values.example.yaml)

```json
{
  "markerUid": "<uid-of-remote-app-deployment-target>",
  "label": "App cluster",
  "server": "https://kubernetes.apps.example.invalid",
  "ca": "<remote-api-ca-pem>",
  "token": "<scoped-service-account-token>",
  "namespace": "example-apps-artifacts",
  "buildNamespace": "example-apps-builds",
  "registryNamespace": "example-apps",
  "servingSuffix": "upstream.apps.example.invalid",
  "servingTls": {
    "ca": "<gateway-server-ca-pem>",
    "cert": "<home-viewer-client-cert-pem>",
    "key": "<home-viewer-client-key-pem>"
  },
  "architecture": "amd64",
  "storageClass": "",
  "registry": {
    "origin": "https://registry.apps.example.invalid",
    "ca": "<registry-ca-pem>",
    "username": "<artifact-publisher>",
    "password": "<publisher-password>"
  }
}
```

Choose **App cluster → Test connection → Use remote cluster**. Testing reads the marker, checks namespace permissions, verifies the registry Service and endpoints, authenticates the installed registry accounts and checks the mutual-TLS gateway. Activation repeats these checks. A failed test leaves the saved selection in place. A selected but unavailable target returns an error. Rotate the mounted credentials and CA with overlapping trust, keep the same marker UID, and restart Artifact to load the new profile. Restart the remote serving pods after rotating their reader or TLS files.

## Serving origins

Private viewers continue to use the private artifact host, its session or scoped view pass, or the app’s opt-in webhook key. Public apps continue to use the independent public-apps origin and explicit public visibility. The home viewer makes the admission decision on each request. For static apps it passes the admitted app ID, slug, immutable index digest and ETag validator to the remote site server. The server resolves paths, directories and 404 pages against the remote index and serves bytes from the remote registry. Dynamic requests pass through the existing header filtering and response-secret guard. All raw workload and gateway addresses stay private.

For a separately reachable public app edge, point the **public-apps origin only** to a remote ingress. Over an authenticated private link, bind its one fixed backend to the home **public-apps listener on port 8082**. Pin the public-apps Host header and upstream identity, restrict the private endpoint to this edge, and use end-to-end TLS for the link. Route the entire public-apps origin there so old local public releases keep their URLs. The home listener performs the same visibility lookup for either target. The private artifact host, Everything API, Settings, Keycloak, databases, registry management and dynamic Service addresses have no public routes. Private users still need their existing access to the private artifact host. Public serving requires the home admission listener to be available. DNS, private connectivity and TLS termination for the public edge are operator-owned.

For example, this location belongs in the remote edge’s HTTPS server for the public-apps hostname. The private mesh endpoint terminates client-authenticated TLS and forwards only to the public-apps Service port. Replace the example DNS names and certificate paths with the installation’s values.

```nginx
location / {
    proxy_pass https://public-admission.mesh.example.invalid;
    proxy_ssl_server_name on;
    proxy_ssl_verify on;
    proxy_ssl_trusted_certificate /mesh/home-ca.pem;
    proxy_ssl_certificate /mesh/public-edge.crt;
    proxy_ssl_certificate_key /mesh/public-edge.key;
    proxy_set_header Host published.apps.example.invalid;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;
}
```

## Optional runtime services

- **Everything API.** Set `api: {"apiUrl":"https://app-api.private.example.invalid","tokenUrl":"https://app-token.private.example.invalid/auth/realms/everything/protocol/openid-connect/token"}` in the profile and put the same `apiUrl` and `tokenUrl` in the marker. Provision private, purpose-specific routes for scoped application API calls and exactly that token endpoint. Exclude administration and infrastructure routes. Validate JWT audience/ownership as on the local installation. Keep client creation and Keycloak management at home. Configure the authenticated gateway’s exact `/api-ready` and `/token-ready` paths to check these fixed upstreams from the remote network and return 200 or 204 only while reachable. Apply equivalent egress rules and trust roots to the app pods that use them. Enabling the capability requires both probes. The remote app gets its own client and secret.
- **Webhook API key and credential grants.** The existing capabilities, verified key hash, grant generations and revocation remain authoritative at home. Only explicitly granted values and the app’s own capability environment go into its remote namespace Secrets. Enable encryption at rest on both clusters.
- **Database.** Use a dedicated remote PostgreSQL app-data database. Supply the profile’s optional `database` object with `host` (private address for the home provisioner), `podHost` (address reached inside the remote app network), `port`, `name`, `username`, `password` and `ca`. Set marker `database` to the pod hostname. The provisioning role needs CREATEROLE and CREATE in the dedicated database. The home connection uses verified TLS and an account restricted to app-data provisioning. App pods receive their own role and schema, with `sslmode=verify-full`. Their images must trust the database CA. When enabling this capability, configure the gateway’s exact `/database-ready` route to report a verified TLS database probe from the workload network, using a dedicated health identity. Provisioning checks both this route and the provisioner’s database privileges before committing the release. Keep the home PostgreSQL service private.
- **Disk.** Set the same remote storage class in the profile and marker under `storageClass`. The target creates its own PVC and StatefulSet. A disk remains bound to that target.

## Release changes and recovery

A build records its target before creating a Job. Remote source is a content-addressed OCI image mounted by the kubelet. Remote Jobs have no source callback into home. Their own controller-owned pod reports BuildKit’s pushed digest, which Artifact verifies in the same registry. Builds, including a rebuild of older source, must be in the selected registry to deploy. Monitoring and logs use the recorded cluster even after selection changes.

A static publish or activation stages the selected snapshot before committing its release number, revision, target and live pointer in a single transaction. Each activation records its own placement. Migration preserves the current static release. Older local installations recorded revisions and only their latest activation. A dynamic redeploy of a stateless app on a different target records both the destination and the retiring target in the release transaction. Reconciliation stops the previous pods, waits for them to drain, copies the current grants and webhook key, retires old resources, then starts the selected release. Pending moves retry after restart. Refresh legacy credential grants without value identities before moving them. A PVC or retained database blocks an in-place move before release changes. Moving persistent data requires a separately provisioned replacement app, an operator-managed export and restore, validation and explicit cutover. This feature provides no data migration command.

Stopping and restarting keep the same release. Deletion addresses the saved target and any recorded retirement. Keep the enrolled profile and namespace marker available until every dependent release and build has been retired. Removing or recreating the marker, or supplying another cluster’s profile, makes old management operations fail closed. Restore the original installation and profile to recover them. One remote profile can be enrolled alongside Local. Registry blob/image retention and garbage collection are operator responsibilities, including old static and source manifests. Home source and registry data follow their existing retention policies.

Bulk status and credential inventories require the targets in their scope to respond. During an outage the inventory reports an error so an unavailable cluster cannot be mistaken for one with no running pods or credentials. Direct operations on apps assigned to reachable clusters retain their saved routes.
