# storage Helm chart

Deploys the S3-compatible storage server: a StatefulSet of storage nodes (each pod runs the `api`
and `s3` containers over one shared volume), the web UI, optionally Valkey, a CloudNativePG cluster
and an Ingress. `replicas: 1` is an ordinary install; `replicas: 2+` is the high-availability mode
described in [HA.md](../../../HA.md).

Needs Kubernetes 1.25 or newer. Images are the ones the release workflow pushes
(`ghcr.io/tomcupak/simple-storage-service/{api,s3,web}`, tag = chart `appVersion` unless
`image.tag` is set).

## Topology

- **StatefulSet `<release>`** - one pod per node, containers `api` (10410, plus the replication
  port 10420 when replication is on) and `s3` (10411), both mounting the `data` volume from
  `volumeClaimTemplates` at `dataPath` (`/data/objects`). The node id (`STORAGE_NODE_ID`) is the pod
  name (`storage-0`, ...): stable and tied to its volume.
- **Services `<release>-api`, `<release>-s3`** select the StatefulSet pods. With replication on they
  additionally select `storage/role: leader`, a label every `api` container sets on its own pod
  (the leader carries `leader`, the others `follower`; see "Leader label and RBAC"), so they always
  point at the active node. Without replication there is no such label and no such selector.
  Every pod is Ready, followers included.
- **Headless `<release>-internal`** has `publishNotReadyAddresses: true` and is the StatefulSet's
  `serviceName`: nodes must reach each other, even a pod that is still starting, at
  `http://<pod>.<release>-internal.<namespace>.svc.cluster.local:10420` (that URL is
  `REPLICATION_INTERNAL_URL`). The replication port is on this service only, never on the public
  ones or the Ingress.
- **Web** is a separate Deployment and Service; **Valkey** (optional) a single replica without
  persistence (it only holds rate-limit counters).
- **Postgres** is external (`postgres.host`) or a CloudNativePG `Cluster` (`cnpg.enabled`).

### Replication on and off

- `replicas: 1`, `replication.enabled: false` - plain single node.
- `replicas >= 2` requires `replication.enabled: true`; the render fails otherwise, because
  followers on separate disks would never receive the leader's blobs.
- `replicas: 1` with `replication.enabled: true` is allowed: the lone node is always leader. It adds
  a lease row and requires `REPLICATION_SECRET`, and makes later scaling to 2 a one-value change.

### podManagementPolicy: Parallel

The nodes need no start order (they coordinate through Postgres), so the policy is `Parallel`: a
replaced pod does not wait for its neighbours. Pod startup is still safe: only `api` migrates, under
an advisory lock, and the `s3` container retries until the schema exists (startup probe).

### Leader label and RBAC

With replication on, the chart creates a ServiceAccount, a Role (`pods`: `get`, `patch`, this
namespace only) and a RoleBinding, and runs the StatefulSet under that account with
`REPLICATION_KUBERNETES_LABEL=true`. The `api` container then keeps the label `storage/role` of its
own pod at `leader` or `follower`: immediately on a role change and at the start of a handover, with
a one-second local check and a periodic re-apply as safety nets, and `follower` again on shutdown. A
failed update is logged and retried, never fatal. It talks to the in-cluster API with the mounted
service-account token (re-read on every call), so a cluster without that token or without the Role
leaves the pods unlabelled and the Services empty - check `kubectl get pods -L storage/role`.

How to see the leader:

```bash
kubectl -n storage get pods -L storage/role
kubectl -n storage exec storage-0 -c api -- wget -qO- http://localhost:10410/_leader   # 200 / 503
# as admin: GET /v1/replication (the UI's "Replikace" page)
```

`GET /_leader` (api and s3 container) answers 200 on the leader and 503 otherwise, with
`{ "role", "draining" }`; it is what a load balancer outside Kubernetes health-checks.

## Probes and shutdown

Per container, on its own port: readiness `GET /_ready`, liveness `GET /_health`, and a
`startupProbe` on `/_health` (5 s x 60 by default) so a slow migration or an `s3` that crashes until
the schema exists is restarted rather than judged by liveness. Readiness means "this instance is
healthy" (database writable, data volume writable) whatever its role, so followers are Ready; which
node gets traffic is decided by the leader label, not by readiness. That is what lets a
PodDisruptionBudget and a rolling update count followers.

`terminationGracePeriodSeconds = replication.handoverTimeoutSeconds + replication.terminationGraceMarginSeconds`
(default 120 + 30 = 150 s; 30 s without replication). **Rule:** the grace period must exceed the
handover timeout, otherwise the kubelet kills a leader that is still waiting for a follower to
catch up. If you raise the timeout, the chart raises the grace period with it; do not override one
without the other.

## Security

Both application images run as the `node` user (uid/gid 1000), so the pod has `fsGroup: 1000`
(the volume is writable), `runAsNonRoot`, `allowPrivilegeEscalation: false`, all capabilities
dropped and the `RuntimeDefault` seccomp profile. The root filesystem is left writable (not
verified that nothing writes outside the data path). The `web` image is `nginx:alpine`, which
starts as root and writes `config.json` into its docroot, so it gets no restricted context by default
(`web.podSecurityContext`, `web.containerSecurityContext`).

## Configuration

Secrets come from `secrets.*` (the chart creates a Secret) or from `secrets.existingSecret`, a
Secret you manage with these keys:

| Key | When | Notes |
| --- | --- | --- |
| `JWT_SECRET` | always | |
| `CRYPTOGRAPHIC_PASSWORD` | always | at least 32 characters |
| `STORAGE_ENCRYPTION_KEY` | always | wraps every object's data key - identical on all nodes, back it up, never change it |
| `BOOTSTRAP_ADMIN_PASSWORD` | always | first-boot admin; change after login |
| `REPLICATION_SECRET` | replication on | at least 32 characters, shared by all nodes |
| `POSTGRES_PASSWORD` | external Postgres | with `cnpg.enabled` it comes from `<release>-pg-app` (key `password`) |

Rendering fails (`required`) when one of the always-keys, `s3.publicUrl` (or `ingress.s3.host`),
the replication secret with replication on, or the external Postgres password is missing - the
same set the standalone image's `storage-env-check` enforces.

Important values:

| Value | Default | Meaning |
| --- | --- | --- |
| `replicas` | `1` | storage nodes; 2+ needs `replication.enabled` |
| `replication.enabled` | `false` | blob replication and leader election |
| `replication.secret` | `""` | `REPLICATION_SECRET` (>= 32 chars) |
| `replication.handoverTimeoutSeconds` | `120` | how long a stopping leader waits for a follower |
| `replication.terminationGraceMarginSeconds` | `30` | added to the above for the grace period |
| `replication.leaseTtlSeconds` | `15` | leader lease; a crashed leader is replaced after at most this |
| `antiAffinity` | `required` | `required`, `preferred` or `none` (hostname spread, replicas >= 2) |
| `updateStrategy` | `RollingUpdate` | StatefulSet update strategy |
| `podDisruptionBudget.enabled` | `true` | used with `replicas >= 2`; `maxUnavailable: 1`, see "Maintenance" |
| `persistence.size` / `.storageClass` | `20Gi` / cluster default | per-node data volume |
| `s3.publicUrl` | `""` | base of presigned links; derived from `ingress.s3.host` |
| `s3.endpointDomain` | `""` | virtual-host style addressing (needs a wildcard host you add yourself) |
| `web.apiUrl` | `""` | how a browser reaches the API; derived from `ingress.api.host` |
| `postgres.host` / `.port` / `.database` / `.user` | | external Postgres, one writable endpoint |
| `cnpg.enabled` / `.instances` / `.storage` / `.database` / `.owner` | `false` / 2 | render a CloudNativePG `Cluster` |
| `valkey.enabled` / `valkey.host` | `true` | in-chart Valkey, or an external one |
| `config` | `{}` | extra non-secret env (e.g. `GC_CRON`, `RATE_LIMIT_MAX`); see `.env.sample` |
| `extraEnv`, `api.extraEnv`, `s3.extraEnv` | `[]` | extra Kubernetes env entries |
| `ingress.*` | off | one Ingress, three hosts (web, api, s3), `className`, `annotations`, `tls` |

### Ingress

Off by default. Three separate hosts, no path rewriting. An S3 endpoint needs the controller's
request-body limit and buffering lifted; for ingress-nginx:

```yaml
ingress:
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: "0"
    nginx.ingress.kubernetes.io/proxy-request-buffering: "off"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
```

Other controllers have their own knobs (Traefik: a Middleware with a large
`buffering.maxRequestBodyBytes`; Gateway API setups: no Ingress, bring your own routes). Any `tls`
entry makes the derived URLs (`S3_PUBLIC_URL`, the UI's API URL, `CORS`) https.

### Postgres

External by default: set `postgres.host` to **one writable endpoint** that follows the primary
(see HA.md for what the HA tooling must guarantee) and give the password.

`cnpg.enabled: true` renders a minimal CloudNativePG `Cluster` (`<release>-pg`) with
`cnpg.instances`, the storage size/class and `bootstrap.initdb` (database, owner); the apps use the
`<release>-pg-rw` service and the password CNPG generates in `<release>-pg-app`. **The CloudNativePG
operator must already be installed** (the chart does not install it); anything else the `Cluster`
spec takes goes in `cnpg.extraSpec`. Backups of Postgres and of the volumes (and of
`STORAGE_ENCRYPTION_KEY`) are your job - a replica is not a backup.

## Examples

- [`examples/single-node.yaml`](examples/single-node.yaml) - one node, external Postgres, ingress with TLS.
- [`examples/ha.yaml`](examples/ha.yaml) - two replicated nodes, external HA Postgres.
- [`examples/ha-cnpg.yaml`](examples/ha-cnpg.yaml) - two replicated nodes and a CNPG cluster.

```bash
helm install storage deploy/helm/storage -f deploy/helm/storage/examples/ha.yaml \
  --namespace storage --create-namespace
```

## Maintenance (`kubectl drain`)

A drain evicts the pod on that node; on the leader this is SIGTERM, i.e. the **graceful handover**:
the leader fences writes, waits (up to the handover timeout) for a follower to catch up, passes the
lease on and exits. Writes see 503 for a few seconds (clients retry), no data is lost. Draining a
follower node is uneventful. Do one node at a time, and wait until the previous node's pod is
Running again (`kubectl get pods -w`) before the next, because a freshly started follower first has to
catch up.

PodDisruptionBudget: on by default for `replicas >= 2` (`podDisruptionBudget.maxUnavailable: 1`,
`unhealthyPodEvictionPolicy: AlwaysAllow`). Followers are Ready, so the budget counts both nodes and a
drain may evict one pod at a time - the leader or the follower, never both.

## Upgrading

`helm upgrade` with a new `image.tag` / chart version changes the pod template, and the StatefulSet
rolls the pods with a plain `RollingUpdate` (highest ordinal first), waiting for each updated pod to
be Ready, which followers are. Deleting or replacing the leader's pod is a graceful handover (writes
answer 503 while it drains, then the label moves to the new leader), so a rolling upgrade of two
nodes causes one or two handovers: one when `storage-0` leads (the follower `storage-1` is replaced
first, then the leader), two when `storage-1` leads (the lease moves to `storage-0`, which is replaced
next and hands it back). Clients retry the 503.

```bash
helm upgrade storage deploy/helm/storage -f my-values.yaml
kubectl -n storage rollout status statefulset/storage
kubectl -n storage get pods -L storage/role
```

Schema migrations run in the first `api` container that starts on the new version, under an
advisory lock; mixed versions during the window must stay schema-compatible, so keep it short and
upgrade the followers before the leader.

Scaling down removes pods but keeps their PVCs (and their data); scaling up reuses them. A node that
was away catches up through the follower reconcile.

## Validate

Helm was not available when this chart was written, so it has not been rendered yet. From the repository root:

```bash
helm lint deploy/helm/storage -f deploy/helm/storage/examples/single-node.yaml
helm lint deploy/helm/storage -f deploy/helm/storage/examples/ha.yaml
helm lint deploy/helm/storage -f deploy/helm/storage/examples/ha-cnpg.yaml

helm template storage deploy/helm/storage -f deploy/helm/storage/examples/single-node.yaml
helm template storage deploy/helm/storage -f deploy/helm/storage/examples/ha.yaml
helm template storage deploy/helm/storage -f deploy/helm/storage/examples/ha-cnpg.yaml

# must FAIL with a clear message:
helm template storage deploy/helm/storage -f deploy/helm/storage/examples/ha.yaml --set replication.enabled=false
helm template storage deploy/helm/storage                      # missing required secrets
```

Optionally pipe the rendered output through `kubeconform -strict -ignore-missing-schemas` (the CNPG
`Cluster` has no built-in schema) and check that `STORAGE_NODE_ID` / `REPLICATION_INTERNAL_URL` in the
rendered StatefulSet come after `POD_NAME`.
