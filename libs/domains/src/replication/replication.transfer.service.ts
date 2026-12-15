import { Injectable } from '@nestjs/common'
import { Readable } from 'stream'
import { ReadableStream as WebReadableStream } from 'stream/web'

import { StorageService } from '../storage/storage.service'
import { StorageTypes } from '../storage/storage.types'
import { ReplicationAuthService } from './replication.auth.service'
import { ReplicationTypes } from './replication.types'

/** Fetches one blob from another node's internal endpoint into the local store - the one
 *  download path both the follower and the read-through peer fetch use.
 *
 *  Bytes are streamed into `StorageService.writeRaw` as they arrive (ciphertext, never
 *  decrypted) and the size is checked against the database row's. There is no overall timeout,
 *  only an idle one: a large blob may take as long as it keeps flowing. */
@Injectable()
export class ReplicationTransferService {
	constructor(
		private readonly auth: ReplicationAuthService,
		private readonly storageService: StorageService,
		private readonly idleTimeoutMs: number = ReplicationTypes.TRANSFER_IDLE_TIMEOUT_MS,
	) {}

	/** `stored` when the blob is local afterwards, `notFound` on a 404; anything else throws
	 *  `TransferFailedError` (or `BlobSizeMismatchError`) and stores nothing. */
	async download({ baseUrl, storagePath, expectedSize, signal }: {
		baseUrl: string
		storagePath: string
		expectedSize: number
		signal?: AbortSignal
	}): Promise<ReplicationTypes.TransferResult> {
		const path = `${ReplicationTypes.BLOB_PATH_PREFIX}${storagePath}`
		const idle = new AbortController()
		let timer = setTimeout(() => idle.abort(), this.idleTimeoutMs)
		const rearm = () => {
			clearTimeout(timer)
			timer = setTimeout(() => idle.abort(), this.idleTimeoutMs)
		}

		try {
			const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
				method: 'GET',
				headers: this.auth.sign({ method: 'GET', path }),
				signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
			})

			if (response.status === 404) {
				await response.body?.cancel().catch(() => undefined)
				return ReplicationTypes.TransferResult.notFound
			}
			if (!response.ok || !response.body) {
				await response.body?.cancel().catch(() => undefined)
				throw new ReplicationTypes.TransferFailedError(`Peer answered ${response.status} for ${storagePath}`)
			}

			const source = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>)
			// Listening switches a stream to flowing mode, and `writeRaw` attaches its pipe only after
			// a few awaits - the pause keeps those bytes in the buffer until it does.
			source.on('data', rearm)
			source.pause()
			await this.storageService.writeRaw(storagePath, source, expectedSize)

			return ReplicationTypes.TransferResult.stored
		} catch (err) {
			if (err instanceof ReplicationTypes.TransferFailedError || err instanceof StorageTypes.BlobSizeMismatchError) throw err
			if (signal?.aborted) throw err
			throw new ReplicationTypes.TransferFailedError(idle.signal.aborted
				? `Transfer of ${storagePath} stalled`
				: `Transfer of ${storagePath} failed: ${err instanceof Error ? err.message : 'unknown error'}`)
		} finally {
			clearTimeout(timer)
		}
	}
}
