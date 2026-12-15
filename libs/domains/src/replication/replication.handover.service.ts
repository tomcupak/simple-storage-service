import { BeforeApplicationShutdown, Injectable, Logger } from '@nestjs/common'
import { DbProvider } from '@storage/database'
import { sql } from 'drizzle-orm'

import { ReplicationRoleService } from './replication.role.service'
import { ReplicationTypes } from './replication.types'

/** Hands the lease to a caught-up follower when the leader is shut down on purpose (a rolling
 *  update, `kubectl drain`), so planned maintenance loses nothing.
 *
 *  Flow, on shutdown of `apps/api` (the s3 process of the node just stops; it shares the node
 *  and the role):
 *   1. the leader marks `storage_leader` as draining - from then on every write fails the fence
 *      cluster-wide (retryable 503) and this node reports itself not ready;
 *   2. every follower sees the flag and runs a full reconcile that *starts* after
 *      `draining_since`; since writes are fenced, that reconcile sees everything there will ever
 *      be to replicate, and a follower reporting `missing_blobs = 0` after it is caught up;
 *   3. the leader waits for such a follower (at most `handoverTimeoutSeconds`), keeping its
 *      lease renewed meanwhile, then moves the lease to it in one statement (`epoch + 1`);
 *   4. on timeout it hands over to the least-behind live follower anyway (the blobs it still
 *      lacks answer 503 until this node is back), or - with no follower at all - releases the
 *      lease so whoever comes first takes it.
 *
 *  A crash skips all of this: the lease simply expires after its TTL, as before.
 *
 *  Runs in `beforeApplicationShutdown`, which Nest calls after every `onModuleDestroy` and
 *  before the HTTP servers are closed and before `onApplicationShutdown`. The role service's own
 *  renewal timer is already stopped by then, so this service renews the lease itself.
 *
 *  The orchestrator must wait longer than the handover timeout: `terminationGracePeriodSeconds`
 *  (Kubernetes) or `TimeoutStopSec` (systemd) has to exceed `REPLICATION_HANDOVER_TIMEOUT_SECONDS`
 *  plus a few seconds, or the process is killed mid-drain and the lease falls back to expiring. */
@Injectable()
export class ReplicationHandoverService implements BeforeApplicationShutdown {
	private static readonly POLL_INTERVAL_MS = 1000
	private static readonly WAIT_LOG_INTERVAL_MS = 10_000

	private logger = new Logger(ReplicationHandoverService.name)

	constructor(
		private readonly config: ReplicationTypes.Config,
		private readonly db: DbProvider,
		private readonly role: ReplicationRoleService,
	) {}

	async beforeApplicationShutdown(): Promise<void> {
		if (!this.config.enabled) return

		try {
			await this.handOver()
		} catch (err) {
			// Shutdown must go on; the lease then expires by itself.
			this.logger.error(`Handover failed: ${this.describe(err)}`)
		}
	}

	async handOver(): Promise<ReplicationTypes.HandoverOutcome> {
		if (!this.config.enabled || this.role.role !== ReplicationTypes.Role.leader) {
			return ReplicationTypes.HandoverOutcome.notLeader
		}

		if (!await this.role.beginDrain()) return ReplicationTypes.HandoverOutcome.notLeader
		this.logger.log(`Node ${this.config.nodeId} is shutting down as leader: draining, writes are refused`)

		const deadline = Date.now() + this.config.handoverTimeoutSeconds * 1000
		let nextWaitLog = 0
		for (;;) {
			await this.role.tick()
			if (this.role.role !== ReplicationTypes.Role.leader) return this.lost()

			const target = await this.findCaughtUpFollower()
			if (target) {
				this.logger.log(`Follower ${target.id} has reconciled since the drain began and misses no blobs`)
				return await this.transfer(target, ReplicationTypes.HandoverOutcome.handedOver)
			}

			if (Date.now() >= deadline) break
			if (Date.now() >= nextWaitLog) {
				this.logger.log('Waiting for a follower to catch up')
				nextWaitLog = Date.now() + ReplicationHandoverService.WAIT_LOG_INTERVAL_MS
			}
			await this.sleep(ReplicationHandoverService.POLL_INTERVAL_MS)
		}

		const lagging = await this.findLeastBehindFollower()
		if (lagging) {
			this.logger.warn(
				`Handover timed out after ${this.config.handoverTimeoutSeconds}s: handing over to ${lagging.id} which still misses ${lagging.missingBlobs} blobs `
				+ '- they answer 503 until the data of this node is back',
			)
			return await this.transfer(lagging, ReplicationTypes.HandoverOutcome.handedOverLagging)
		}

		return await this.release()
	}

	/** A live follower whose reconcile started after the drain began and found nothing missing. */
	private async findCaughtUpFollower(): Promise<ReplicationTypes.HandoverCandidate | null> {
		const result = await this.db.core.execute<{ id: string, missing_blobs: number }>(sql`
			SELECT n.id, n.missing_blobs
			FROM storage_node n
			JOIN storage_leader l ON l.id = 1
			WHERE n.id <> ${this.config.nodeId}
				AND n.heartbeat_at > now() - make_interval(secs => ${this.config.leaseTtlSeconds}::double precision)
				AND l.draining_since IS NOT NULL
				AND n.last_reconcile_at > l.draining_since
				AND n.missing_blobs = 0
			ORDER BY n.last_reconcile_at DESC
			LIMIT 1
		`)

		return this.candidateOf(result.rows[0])
	}

	private async findLeastBehindFollower(): Promise<ReplicationTypes.HandoverCandidate | null> {
		const result = await this.db.core.execute<{ id: string, missing_blobs: number }>(sql`
			SELECT id, missing_blobs
			FROM storage_node
			WHERE id <> ${this.config.nodeId}
				AND heartbeat_at > now() - make_interval(secs => ${this.config.leaseTtlSeconds}::double precision)
			ORDER BY missing_blobs, id
			LIMIT 1
		`)

		return this.candidateOf(result.rows[0])
	}

	/** One statement, conditional on still holding the lease. The target finds itself the holder
	 *  at its next renewal (or sooner, when its follower notices) and becomes leader then; the
	 *  epoch is already advanced here, and a holder's own renewal keeps it. */
	private async transfer(target: ReplicationTypes.HandoverCandidate, outcome: ReplicationTypes.HandoverOutcome): Promise<ReplicationTypes.HandoverOutcome> {
		const moved = await this.db.core.execute<{ epoch: string | number }>(sql`
			UPDATE storage_leader
			SET holder_node_id = ${target.id},
				epoch = epoch + 1,
				expires_at = now() + make_interval(secs => ${this.config.leaseTtlSeconds}::double precision),
				draining = false,
				draining_since = NULL,
				updated_at = now()
			WHERE id = 1 AND holder_node_id = ${this.config.nodeId}
			RETURNING epoch
		`)
		if (moved.rows.length === 0) return this.lost()

		this.role.relinquish()
		this.logger.log(`Handed the lease to ${target.id} (epoch ${Number(moved.rows[0].epoch)})`)
		return outcome
	}

	private async release(): Promise<ReplicationTypes.HandoverOutcome> {
		const released = await this.db.core.execute(sql`
			UPDATE storage_leader
			SET expires_at = now(), draining = false, draining_since = NULL, updated_at = now()
			WHERE id = 1 AND holder_node_id = ${this.config.nodeId}
			RETURNING epoch
		`)
		if (released.rows.length === 0) return this.lost()

		this.role.relinquish()
		this.logger.warn('No follower to hand over to: released the lease for whichever node comes first')
		return ReplicationTypes.HandoverOutcome.released
	}

	private lost(): ReplicationTypes.HandoverOutcome {
		this.role.relinquish()
		this.logger.warn('The lease left this node during the drain, nothing to hand over')
		return ReplicationTypes.HandoverOutcome.lost
	}

	private candidateOf(row: { id: string, missing_blobs: number | string } | undefined): ReplicationTypes.HandoverCandidate | null {
		return row ? { id: row.id, missingBlobs: Number(row.missing_blobs) } : null
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms))
	}

	private describe(err: unknown): string {
		return err instanceof Error ? err.message : 'unknown error'
	}
}
