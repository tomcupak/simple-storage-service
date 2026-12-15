import { ApiProperty } from '@nestjs/swagger'
import { Type } from 'class-transformer'
import { IsInt, IsOptional, Min } from 'class-validator'

export namespace ReplicationDto {
	export const MISSING_BLOBS_DEFAULT_LIMIT = 100
	export const MISSING_BLOBS_MAX_LIMIT = 1000

	export class LeaderItem {
		@ApiProperty({ type: 'string' })
		declare nodeId: string

		@ApiProperty({ type: 'integer' })
		declare epoch: number

		@ApiProperty({ type: 'string', format: 'date-time' })
		declare expiresAt: Date

		@ApiProperty({ type: 'boolean', description: 'The leader is handing over and no longer takes writes' })
		declare draining: boolean
	}

	export class NodeItem {
		@ApiProperty({ type: 'string' })
		declare id: string

		@ApiProperty({ type: 'string' })
		declare internalUrl: string

		@ApiProperty({ type: 'string', format: 'date-time' })
		declare heartbeatAt: Date

		@ApiProperty({ type: 'boolean', description: 'Heartbeat within three lease TTLs, judged by the database clock' })
		declare alive: boolean

		@ApiProperty({ type: 'boolean' })
		declare isLeader: boolean

		@ApiProperty({ type: 'boolean', description: 'The node that answered this request' })
		declare isThisNode: boolean

		@ApiProperty({ type: 'integer', description: 'Blobs the node still has to pull, as of its last reconcile' })
		declare missingBlobs: number

		@ApiProperty({ type: 'string', format: 'date-time', nullable: true })
		declare oldestMissingAt: Date | null

		@ApiProperty({ type: 'string', format: 'date-time', nullable: true })
		declare lastReconcileAt: Date | null
	}

	export class ReplicationStatus {
		@ApiProperty({ type: 'boolean' })
		declare enabled: boolean

		@ApiProperty({ type: 'string', description: 'Node id of the node that answered; empty when replication is off' })
		declare thisNodeId: string

		@ApiProperty({ type: LeaderItem, nullable: true })
		declare leader: LeaderItem | null

		@ApiProperty({ type: NodeItem, isArray: true })
		declare nodes: NodeItem[]
	}

	export class MissingBlobsBody {
		@ApiProperty({ type: 'integer', required: false, minimum: 1, maximum: MISSING_BLOBS_MAX_LIMIT, description: `Defaults to ${MISSING_BLOBS_DEFAULT_LIMIT}; values above the maximum are clamped` })
		@IsOptional()
		@Type(() => Number)
		@IsInt()
		@Min(1)
		declare limit?: number
	}

	export class MissingBlobItem {
		@ApiProperty({ type: 'string' })
		declare bucket: string

		@ApiProperty({ type: 'string' })
		declare key: string

		@ApiProperty({ type: 'string', description: 'Object version id; for a multipart part the upload id' })
		declare versionId: string

		@ApiProperty({ type: 'boolean', description: 'The blob is a part of an unfinished multipart upload' })
		declare isMultipartPart: boolean

		@ApiProperty({ type: 'integer' })
		declare size: number

		@ApiProperty({ type: 'string', format: 'date-time' })
		declare createdAt: Date
	}

	export class MissingBlobsResult {
		@ApiProperty({ type: MissingBlobItem, isArray: true })
		declare items: MissingBlobItem[]

		@ApiProperty({ type: 'integer', description: 'Referenced blobs looked up on this node (the walk stops once the limit is reached)' })
		declare checked: number

		@ApiProperty({ type: 'boolean', description: 'More missing blobs exist than were listed' })
		declare truncated: boolean
	}
}
