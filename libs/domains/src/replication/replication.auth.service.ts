import { Injectable } from '@nestjs/common'
import * as crypto from 'crypto'

import { ReplicationTypes } from './replication.types'

/** Signs and verifies requests to the internal blob endpoint, so the client (a follower, a
 *  peer fetch) and the server share one definition of what is signed.
 *
 *  The signature is HMAC-SHA256 over `"<METHOD>\n<path>\n<unix-timestamp>"` with the shared
 *  `REPLICATION_SECRET`. The path is the endpoint's own (`/internal/blobs/<storagePath>`), not
 *  whatever a proxy in front of it made of the URL. The timestamp bounds how long a captured
 *  request stays usable; it is not a nonce, and the endpoint is read-only. */
@Injectable()
export class ReplicationAuthService {
	constructor(private readonly secret: string) {}

	sign({ method, path, now = new Date() }: { method: string, path: string, now?: Date }): Record<string, string> {
		const timestamp = String(Math.floor(now.getTime() / 1000))

		return {
			[ReplicationTypes.TIMESTAMP_HEADER]: timestamp,
			[ReplicationTypes.SIGNATURE_HEADER]: this.compute({ method, path, timestamp }),
		}
	}

	/** Throws `UnauthorizedError` unless the request is signed with our secret and fresh. */
	verify({ method, path, timestamp, signature, now = new Date() }: {
		method: string
		path: string
		timestamp?: string
		signature?: string
		now?: Date
	}): void {
		if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) throw new ReplicationTypes.UnauthorizedError()

		const skew = Math.abs(now.getTime() / 1000 - Number(timestamp))
		if (skew > ReplicationTypes.MAX_CLOCK_SKEW_SECONDS) throw new ReplicationTypes.UnauthorizedError()

		const expected = Buffer.from(this.compute({ method, path, timestamp }), 'hex')
		const given = Buffer.from(signature, 'hex')
		// `timingSafeEqual` throws on unequal lengths, which also covers non-hex garbage (it
		// decodes to fewer bytes).
		if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
			throw new ReplicationTypes.UnauthorizedError()
		}
	}

	private compute({ method, path, timestamp }: { method: string, path: string, timestamp: string }): string {
		return crypto
			.createHmac('sha256', this.secret)
			.update(`${method.toUpperCase()}\n${path}\n${timestamp}`)
			.digest('hex')
	}
}
