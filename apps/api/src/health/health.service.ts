import { Injectable, Logger } from '@nestjs/common'
import { DbProvider, DbTypes } from '@storage/database'
import { ReplicationRoleService } from '@storage/domains/replication'
import { StorageService } from '@storage/domains/storage'

import { HealthTypes } from './health.types'

/** Liveness and readiness of the management API: the same two dependencies as the S3 app, so an
 *  orchestrator stops routing to an instance whose database is down, read-only after a
 *  switchover, or whose data volume cannot be written. */
@Injectable()
export class HealthService {
	private logger = new Logger(HealthService.name)

	constructor(
		private readonly db: DbProvider,
		private readonly storageService: StorageService,
		private readonly replication: ReplicationRoleService,
	) {}

	live(): HealthTypes.LivenessResult {
		return { status: HealthTypes.Status.ok }
	}

	/** Both checks always run, so one answer names every failing dependency. */
	async ready(): Promise<HealthTypes.ReadinessResult> {
		const [database, storage] = await Promise.all([this.checkDatabase(), this.checkStorage()])
		// Readiness is "this instance is healthy", whatever its role: a follower must be Ready or
		// a PodDisruptionBudget never counts it and a rolling update waits for it forever. Which
		// node gets the traffic is `leader()`'s business.
		const role = this.replication.role
		const status = database === HealthTypes.Status.ok && storage === HealthTypes.Status.ok
			? HealthTypes.Status.ok
			: HealthTypes.Status.failing

		return { status, database, storage, role }
	}

	/** Is this the node that serves traffic? A single node (replication off) always is; a leader
	 *  that is handing over (draining) no longer is - traffic moves with the lease. */
	leader(): HealthTypes.LeaderCheck {
		return {
			leading: this.replication.isLeader(),
			body: { role: this.replication.role, draining: this.replication.isDraining },
		}
	}

	private async checkDatabase(): Promise<HealthTypes.Status> {
		const health = await this.db.health()
		return health === DbTypes.Health.ok
			? HealthTypes.Status.ok
			: health === DbTypes.Health.readOnly ? HealthTypes.Status.readOnly : HealthTypes.Status.failing
	}

	private async checkStorage(): Promise<HealthTypes.Status> {
		try {
			await this.storageService.assertWritable()
			return HealthTypes.Status.ok
		} catch (err) {
			this.logger.error(err)
			return HealthTypes.Status.failing
		}
	}
}
