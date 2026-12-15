import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { coreSchema, DbProvider } from '@storage/database'
import { sql } from 'drizzle-orm'

import { ReplicationTypes } from './replication.types'

/** Which of the nodes sharing one database is the leader - the only one that serves traffic.
 *
 *  The decision lives in `storage_leader`, a single row with an expiry. Every comparison of time
 *  against it happens in Postgres (`now()`), never on this node's clock, so clock skew between
 *  nodes cannot produce two leaders.
 *
 *  A node must also stop believing it leads before the lease can expire *in the database*, even
 *  when it cannot reach the database to find out: it therefore trusts a successful renewal only
 *  until a deadline on its own monotonic clock (renewal start + TTL - safety margin), and drops
 *  to follower when that passes. Starting the stopwatch when the renewal *started* is the
 *  conservative choice - the database stamped the lease no earlier than that.
 *
 *  api and s3 of one node both run this service under the same node id. Their renewals are
 *  idempotent, so the two never fight. */
@Injectable()
export class ReplicationRoleService implements OnApplicationBootstrap, OnModuleDestroy {
	private logger = new Logger(ReplicationRoleService.name)

	private currentRole: ReplicationTypes.Role
	private currentEpoch: number | null = null
	/** The leader's lease row says it is handing over (`storage_leader.draining`). */
	private draining = false
	/** This process began the drain itself; keeps a renewal that raced the start from reopening it. */
	private drainStarted = false
	/** Monotonic-clock deadline until which a successful renewal is trusted. */
	private leaderUntil = 0
	private timer?: NodeJS.Timeout
	private ticking = false
	private readonly listeners = new Set<ReplicationTypes.RoleListener>()
	private readonly drainListeners = new Set<() => void>()

	constructor(
		private readonly config: ReplicationTypes.Config,
		private readonly db: DbProvider,
	) {
		this.currentRole = config.enabled ? ReplicationTypes.Role.follower : ReplicationTypes.Role.disabled
	}

	get enabled(): boolean {
		return this.config.enabled
	}

	get nodeId(): string {
		return this.config.nodeId
	}

	/** Leadership epoch last seen by this node; null while disabled or never a leader. */
	get epoch(): number | null {
		return this.currentEpoch
	}

	get role(): ReplicationTypes.Role {
		this.enforceSelfFence()
		return this.currentRole
	}

	/** A single node (replication off) is always allowed to write. A leader that is handing over
	 *  is not: it refuses writes (and fails readiness) from the moment the drain starts. */
	isLeader(): boolean {
		return this.role !== ReplicationTypes.Role.follower && !this.draining
	}

	get isDraining(): boolean {
		return this.draining
	}

	onRoleChange(listener: ReplicationTypes.RoleListener): () => void {
		this.listeners.add(listener)
		return () => { this.listeners.delete(listener) }
	}

	/** Called when this node begins a handover: `isLeader()` turns false without a role change,
	 *  so whoever mirrors the role elsewhere (the pod label) needs this one too. */
	onDrainStart(listener: () => void): () => void {
		this.drainListeners.add(listener)
		return () => { this.drainListeners.delete(listener) }
	}

	async onApplicationBootstrap(): Promise<void> {
		if (!this.config.enabled) return

		await this.tick()
		this.timer = setInterval(() => void this.tick(), this.renewIntervalMs())
		this.timer.unref()
	}

	onModuleDestroy(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = undefined
	}

	/** Fast, no database: refuses a write on a node that knows it is not the leader, before the
	 *  payload is accepted. The authoritative check is `assertLeaderInTransaction`. */
	assertLocalLeader(): void {
		if (!this.isLeader()) throw new ReplicationTypes.NotLeaderError()
	}

	/** The fence. Run inside the transaction that commits a row pointing at a blob: it proves the
	 *  lease is held *now* and, with `FOR SHARE`, makes a concurrent takeover wait until this
	 *  transaction ends - a deposed node cannot slip a commit in behind the new leader's back.
	 *  A draining leader fails it too: that is what stops writes cluster-wide the moment a
	 *  handover begins, before the lease moves. */
	async assertLeaderInTransaction(tx: ReplicationTypes.Executor): Promise<void> {
		if (!this.config.enabled) return

		const held = await tx.execute(sql`
			SELECT 1 FROM storage_leader
			WHERE id = 1 AND holder_node_id = ${this.config.nodeId} AND expires_at > now() AND NOT draining
			FOR SHARE
		`)
		if (held.rows.length === 0) throw new ReplicationTypes.NotLeaderError()
	}

	/** One heartbeat plus one lease acquire-or-renew. Public so tests (and later a handover) can
	 *  drive it without waiting for the timer. Never throws. */
	async tick(): Promise<void> {
		if (!this.config.enabled || this.ticking) return
		this.ticking = true
		try {
			await this.heartbeat()
			await this.renewLease()
		} finally {
			this.ticking = false
		}
	}

	/** Starts a handover: the lease row is marked draining, which makes every write fail the fence
	 *  at once, and this node stops reporting itself as leader. Returns false when this node does
	 *  not hold the lease (nothing to hand over). Called by the handover service of `apps/api`. */
	async beginDrain(): Promise<boolean> {
		if (!this.config.enabled || this.role !== ReplicationTypes.Role.leader) return false

		const result = await this.db.core.execute(sql`
			UPDATE storage_leader SET draining = true, draining_since = now(), updated_at = now()
			WHERE id = 1 AND holder_node_id = ${this.config.nodeId}
			RETURNING epoch
		`)
		if (result.rows.length === 0) return false

		this.drainStarted = true
		this.draining = true
		for (const listener of this.drainListeners) {
			try {
				listener()
			} catch (err) {
				this.logger.error(`Drain listener failed: ${this.describe(err)}`)
			}
		}
		return true
	}

	/** The lease has left this node (handed over or released): drop to follower right away
	 *  instead of waiting for a renewal to find out. */
	relinquish(): void {
		this.drainStarted = false
		this.draining = false
		this.leaderUntil = 0
		this.transition(ReplicationTypes.Role.follower, this.currentEpoch)
	}

	private async heartbeat(): Promise<void> {
		try {
			await this.db.core
				.insert(coreSchema.storageNode)
				.values({ id: this.config.nodeId, internalUrl: this.config.internalUrl, heartbeatAt: sql`now()` })
				.onConflictDoUpdate({
					target: coreSchema.storageNode.id,
					set: { internalUrl: this.config.internalUrl, heartbeatAt: sql`now()` },
				})
		} catch (err) {
			this.logger.warn(`Node heartbeat failed: ${this.describe(err)}`)
		}
	}

	/** Acquire-or-renew in one statement: a row comes back only when this node holds the lease
	 *  afterwards - it already did, or the previous holder's lease had expired. */
	private async renewLease(): Promise<void> {
		const started = this.now()
		try {
			// A drain is only kept by the holder, and only when it began after this process
			// started: a `draining` row left behind by a previous process of this node (it
			// crashed or was killed mid-handover) is stale and cleared by the first renewal.
			// Compared as a duration against the database clock, so clock skew cannot matter.
			const result = await this.db.core.execute<{ holder_node_id: string, epoch: string | number, draining: boolean }>(sql`
				INSERT INTO storage_leader (id, holder_node_id, expires_at, epoch)
				VALUES (1, ${this.config.nodeId}, now() + make_interval(secs => ${this.config.leaseTtlSeconds}::double precision), 1)
				ON CONFLICT (id) DO UPDATE SET
					holder_node_id = ${this.config.nodeId},
					expires_at = now() + make_interval(secs => ${this.config.leaseTtlSeconds}::double precision),
					epoch = CASE WHEN storage_leader.holder_node_id = ${this.config.nodeId}
						THEN storage_leader.epoch ELSE storage_leader.epoch + 1 END,
					draining = coalesce(storage_leader.holder_node_id = ${this.config.nodeId} AND storage_leader.draining
						AND storage_leader.draining_since >= now() - make_interval(secs => ${this.uptimeSeconds()}::double precision), false),
					draining_since = CASE WHEN storage_leader.holder_node_id = ${this.config.nodeId} AND storage_leader.draining
						AND storage_leader.draining_since >= now() - make_interval(secs => ${this.uptimeSeconds()}::double precision)
						THEN storage_leader.draining_since ELSE NULL END,
					updated_at = now()
				WHERE storage_leader.holder_node_id = ${this.config.nodeId} OR storage_leader.expires_at < now()
				RETURNING holder_node_id, epoch, draining
			`)

			const row = result.rows[0]
			if (row) {
				this.leaderUntil = started + this.config.leaseTtlSeconds * 1000 - this.safetyMarginMs()
				this.draining = this.drainStarted || row.draining === true
				this.transition(ReplicationTypes.Role.leader, Number(row.epoch))
			} else {
				this.draining = false
				this.transition(ReplicationTypes.Role.follower, this.currentEpoch)
			}
		} catch (err) {
			// Keep the old deadline: a node that cannot renew stays leader only until it runs out.
			this.logger.warn(`Lease renewal failed: ${this.describe(err)}`)
			this.enforceSelfFence()
		}
	}

	private enforceSelfFence(): void {
		if (this.currentRole === ReplicationTypes.Role.leader && this.now() >= this.leaderUntil) {
			this.transition(ReplicationTypes.Role.follower, this.currentEpoch)
		}
	}

	private transition(role: ReplicationTypes.Role, epoch: number | null): void {
		const previous = this.currentRole
		const epochChanged = epoch !== this.currentEpoch
		this.currentEpoch = epoch
		if (role === previous) {
			if (role === ReplicationTypes.Role.leader && epochChanged) {
				this.logger.log(`Still leader, epoch changed to ${epoch}`)
			}
			return
		}

		this.currentRole = role
		this.logger.log(`Node ${this.config.nodeId} is now ${role} (epoch ${epoch ?? 'none'})`)
		for (const listener of this.listeners) {
			try {
				listener({ role, previous, epoch })
			} catch (err) {
				this.logger.error(`Role listener failed: ${this.describe(err)}`)
			}
		}
	}

	private renewIntervalMs(): number {
		return (this.config.leaseTtlSeconds * 1000) / 3
	}

	/** How long this process has been running; what tells a drain it began from one it inherited. */
	private uptimeSeconds(): number {
		return process.uptime()
	}

	private safetyMarginMs(): number {
		return Math.max(2000, (this.config.leaseTtlSeconds * 1000) / 5)
	}

	/** Monotonic milliseconds: immune to wall-clock steps (NTP, VM pause adjustments). */
	private now(): number {
		return performance.now()
	}

	private describe(err: unknown): string {
		return err instanceof Error ? err.message : 'unknown error'
	}
}
