import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { coreSchema, DbProvider } from '@storage/database'
import { eq, isNotNull, sql } from 'drizzle-orm'

import { StorageService } from '../storage/storage.service'
import { StorageTypes } from '../storage/storage.types'
import { ReplicationRoleService } from './replication.role.service'
import { ReplicationTransferService } from './replication.transfer.service'
import { ReplicationTypes } from './replication.types'

type ScanTable = 'object_version' | 'multipart_part'

interface Candidate {
	storagePath: string
	size: number
	createdAt: Date
}

type ScanRow = {
	storage_path: string
	size: string | number
	/** Epoch milliseconds (`execute` hands timestamps back as strings, not Dates). */
	created_ms: string | number
	created_at_text: string
}

type Outcome = 'stored' | 'gone' | 'failed'

/** Keeps this node's blob directory in step with the leader's, while this node is a follower.
 *
 *  Two passes. The incremental one runs every few seconds: it reads the rows created since a
 *  cursor and pulls the blobs this node lacks. The cursor is a `created_at` and is held back by
 *  an overlap, because transactions commit out of order - a row stamped earlier than one already
 *  seen can still show up later. The full reconcile runs once on becoming follower and then on a
 *  slower timer: the whole referenced set against the disk. It is what catches what a cursor
 *  cannot - a row back-dated by the MinIO migration (`put` takes `lastModified`), and a multipart
 *  part re-uploaded in place (`uploadPart` replaces `storage_path` and leaves `created_at` alone).
 *
 *  What is still missing after a pass is kept in memory, retried every pass and reported to
 *  `storage_node` for the handover and the admin overview.
 *
 *  Runs only in `apps/api`, only with replication enabled, and only while the role is follower:
 *  becoming leader aborts whatever is downloading.
 *
 *  When the leader starts a handover (`storage_leader.draining`) the next pass is a full
 *  reconcile whether it is due or not, once per drain: writes are fenced from then on, so what
 *  it finds is the complete remainder, and its result is what the leader waits for. */
@Injectable()
export class ReplicationFollowerService implements OnApplicationBootstrap, OnModuleDestroy {
	/** Rows are re-read this far behind the cursor. */
	private static readonly OVERLAP_SECONDS = 60
	private static readonly SCAN_BATCH = 1000

	private logger = new Logger(ReplicationFollowerService.name)
	private controller?: AbortController
	private loop?: Promise<void>
	private unsubscribe?: () => void

	/** `created_at` as Postgres prints it (microseconds, which a JS Date would lose). */
	private cursor: string | null = null
	private cursorMs = 0
	private pending = new Map<string, Candidate>()
	private lastReconcileAt: Date | null = null
	/** `draining_since` of the drain this node already reconciled for. */
	private reconciledForDrain: number | null = null

	constructor(
		private readonly config: ReplicationTypes.Config,
		private readonly db: DbProvider,
		private readonly role: ReplicationRoleService,
		private readonly storageService: StorageService,
		private readonly transfer: ReplicationTransferService,
	) {}

	get running(): boolean {
		return this.controller !== undefined
	}

	/** What the last pass left: the numbers `storage_node` carries. */
	get status(): ReplicationTypes.NodeStatus {
		return {
			missingBlobs: this.pending.size,
			oldestMissingAt: this.oldestMissing(),
			lastReconcileAt: this.lastReconcileAt,
		}
	}

	onApplicationBootstrap(): void {
		if (!this.config.enabled) return

		this.unsubscribe = this.role.onRoleChange(({ role }) => {
			if (role === ReplicationTypes.Role.follower) this.start()
			else void this.stop()
		})
		if (this.role.role === ReplicationTypes.Role.follower) this.start()
	}

	async onModuleDestroy(): Promise<void> {
		this.unsubscribe?.()
		await this.stop()
	}

	/** Starts the pull loop; the first pass is always a full reconcile. */
	start(): void {
		if (this.controller) return

		this.cursor = null
		this.cursorMs = 0
		this.reconciledForDrain = null
		this.pending = new Map()
		this.controller = new AbortController()
		this.loop = this.run(this.controller.signal)
		this.logger.log('Following the leader: pulling blobs')
	}

	/** Aborts in-flight downloads (their temp files are removed by `writeRaw`) and waits for
	 *  the loop to wind down. */
	async stop(): Promise<void> {
		if (!this.controller) return

		this.controller.abort()
		const loop = this.loop
		this.controller = undefined
		this.loop = undefined
		await loop
		this.logger.log('Stopped pulling blobs')
	}

	private async run(signal: AbortSignal): Promise<void> {
		let nextReconcileAt = 0

		while (!signal.aborted) {
			try {
				const leader = await this.findLeader()
				if (leader && leader.id === this.config.nodeId) {
					// The lease was handed to this node: take it now rather than at the next timer tick.
					await this.role.tick()
				} else if (leader) {
					const drainPending = leader.drainingSince !== null && leader.drainingSince !== this.reconciledForDrain
					if (Date.now() >= nextReconcileAt || drainPending) {
						if (await this.reconcile(leader.internalUrl, signal)) {
							nextReconcileAt = Date.now() + this.config.reconcileIntervalSeconds * 1000
							// Only a reconcile that began after the drain was seen counts for it.
							if (drainPending) this.reconciledForDrain = leader.drainingSince
						}
					} else {
						await this.incremental(leader.internalUrl, signal)
					}
				}
			} catch (err) {
				if (!signal.aborted) this.logger.warn(`Replication pass failed: ${this.describe(err)}`)
			}

			await this.sleep(this.config.pullIntervalSeconds * 1000, signal)
		}
	}

	/** The holder of the lease and where it can be reached; null when nobody holds it. The
	 *  holder is used even if its lease just ran out - it is still the best source there is. */
	private async findLeader(): Promise<{ id: string, internalUrl: string, drainingSince: number | null } | null> {
		const [leader] = await this.db.core
			.select({
				id: coreSchema.storageNode.id,
				internalUrl: coreSchema.storageNode.internalUrl,
				draining: coreSchema.storageLeader.draining,
				drainingSince: coreSchema.storageLeader.drainingSince,
			})
			.from(coreSchema.storageLeader)
			.innerJoin(coreSchema.storageNode, eq(coreSchema.storageLeader.holderNodeId, coreSchema.storageNode.id))
			.where(eq(coreSchema.storageLeader.id, 1))
			.limit(1)

		if (!leader) return null

		const draining = leader.draining && leader.drainingSince !== null
		return { id: leader.id, internalUrl: leader.internalUrl, drainingSince: draining ? leader.drainingSince.getTime() : null }
	}

	/** The whole referenced set against the disk. Returns false when it was cut short. */
	private async reconcile(leaderUrl: string, signal: AbortSignal): Promise<boolean> {
		// Taken before the references are read: a row committed meanwhile is then at or after
		// the cursor and the next incremental pass sees it.
		const scanStart = await this.databaseNow()
		const referenced = await this.loadReferenced()

		const local = new Set<string>()
		for await (const blob of this.storageService.listBlobs()) local.add(blob.storagePath)

		const missing = [...referenced.values()].filter((candidate) => !local.has(candidate.storagePath))
		const remaining = await this.pull(leaderUrl, missing, signal)
		if (signal.aborted) return false

		this.pending = new Map(remaining.map((candidate) => [candidate.storagePath, candidate]))
		this.advanceCursor(scanStart.text, scanStart.ms)
		this.lastReconcileAt = new Date()
		await this.publishStatus(true, scanStart.text)

		return true
	}

	private async incremental(leaderUrl: string, signal: AbortSignal): Promise<void> {
		if (this.cursor === null) return

		const found = new Map<string, Candidate>(this.pending)
		let newest: { text: string, ms: number } | null = null

		for (const table of ['object_version', 'multipart_part'] as const) {
			let last: ScanRow | undefined
			for (;;) {
				const rows = await this.scanSince({ table, from: this.cursor, after: last })
				for (const row of rows) {
					const createdMs = Number(row.created_ms)
					if (!newest || createdMs > newest.ms) newest = { text: row.created_at_text, ms: createdMs }
					if (found.has(row.storage_path) || !StorageTypes.isValidStoragePath(row.storage_path)) continue
					if (await this.storageService.exists(row.storage_path)) continue

					found.set(row.storage_path, { storagePath: row.storage_path, size: Number(row.size), createdAt: new Date(createdMs) })
				}

				if (rows.length < ReplicationFollowerService.SCAN_BATCH) break
				last = rows[rows.length - 1]
			}
		}

		const remaining = await this.pull(leaderUrl, [...found.values()], signal)
		if (signal.aborted) return

		this.pending = new Map(remaining.map((candidate) => [candidate.storagePath, candidate]))
		if (newest) this.advanceCursor(newest.text, newest.ms)
		await this.publishStatus(false)
	}

	private advanceCursor(text: string, ms: number): void {
		if (ms >= this.cursorMs) {
			this.cursor = text
			this.cursorMs = ms
		}
	}

	/** Keyset-paged on `(created_at, storage_path)`, so a batch that ends in the middle of a run
	 *  of equal timestamps neither repeats nor skips rows. */
	private async scanSince({ table, from, after }: { table: ScanTable, from: string, after?: ScanRow }): Promise<ScanRow[]> {
		const result = await this.db.core.execute<ScanRow>(sql`
			SELECT storage_path, size, floor(extract(epoch FROM created_at) * 1000) AS created_ms, created_at::text AS created_at_text
			FROM ${sql.raw(table)}
			WHERE storage_path IS NOT NULL
				AND created_at >= ${from}::timestamptz - make_interval(secs => ${ReplicationFollowerService.OVERLAP_SECONDS}::double precision)
				AND (${after?.created_at_text ?? null}::timestamptz IS NULL
					OR (created_at, storage_path) > (${after?.created_at_text ?? null}::timestamptz, ${after?.storage_path ?? null}::text))
			ORDER BY created_at, storage_path
			LIMIT ${ReplicationFollowerService.SCAN_BATCH}
		`)

		return result.rows
	}

	/** Every blob the database claims, with the size its row announces. */
	private async loadReferenced(): Promise<Map<string, Candidate>> {
		const referenced = new Map<string, Candidate>()

		const versions = await this.db.core
			.select({
				storagePath: coreSchema.objectVersion.storagePath,
				size: coreSchema.objectVersion.size,
				createdAt: coreSchema.objectVersion.createdAt,
			})
			.from(coreSchema.objectVersion)
			.where(isNotNull(coreSchema.objectVersion.storagePath))

		const parts = await this.db.core
			.select({
				storagePath: coreSchema.multipartPart.storagePath,
				size: coreSchema.multipartPart.size,
				createdAt: coreSchema.multipartPart.createdAt,
			})
			.from(coreSchema.multipartPart)

		for (const row of [...versions, ...parts]) {
			if (!row.storagePath || !StorageTypes.isValidStoragePath(row.storagePath) || referenced.has(row.storagePath)) continue
			referenced.set(row.storagePath, { storagePath: row.storagePath, size: row.size, createdAt: row.createdAt })
		}

		return referenced
	}

	/** Downloads what is missing, `pullConcurrency` at a time. Returns what is still missing:
	 *  a blob the leader no longer has was deleted meanwhile and is dropped, not retried. */
	private async pull(leaderUrl: string, candidates: Candidate[], signal: AbortSignal): Promise<Candidate[]> {
		const remaining: Candidate[] = []
		let next = 0

		const worker = async () => {
			while (!signal.aborted) {
				const candidate = candidates[next++]
				if (!candidate) return

				if ((await this.download(leaderUrl, candidate, signal)) === 'failed') remaining.push(candidate)
			}
		}

		await Promise.all(Array.from({ length: Math.min(this.config.pullConcurrency, candidates.length) }, worker))
		return remaining
	}

	private async download(leaderUrl: string, candidate: Candidate, signal: AbortSignal): Promise<Outcome> {
		try {
			if (await this.storageService.exists(candidate.storagePath)) return 'stored'

			const result = await this.transfer.download({
				baseUrl: leaderUrl,
				storagePath: candidate.storagePath,
				expectedSize: candidate.size,
				signal,
			})
			if (result === ReplicationTypes.TransferResult.notFound) {
				this.logger.debug(`Leader no longer has ${candidate.storagePath}, skipping`)
				return 'gone'
			}

			return 'stored'
		} catch (err) {
			if (!signal.aborted) this.logger.warn(`Could not pull ${candidate.storagePath}: ${this.describe(err)}`)
			return 'failed'
		}
	}

	/** `reconciledAt` is when the reconcile *began* (database clock, as text): what the leader's
	 *  handover compares against `draining_since` must say what the pass could have seen. */
	private async publishStatus(reconciled: boolean, reconciledAt?: string): Promise<void> {
		try {
			await this.db.core
				.update(coreSchema.storageNode)
				.set({
					missingBlobs: this.pending.size,
					oldestMissingAt: this.oldestMissing(),
					...(reconciled ? { lastReconcileAt: reconciledAt ? sql`${reconciledAt}::timestamptz` : sql`now()` } : {}),
				})
				.where(eq(coreSchema.storageNode.id, this.config.nodeId))
		} catch (err) {
			this.logger.warn(`Could not publish replication status: ${this.describe(err)}`)
		}
	}

	private oldestMissing(): Date | null {
		let oldest: Date | null = null
		for (const candidate of this.pending.values()) {
			if (!oldest || candidate.createdAt < oldest) oldest = candidate.createdAt
		}
		return oldest
	}

	private async databaseNow(): Promise<{ text: string, ms: number }> {
		const result = await this.db.core.execute<{ text: string, ms: string | number }>(sql`
			SELECT now()::text AS text, floor(extract(epoch FROM now()) * 1000) AS ms
		`)
		return { text: result.rows[0].text, ms: Number(result.rows[0].ms) }
	}

	/** Resolves early (not rejecting) when the signal aborts, so the loop can just check it. */
	private sleep(ms: number, signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			if (signal.aborted) return resolve()
			const timer = setTimeout(done, ms)
			function done() {
				clearTimeout(timer)
				signal.removeEventListener('abort', done)
				resolve()
			}
			signal.addEventListener('abort', done, { once: true })
		})
	}

	private describe(err: unknown): string {
		return err instanceof Error ? err.message : 'unknown error'
	}
}
