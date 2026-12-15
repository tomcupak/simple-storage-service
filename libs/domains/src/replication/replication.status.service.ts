import { Injectable } from '@nestjs/common'
import { DbProvider } from '@storage/database'
import { sql } from 'drizzle-orm'

import { StorageService } from '../storage/storage.service'
import { StorageTypes } from '../storage/storage.types'
import { ReplicationDto } from './replication.dto'
import { ReplicationTypes } from './replication.types'

type NodeRow = {
	id: string
	internal_url: string
	heartbeat_at: Date
	alive: boolean
	missing_blobs: number
	oldest_missing_at: Date | null
	last_reconcile_at: Date | null
}

type LeaderRow = {
	holder_node_id: string
	epoch: string | number
	expires_at: Date
	draining: boolean
}

type ReferencedRow = {
	kind: 'version' | 'part'
	sort_key: string
	storage_path: string
	bucket: string
	key: string
	version_id: string
	size: string | number
	created_at: Date
}

/** What the admin overview shows: who leads, which nodes are alive and how far behind they are
 *  (from `storage_node`, which the followers keep up to date), plus an on-demand check of which
 *  referenced blobs are not on *this* node's disk - the question that matters after a failover.
 *
 *  Every comparison of time happens in Postgres (`now()`), like the lease itself. */
@Injectable()
export class ReplicationStatusService {
	private static readonly ALIVE_TTL_FACTOR = 3
	private static readonly CHECK_BATCH = 500

	constructor(
		private readonly config: ReplicationTypes.Config,
		private readonly db: DbProvider,
		private readonly storage: StorageService,
	) {}

	async status(): Promise<ReplicationDto.ReplicationStatus> {
		if (!this.config.enabled) return { enabled: false, thisNodeId: '', leader: null, nodes: [] }

		const leaderResult = await this.db.core.execute<LeaderRow>(sql`
			SELECT holder_node_id, epoch, expires_at, draining FROM storage_leader WHERE id = 1
		`)
		const nodeResult = await this.db.core.execute<NodeRow>(sql`
			SELECT id, internal_url, heartbeat_at,
				heartbeat_at > now() - make_interval(secs => ${this.config.leaseTtlSeconds * ReplicationStatusService.ALIVE_TTL_FACTOR}::double precision) AS alive,
				missing_blobs, oldest_missing_at, last_reconcile_at
			FROM storage_node
			ORDER BY id
		`)

		const row = leaderResult.rows[0]
		const leader = row
			? { nodeId: row.holder_node_id, epoch: Number(row.epoch), expiresAt: new Date(row.expires_at), draining: row.draining }
			: null

		return {
			enabled: true,
			thisNodeId: this.config.nodeId,
			leader,
			nodes: nodeResult.rows.map((node) => ({
				id: node.id,
				internalUrl: node.internal_url,
				heartbeatAt: new Date(node.heartbeat_at),
				alive: node.alive,
				isLeader: leader?.nodeId === node.id,
				isThisNode: node.id === this.config.nodeId,
				missingBlobs: node.missing_blobs,
				oldestMissingAt: node.oldest_missing_at ? new Date(node.oldest_missing_at) : null,
				lastReconcileAt: node.last_reconcile_at ? new Date(node.last_reconcile_at) : null,
			})),
		}
	}

	/** Walks every blob the database references (object versions, then multipart parts, in
	 *  keyset batches) and lists the ones this node's disk lacks, up to `limit`. The walk stops
	 *  one missing blob past the limit - that is all `truncated` needs to know. */
	async checkMissingBlobs({ limit = ReplicationDto.MISSING_BLOBS_DEFAULT_LIMIT }: { limit?: number } = {}): Promise<ReplicationDto.MissingBlobsResult> {
		const cap = Math.min(Math.max(Math.trunc(limit), 1), ReplicationDto.MISSING_BLOBS_MAX_LIMIT)
		const items: ReplicationDto.MissingBlobItem[] = []
		let checked = 0
		let truncated = false

		for (const kind of ['version', 'part'] as const) {
			let after: string | null = null
			while (!truncated) {
				const rows: ReferencedRow[] = await this.readBatch(kind, after)
				if (rows.length === 0) break

				for (const row of rows) {
					checked += 1
					if (await this.isPresent(row.storage_path)) continue

					if (items.length >= cap) {
						truncated = true
						break
					}
					items.push({
						bucket: row.bucket,
						key: row.key,
						versionId: row.version_id,
						isMultipartPart: kind === 'part',
						size: Number(row.size),
						createdAt: new Date(row.created_at),
					})
				}

				after = rows[rows.length - 1].sort_key
			}
			if (truncated) break
		}

		return { items, checked, truncated }
	}

	/** A path that is not in the generated format cannot be on disk, so it counts as missing
	 *  rather than aborting the whole walk. */
	private async isPresent(storagePath: string): Promise<boolean> {
		try {
			return await this.storage.exists(storagePath)
		} catch (err) {
			if (err instanceof StorageTypes.InvalidStoragePathError) return false
			throw err
		}
	}

	private async readBatch(kind: 'version' | 'part', after: string | null): Promise<ReferencedRow[]> {
		const batch = ReplicationStatusService.CHECK_BATCH

		if (kind === 'version') {
			const result = await this.db.core.execute<ReferencedRow>(sql`
				SELECT 'version' AS kind, ov.guid::text AS sort_key, ov.storage_path, b.name AS bucket, o.key,
					ov.version_id, ov.size, ov.created_at
				FROM object_version ov
				JOIN object o ON o.guid = ov.object_guid
				JOIN bucket b ON b.guid = o.bucket_guid
				WHERE ov.storage_path IS NOT NULL AND ov.is_delete_marker = false AND ov.deleted_at IS NULL
					${after === null ? sql`` : sql`AND ov.guid::text > ${after}`}
				ORDER BY ov.guid::text
				LIMIT ${batch}
			`)
			return result.rows
		}

		const result = await this.db.core.execute<ReferencedRow>(sql`
			SELECT 'part' AS kind, (mp.upload_guid::text || ':' || lpad(mp.part_number::text, 6, '0')) AS sort_key,
				mp.storage_path, b.name AS bucket, mu.key, mu.upload_id AS version_id, mp.size, mp.created_at
			FROM multipart_part mp
			JOIN multipart_upload mu ON mu.guid = mp.upload_guid
			JOIN bucket b ON b.guid = mu.bucket_guid
			WHERE true
				${after === null ? sql`` : sql`AND (mp.upload_guid::text || ':' || lpad(mp.part_number::text, 6, '0')) > ${after}`}
			ORDER BY sort_key
			LIMIT ${batch}
		`)
		return result.rows
	}
}
