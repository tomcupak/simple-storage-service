import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common'
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger'
import { UserRole } from '@storage/database'
import { SecuredEp } from '@storage/domains/auth'
import { ReplicationDto, ReplicationStatusService } from '@storage/domains/replication'

/** Admin overview of a replicated deployment. Neither endpoint is `@Audited`: both only read
 *  (the missing-blob check is a POST because it does real work, not because it changes state). */
@ApiTags('replication')
@ApiBearerAuth()
@Controller({ path: 'replication', version: '1' })
export class ReplicationControllerV1 {
	constructor(
		private readonly statusService: ReplicationStatusService,
	) {}

	@Get()
	@SecuredEp([UserRole.admin])
	@ApiOkResponse({ type: ReplicationDto.ReplicationStatus })
	status(): Promise<ReplicationDto.ReplicationStatus> {
		return this.statusService.status()
	}

	@Post('missing-blobs')
	@SecuredEp([UserRole.admin])
	@HttpCode(HttpStatus.OK)
	@ApiOkResponse({ type: ReplicationDto.MissingBlobsResult })
	missingBlobs(@Body() body: ReplicationDto.MissingBlobsBody): Promise<ReplicationDto.MissingBlobsResult> {
		return this.statusService.checkMissingBlobs({ limit: body.limit })
	}
}
