import { coreSchema } from '@storage/database'
import { NodePgDatabase } from 'drizzle-orm/node-postgres'

export namespace ReplicationTypes {
	/** Safe as a DNS label and as a path segment: node ids end up in URLs, logs and the
	 *  `storage_node` primary key, and in k8s they are the pod name (`storage-0`). */
	export const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,62}$/
	export const SECRET_MIN_LENGTH = 32
	export const LEASE_TTL_MIN_SECONDS = 5

	export interface Config {
		/** Off means a single node: no lease, no fencing, no extra queries. */
		enabled: boolean
		/** Identity of this node; api and s3 of one node share it. */
		nodeId: string
		/** Where other nodes reach this node's internal blob endpoint (used from the follower on). */
		internalUrl: string
		/** Shared secret authenticating the internal endpoint. */
		secret: string
		leaseTtlSeconds: number
		pullConcurrency: number
		/** How often a follower looks for new blobs to pull. */
		pullIntervalSeconds: number
		/** How often a follower compares the whole database against its disk. */
		reconcileIntervalSeconds: number
		handoverTimeoutSeconds: number
		/** Port of the internal blob endpoint, separate from the public ones. */
		port: number
		kubernetesLabel: KubernetesLabelConfig
	}

	/** Mirrors the role onto this pod's own label, so a Service can select the leader. */
	export interface KubernetesLabelConfig {
		enabled: boolean
		/** Label key; its value is `leader` or `follower`. */
		key: string
		podName: string
		/** Empty: read from the service-account namespace file when first needed. */
		podNamespace: string
	}

	export const KUBERNETES_LABEL_DEFAULT_KEY = 'storage/role'
	/** A Kubernetes label key: an optional DNS-subdomain prefix and a name of at most 63 characters. */
	export const KUBERNETES_LABEL_KEY_PATTERN = /^([a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?\/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/
	export const KUBERNETES_SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount'

	/** Where the in-cluster API is and where its credentials are; injectable so a test can point
	 *  it at a local server and temporary files. */
	export interface KubernetesApi {
		baseUrl: string
		tokenPath: string
		caPath: string
		namespacePath: string
	}

	/** The in-cluster defaults: the address Kubernetes injects into every pod, and the mounted
	 *  service-account files. */
	export function kubernetesApi(env: { KUBERNETES_SERVICE_HOST?: string, KUBERNETES_SERVICE_PORT?: string } = process.env): KubernetesApi {
		const host = env.KUBERNETES_SERVICE_HOST
		const bracketed = host?.includes(':') ? `[${host}]` : host
		return {
			baseUrl: host ? `https://${bracketed}${env.KUBERNETES_SERVICE_PORT ? `:${env.KUBERNETES_SERVICE_PORT}` : ''}` : 'https://kubernetes.default.svc',
			tokenPath: `${KUBERNETES_SERVICE_ACCOUNT_DIR}/token`,
			caPath: `${KUBERNETES_SERVICE_ACCOUNT_DIR}/ca.crt`,
			namespacePath: `${KUBERNETES_SERVICE_ACCOUNT_DIR}/namespace`,
		}
	}

	export interface ConfigEnv {
		REPLICATION_ENABLED?: string
		STORAGE_NODE_ID?: string
		REPLICATION_INTERNAL_URL?: string
		REPLICATION_SECRET?: string
		REPLICATION_LEASE_TTL_SECONDS?: string
		REPLICATION_PULL_CONCURRENCY?: string
		REPLICATION_PULL_INTERVAL_SECONDS?: string
		REPLICATION_RECONCILE_INTERVAL_SECONDS?: string
		REPLICATION_HANDOVER_TIMEOUT_SECONDS?: string
		REPLICATION_PORT?: string
		REPLICATION_KUBERNETES_LABEL?: string
		REPLICATION_KUBERNETES_LABEL_KEY?: string
		POD_NAME?: string
		POD_NAMESPACE?: string
	}

	/** What the config holds when replication is off - also what tests pass for "single node". */
	export const DISABLED_CONFIG: Config = {
		enabled: false,
		nodeId: '',
		internalUrl: '',
		secret: '',
		leaseTtlSeconds: 15,
		pullConcurrency: 4,
		pullIntervalSeconds: 5,
		reconcileIntervalSeconds: 300,
		handoverTimeoutSeconds: 120,
		port: 10420,
		kubernetesLabel: { enabled: false, key: KUBERNETES_LABEL_DEFAULT_KEY, podName: '', podNamespace: '' },
	}

	/** Reads the environment into a `Config`. Disabled replication is never validated (a leftover
	 *  half-filled variable must not break a single-node deployment); an enabled one that is
	 *  incomplete or malformed is a configuration error and stops the boot. */
	export function parseConfig(env: ConfigEnv): Config {
		const config: Config = {
			enabled: env.REPLICATION_ENABLED === 'true',
			nodeId: env.STORAGE_NODE_ID ?? '',
			internalUrl: env.REPLICATION_INTERNAL_URL ?? '',
			secret: env.REPLICATION_SECRET ?? '',
			leaseTtlSeconds: Number(env.REPLICATION_LEASE_TTL_SECONDS || DISABLED_CONFIG.leaseTtlSeconds),
			pullConcurrency: Number(env.REPLICATION_PULL_CONCURRENCY || DISABLED_CONFIG.pullConcurrency),
			pullIntervalSeconds: Number(env.REPLICATION_PULL_INTERVAL_SECONDS || DISABLED_CONFIG.pullIntervalSeconds),
			reconcileIntervalSeconds: Number(env.REPLICATION_RECONCILE_INTERVAL_SECONDS || DISABLED_CONFIG.reconcileIntervalSeconds),
			handoverTimeoutSeconds: Number(env.REPLICATION_HANDOVER_TIMEOUT_SECONDS || DISABLED_CONFIG.handoverTimeoutSeconds),
			port: Number(env.REPLICATION_PORT || DISABLED_CONFIG.port),
			kubernetesLabel: {
				enabled: env.REPLICATION_KUBERNETES_LABEL === 'true',
				key: env.REPLICATION_KUBERNETES_LABEL_KEY || KUBERNETES_LABEL_DEFAULT_KEY,
				podName: env.POD_NAME ?? '',
				podNamespace: env.POD_NAMESPACE ?? '',
			},
		}

		if (!config.enabled) {
			if (config.kubernetesLabel.enabled) throw new Error('REPLICATION_KUBERNETES_LABEL=true needs REPLICATION_ENABLED=true')
			return config
		}

		if (!config.nodeId) throw new Error('STORAGE_NODE_ID must be set when REPLICATION_ENABLED=true')
		if (!NODE_ID_PATTERN.test(config.nodeId)) {
			throw new Error('STORAGE_NODE_ID must be 1-63 characters of a-z, 0-9, "." and "-", starting with a letter or digit')
		}
		if (!config.internalUrl) throw new Error('REPLICATION_INTERNAL_URL must be set when REPLICATION_ENABLED=true')
		if (!/^https?:\/\/[^\s/]+/.test(config.internalUrl)) {
			throw new Error('REPLICATION_INTERNAL_URL must be an absolute http(s) URL')
		}
		if (!config.secret) throw new Error('REPLICATION_SECRET must be set when REPLICATION_ENABLED=true')
		if (config.secret.length < SECRET_MIN_LENGTH) {
			throw new Error(`REPLICATION_SECRET must be at least ${SECRET_MIN_LENGTH} characters long`)
		}
		if (!Number.isFinite(config.leaseTtlSeconds) || config.leaseTtlSeconds < LEASE_TTL_MIN_SECONDS) {
			throw new Error(`REPLICATION_LEASE_TTL_SECONDS must be a number of at least ${LEASE_TTL_MIN_SECONDS}`)
		}
		if (!Number.isInteger(config.pullConcurrency) || config.pullConcurrency < 1) {
			throw new Error('REPLICATION_PULL_CONCURRENCY must be a positive integer')
		}
		if (!Number.isFinite(config.pullIntervalSeconds) || config.pullIntervalSeconds < 1) {
			throw new Error('REPLICATION_PULL_INTERVAL_SECONDS must be a number of at least 1')
		}
		if (!Number.isFinite(config.reconcileIntervalSeconds) || config.reconcileIntervalSeconds < 1) {
			throw new Error('REPLICATION_RECONCILE_INTERVAL_SECONDS must be a number of at least 1')
		}
		if (!Number.isFinite(config.handoverTimeoutSeconds) || config.handoverTimeoutSeconds < 0) {
			throw new Error('REPLICATION_HANDOVER_TIMEOUT_SECONDS must not be negative')
		}
		if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
			throw new Error('REPLICATION_PORT must be a port number')
		}
		if (config.kubernetesLabel.enabled) {
			if (!config.kubernetesLabel.podName) throw new Error('POD_NAME must be set when REPLICATION_KUBERNETES_LABEL=true')
			if (!KUBERNETES_LABEL_KEY_PATTERN.test(config.kubernetesLabel.key)) {
				throw new Error('REPLICATION_KUBERNETES_LABEL_KEY must be a valid Kubernetes label key')
			}
		}

		return config
	}

	export enum Role {
		leader = 'leader',
		follower = 'follower',
		/** Replication is off: a single node that is always allowed to write. */
		disabled = 'disabled',
	}

	export type RoleListener = (change: { role: Role, previous: Role, epoch: number | null }) => void

	/** A Drizzle transaction (or the database itself): all the fence needs is to run a statement. */
	export type Executor = Pick<NodePgDatabase<typeof coreSchema>, 'execute'>

	/** This node does not hold the lease (any more). Retryable from the client's view: the request
	 *  is answered 503 and goes to whichever node is leader by then. */
	export class NotLeaderError extends Error { public code = 'service_unavailable' }

	/** A blob is missing on this node and no peer could supply it (yet): the object exists, its
	 *  bytes may come back with a node that is down. Retryable, deliberately not "not found". */
	export class BlobUnavailableError extends Error { public code = 'service_unavailable' }

	/** The internal endpoint refused a request: no signature, a stale timestamp or a wrong one. */
	export class UnauthorizedError extends Error { public code = 'unauthorized' }

	/** A download from a peer failed for a reason that is worth retrying (not a 404). */
	export class TransferFailedError extends Error { public code = 'transfer_failed' }

	export const SIGNATURE_HEADER = 'x-replication-signature'
	export const TIMESTAMP_HEADER = 'x-replication-timestamp'
	/** How far a request's timestamp may be from the verifier's clock. */
	export const MAX_CLOCK_SKEW_SECONDS = 300
	export const BLOB_PATH_PREFIX = '/internal/blobs/'
	/** A transfer that moves no byte for this long is abandoned; there is no total timeout, a
	 *  large file is allowed to take as long as it keeps flowing. */
	export const TRANSFER_IDLE_TIMEOUT_MS = 30_000
	/** A node whose heartbeat is older than this many lease TTLs is tried last, not skipped. */
	export const PEER_RECENT_TTL_FACTOR = 10

	export enum TransferResult {
		stored = 'stored',
		/** The peer does not have the blob (deleted meanwhile, or never replicated there). */
		notFound = 'not_found',
	}

	export interface NodeStatus {
		missingBlobs: number
		oldestMissingAt: Date | null
		lastReconcileAt: Date | null
	}

	/** How a leader's shutdown ended (see `ReplicationHandoverService`). */
	export enum HandoverOutcome {
		/** This node did not hold the lease: nothing to hand over. */
		notLeader = 'not_leader',
		/** Handed to a follower that had caught up. */
		handedOver = 'handed_over',
		/** Timed out; handed to the least-behind follower, whose missing blobs answer 503 for now. */
		handedOverLagging = 'handed_over_lagging',
		/** Timed out with no live follower: the lease was released for whoever comes first. */
		released = 'released',
		/** The lease moved away while draining (it expired, or somebody took it). */
		lost = 'lost',
	}

	export interface HandoverCandidate {
		id: string
		missingBlobs: number
	}
}
