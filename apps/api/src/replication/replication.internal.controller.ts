import { Controller, Get, Head, Param, Res, UseFilters, UseGuards } from '@nestjs/common'
import { StorageService, StorageTypes } from '@storage/domains/storage'
import { Response } from 'express'
import { pipeline } from 'stream'

import { ReplicationInternalExceptionFilter } from './replication.internal.exception-filter'
import { ReplicationInternalGuard } from './replication.internal.guard'

/** Serves blobs to the other nodes, on the internal port only. The bytes go out exactly as they
 *  are on disk: this endpoint has no database and no key, so it could not decrypt them even if
 *  it wanted to. */
@Controller('internal/blobs')
@UseGuards(ReplicationInternalGuard)
@UseFilters(ReplicationInternalExceptionFilter)
export class ReplicationInternalController {
	constructor(
		private readonly storageService: StorageService,
	) {}

	@Get(':a/:b/:uuid')
	async get(@Param('a') a: string, @Param('b') b: string, @Param('uuid') uuid: string, @Res() res: Response): Promise<void> {
		const { stream, size } = await this.storageService.openRaw(this.toStoragePath(a, b, uuid))

		res.status(200)
		res.setHeader('Content-Type', 'application/octet-stream')
		res.setHeader('Content-Length', String(size))
		// A failure after the headers went out cannot become a status code; cut the connection so
		// the receiver sees a short body instead of a blob that looks complete.
		pipeline(stream, res, (err) => { if (err) res.destroy() })
	}

	@Head(':a/:b/:uuid')
	async head(@Param('a') a: string, @Param('b') b: string, @Param('uuid') uuid: string, @Res() res: Response): Promise<void> {
		const { stream, size } = await this.storageService.openRaw(this.toStoragePath(a, b, uuid))
		stream.destroy()

		res.status(200)
		res.setHeader('Content-Type', 'application/octet-stream')
		res.setHeader('Content-Length', String(size))
		res.end()
	}

	private toStoragePath(a: string, b: string, uuid: string): string {
		const storagePath = `${a}/${b}/${uuid}`
		if (!StorageTypes.isValidStoragePath(storagePath)) throw new StorageTypes.InvalidStoragePathError()
		return storagePath
	}
}
