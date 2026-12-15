import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common'
import { ReplicationTypes } from '@storage/domains/replication'
import { StorageTypes } from '@storage/domains/storage'
import { Response } from 'express'

const DOMAIN_ERRORS: [new (...args: never[]) => Error, HttpStatus][] = [
	[ReplicationTypes.UnauthorizedError, HttpStatus.UNAUTHORIZED],
	[StorageTypes.InvalidStoragePathError, HttpStatus.BAD_REQUEST],
	[StorageTypes.BlobNotFoundError, HttpStatus.NOT_FOUND],
]

/** The internal app's own error mapping: it has no `ApiExceptionFilter` (which knows the whole
 *  management domain) and needs only the three ways a blob request can be refused. */
@Catch()
export class ReplicationInternalExceptionFilter implements ExceptionFilter {
	private logger = new Logger(ReplicationInternalExceptionFilter.name)

	catch(exception: unknown, host: ArgumentsHost): void {
		const res = host.switchToHttp().getResponse<Response>()
		if (res.headersSent) {
			res.destroy()
			return
		}

		if (exception instanceof HttpException) {
			res.status(exception.getStatus()).json(exception.getResponse())
			return
		}

		const match = DOMAIN_ERRORS.find(([type]) => exception instanceof type)
		if (match) {
			res.status(match[1]).json({ code: (exception as { code?: string }).code ?? 'unknown_error' })
			return
		}

		this.logger.error(exception)
		res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ code: 'internal_error' })
	}
}
