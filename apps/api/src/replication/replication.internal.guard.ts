import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common'
import { ReplicationAuthService, ReplicationTypes } from '@storage/domains/replication'
import { Request } from 'express'

/** Admits only requests signed with the replication secret. Verifies against the endpoint's own
 *  path (`/internal/blobs/<a>/<b>/<uuid>`), rebuilt from the route params rather than read from
 *  the URL, so what is signed does not depend on what a proxy did to the request line. */
@Injectable()
export class ReplicationInternalGuard implements CanActivate {
	constructor(
		private readonly auth: ReplicationAuthService,
	) {}

	canActivate(context: ExecutionContext): boolean {
		const req = context.switchToHttp().getRequest<Request>()
		const { a, b, uuid } = req.params as Record<string, string | undefined>

		this.auth.verify({
			method: req.method,
			path: `${ReplicationTypes.BLOB_PATH_PREFIX}${a}/${b}/${uuid}`,
			timestamp: this.header(req, ReplicationTypes.TIMESTAMP_HEADER),
			signature: this.header(req, ReplicationTypes.SIGNATURE_HEADER),
		})

		return true
	}

	private header(req: Request, name: string): string | undefined {
		const value = req.headers[name]
		return Array.isArray(value) ? value[0] : value
	}
}
