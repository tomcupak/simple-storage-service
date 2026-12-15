import { Injectable, Logger } from '@nestjs/common'
import { coreSchema, DbProvider } from '@storage/database'
import { asc, ne, sql } from 'drizzle-orm'

import { ReplicationTransferService } from './replication.transfer.service'
import { ReplicationTypes } from './replication.types'

/** Read-through: a blob a row points at but this node does not have is looked up on the other
 *  nodes (the new leader after a failover may never have received it), stored locally, and the
 *  read goes on. Lives above `StorageService` because it needs the node list from the database.
 *
 *  Peers with a recent heartbeat are asked first; the others come last rather than never, since a
 *  just-restarted old leader may not have heartbeated yet and is exactly who holds the blob. */
@Injectable()
export class ReplicationPeerFetchService {
	private logger = new Logger(ReplicationPeerFetchService.name)
	/** Concurrent reads of one missing blob share a single download. */
	private readonly inFlight = new Map<string, Promise<boolean>>()

	constructor(
		private readonly config: ReplicationTypes.Config,
		private readonly db: DbProvider,
		private readonly transfer: ReplicationTransferService,
	) {}

	/** True once the blob is on the local disk. Never throws: a peer that fails is just the
	 *  next candidate, and "nobody has it" is the caller's decision to turn into an error. */
	fetchFromPeers(storagePath: string, expectedSize: number): Promise<boolean> {
		const running = this.inFlight.get(storagePath)
		if (running !== undefined) return running

		const fetching = this.fetch(storagePath, expectedSize).finally(() => this.inFlight.delete(storagePath))
		this.inFlight.set(storagePath, fetching)
		return fetching
	}

	private async fetch(storagePath: string, expectedSize: number): Promise<boolean> {
		let peers: { id: string, internalUrl: string }[]
		try {
			peers = await this.listPeers()
		} catch (err) {
			this.logger.warn(`Could not list peers: ${err instanceof Error ? err.message : 'unknown error'}`)
			return false
		}

		for (const peer of peers) {
			try {
				const result = await this.transfer.download({ baseUrl: peer.internalUrl, storagePath, expectedSize })
				if (result === ReplicationTypes.TransferResult.stored) return true
			} catch (err) {
				this.logger.warn(`Peer ${peer.id} could not supply ${storagePath}: ${err instanceof Error ? err.message : 'unknown error'}`)
			}
		}

		return false
	}

	/** Every node but this one, recently heartbeating first. */
	private async listPeers(): Promise<{ id: string, internalUrl: string }[]> {
		const recentSeconds = this.config.leaseTtlSeconds * ReplicationTypes.PEER_RECENT_TTL_FACTOR

		return this.db.core
			.select({ id: coreSchema.storageNode.id, internalUrl: coreSchema.storageNode.internalUrl })
			.from(coreSchema.storageNode)
			.where(ne(coreSchema.storageNode.id, this.config.nodeId))
			.orderBy(
				sql`(${coreSchema.storageNode.heartbeatAt} > now() - make_interval(secs => ${recentSeconds}::double precision)) DESC`,
				sql`${coreSchema.storageNode.heartbeatAt} DESC`,
				asc(coreSchema.storageNode.id),
			)
	}
}
