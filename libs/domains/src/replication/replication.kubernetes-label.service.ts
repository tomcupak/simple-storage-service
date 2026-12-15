import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common'
import * as fs from 'fs'
import * as http from 'http'
import * as https from 'https'

import { ReplicationRoleService } from './replication.role.service'
import { ReplicationTypes } from './replication.types'

/** Mirrors this node's role onto its own pod label (`storage/role: leader|follower`), so a
 *  Kubernetes Service can select the leader while every pod stays Ready - which a
 *  PodDisruptionBudget and a rolling update need.
 *
 *  The desired value is `role.isLeader()`, so a draining leader is already `follower`. It is
 *  re-evaluated on every role change and at the start of a drain (both pushed by the role
 *  service), and on a one second timer as a safety net; the pod is only PATCHed when the value
 *  differs from the last one applied, plus every minute in case somebody edited the pod.
 *
 *  Shutdown order matters: the timer must outlive the handover, which runs in
 *  `beforeApplicationShutdown`, so it is stopped in `onApplicationShutdown`, where the label is
 *  forced to `follower` one last time (bounded, shutdown never waits long for the API server).
 *
 *  The token is read on every call because bound service-account tokens rotate. Every failure is
 *  a warning and is retried on the next tick; the label is an accessory, never a reason to crash. */
@Injectable()
export class ReplicationKubernetesLabelService implements OnApplicationBootstrap, OnApplicationShutdown {
	private static readonly RECONCILE_INTERVAL_MS = 1000
	private static readonly REAPPLY_INTERVAL_MS = 60_000
	private static readonly REQUEST_TIMEOUT_MS = 3000
	private static readonly SHUTDOWN_WAIT_MS = 5000
	private static readonly WARN_INTERVAL_MS = 30_000

	private logger = new Logger(ReplicationKubernetesLabelService.name)
	private applied: ReplicationTypes.Role | null = null
	private appliedAt = 0
	private lastWarnAt = 0
	private namespace = ''
	/** Reconciles run one at a time, so two PATCHes of one pod never race. */
	private queue: Promise<void> = Promise.resolve()
	private forced: ReplicationTypes.Role | null = null
	private timer?: NodeJS.Timeout
	private unsubscribe: Array<() => void> = []

	constructor(
		private readonly config: ReplicationTypes.Config,
		private readonly role: ReplicationRoleService,
		private readonly api: ReplicationTypes.KubernetesApi = ReplicationTypes.kubernetesApi(),
	) {}

	get active(): boolean {
		return this.config.enabled && this.config.kubernetesLabel.enabled
	}

	onApplicationBootstrap(): void {
		if (!this.active) return

		this.unsubscribe = [
			this.role.onRoleChange(() => void this.reconcile()),
			this.role.onDrainStart(() => void this.reconcile()),
		]
		this.timer = setInterval(() => void this.reconcile(), ReplicationKubernetesLabelService.RECONCILE_INTERVAL_MS)
		this.timer.unref()
		void this.reconcile()
	}

	async onApplicationShutdown(): Promise<void> {
		if (!this.active) return

		for (const off of this.unsubscribe) off()
		this.unsubscribe = []
		if (this.timer) clearInterval(this.timer)
		this.timer = undefined

		// Whatever the handover made of the role, this process is going away: not the leader.
		this.forced = ReplicationTypes.Role.follower
		let giveUp: NodeJS.Timeout | undefined
		const waited = new Promise<void>((resolve) => {
			giveUp = setTimeout(resolve, ReplicationKubernetesLabelService.SHUTDOWN_WAIT_MS)
		})
		await Promise.race([this.reconcile(), waited])
		clearTimeout(giveUp)
	}

	/** Brings the pod label in line with the role. Public so a test can drive it; never throws. */
	reconcile(): Promise<void> {
		this.queue = this.queue.then(() => this.apply())
		return this.queue
	}

	private async apply(): Promise<void> {
		const desired = this.forced ?? this.desired()
		const fresh = this.applied === desired && Date.now() - this.appliedAt < ReplicationKubernetesLabelService.REAPPLY_INTERVAL_MS
		if (fresh) return

		try {
			await this.patch(desired)
			this.applied = desired
			this.appliedAt = Date.now()
		} catch (err) {
			// A value that is not applied is not remembered: the next tick tries again.
			this.applied = null
			if (Date.now() - this.lastWarnAt >= ReplicationKubernetesLabelService.WARN_INTERVAL_MS) {
				this.lastWarnAt = Date.now()
				this.logger.warn(`Could not set pod label ${this.config.kubernetesLabel.key}=${desired}: ${err instanceof Error ? err.message : 'unknown error'}`)
			}
		}
	}

	private desired(): ReplicationTypes.Role {
		return this.role.isLeader() ? ReplicationTypes.Role.leader : ReplicationTypes.Role.follower
	}

	private async patch(value: ReplicationTypes.Role): Promise<void> {
		const { key, podName } = this.config.kubernetesLabel
		const namespace = await this.resolveNamespace()
		const url = new URL(`/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(podName)}`, this.api.baseUrl)
		const secure = url.protocol === 'https:'
		const [token, ca] = await Promise.all([
			fs.promises.readFile(this.api.tokenPath, 'utf8'),
			secure ? fs.promises.readFile(this.api.caPath) : undefined,
		])
		const body = JSON.stringify({ metadata: { labels: { [key]: value } } })

		await new Promise<void>((resolve, reject) => {
			const request = (secure ? https : http).request(url, {
				method: 'PATCH',
				ca,
				headers: {
					'authorization': `Bearer ${token.trim()}`,
					'content-type': 'application/merge-patch+json',
					'content-length': Buffer.byteLength(body),
					'accept': 'application/json',
				},
			}, (res) => {
				const chunks: Buffer[] = []
				res.on('data', (chunk: Buffer) => { if (chunks.length < 8) chunks.push(chunk) })
				res.on('error', reject)
				res.on('end', () => {
					const status = res.statusCode ?? 0
					if (status >= 200 && status < 300) return resolve()
					reject(new Error(`Kubernetes API answered ${status}: ${Buffer.concat(chunks).toString('utf8').slice(0, 200)}`))
				})
			})
			request.setTimeout(ReplicationKubernetesLabelService.REQUEST_TIMEOUT_MS, () => request.destroy(new Error('Kubernetes API timed out')))
			request.on('error', reject)
			request.end(body)
		})
	}

	private async resolveNamespace(): Promise<string> {
		if (this.namespace) return this.namespace

		const namespace = this.config.kubernetesLabel.podNamespace
			|| (await fs.promises.readFile(this.api.namespacePath, 'utf8')).trim()
		if (!namespace) throw new Error('Pod namespace unknown: set POD_NAMESPACE')
		this.namespace = namespace
		return namespace
	}
}
