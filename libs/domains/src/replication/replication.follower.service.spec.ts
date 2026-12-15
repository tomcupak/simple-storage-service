import { DbProvider } from '@storage/database'

import { StorageService } from '../storage/storage.service'
import { StorageTypes } from '../storage/storage.types'
import { ReplicationFollowerService } from './replication.follower.service'
import { ReplicationRoleService } from './replication.role.service'
import { ReplicationTransferService } from './replication.transfer.service'
import { ReplicationTypes } from './replication.types'

const config: ReplicationTypes.Config = {
	...ReplicationTypes.DISABLED_CONFIG,
	enabled: true,
	nodeId: 'node-b',
	pullConcurrency: 2,
	pullIntervalSeconds: 1,
}

const pathOf = (n: number) => `aa/bb/aabb${String(n).padStart(4, '0')}-0000-0000-0000-000000000000`
const candidate = (n: number, createdAt = new Date(2026, 0, n)) => ({ storagePath: pathOf(n), size: 10 * n, createdAt })
const LEADER = { id: 'node-a', internalUrl: 'http://node-a:10420' }

const mockStorage = { exists: jest.fn(), listBlobs: jest.fn() }
const mockTransfer = { download: jest.fn() }
const mockRole = { role: ReplicationTypes.Role.follower, onRoleChange: jest.fn(), tick: jest.fn() }

function* blobs(...paths: string[]) {
	for (const storagePath of paths) yield { storagePath, modifiedAt: new Date(), size: 1 }
}

describe('ReplicationFollowerService', () => {
	let service: ReplicationFollowerService
	let signal: AbortSignal

	beforeEach(() => {
		jest.clearAllMocks()
		mockRole.role = ReplicationTypes.Role.follower
		mockRole.onRoleChange.mockReturnValue(jest.fn())
		mockStorage.exists.mockResolvedValue(false)
		mockStorage.listBlobs.mockImplementation(() => blobs())
		mockTransfer.download.mockResolvedValue(ReplicationTypes.TransferResult.stored)

		service = new ReplicationFollowerService(
			config,
			{ core: {} } as unknown as DbProvider,
			mockRole as unknown as ReplicationRoleService,
			mockStorage as unknown as StorageService,
			mockTransfer as unknown as ReplicationTransferService,
		)
		jest.spyOn(service as never, 'publishStatus').mockResolvedValue(undefined as never)
		jest.spyOn(service as never, 'databaseNow').mockResolvedValue({ text: '2026-06-01 10:00:00.123456+00', ms: 1 } as never)
		signal = new AbortController().signal
	})

	const reconcile = () => service['reconcile'](LEADER.internalUrl, signal)
	const referenced = (...items: ReturnType<typeof candidate>[]) =>
		jest.spyOn(service as never, 'loadReferenced').mockResolvedValue(new Map(items.map((item) => [item.storagePath, item])) as never)

	describe('handover', () => {
		const runPasses = async (leaders: object[]) => {
			const controller = new AbortController()
			const found = jest.spyOn(service as never, 'findLeader')
			for (const leader of leaders) found.mockResolvedValueOnce(leader as never)
			const full = jest.spyOn(service as never, 'reconcile').mockResolvedValue(true as never)
			const incremental = jest.spyOn(service as never, 'incremental').mockResolvedValue(undefined as never)
			let passes = 0
			jest.spyOn(service as never, 'sleep').mockImplementation((() => {
				if (++passes >= leaders.length) controller.abort()
				return Promise.resolve()
			}) as never)

			await service['run'](controller.signal)
			return { full, incremental }
		}

		it('reconciles at once when the leader starts draining, but only once per drain', async () => {
			const { full, incremental } = await runPasses([
				{ ...LEADER, drainingSince: null },
				{ ...LEADER, drainingSince: null },
				{ ...LEADER, drainingSince: 1000 },
				{ ...LEADER, drainingSince: 1000 },
				{ ...LEADER, drainingSince: 2000 },
			])

			// pass 1 (first reconcile), pass 3 (drain 1000), pass 5 (drain 2000)
			expect(full).toHaveBeenCalledTimes(3)
			expect(incremental).toHaveBeenCalledTimes(2)
		})

		it('asks the role to tick when the lease has been handed to this node', async () => {
			const { full } = await runPasses([{ id: 'node-b', internalUrl: 'http://node-b:10420', drainingSince: null }])

			expect(mockRole.tick).toHaveBeenCalledTimes(1)
			expect(full).not.toHaveBeenCalled()
		})

		it('publishes the reconcile start as last_reconcile_at, so only a pass that began after the drain counts', async () => {
			referenced(candidate(1))
			const publish = jest.spyOn(service as never, 'publishStatus')

			await reconcile()

			expect(publish).toHaveBeenCalledWith(true, '2026-06-01 10:00:00.123456+00')
		})
	})

	describe('full reconcile', () => {
		it('downloads exactly the referenced blobs the disk lacks, with the row size', async () => {
			referenced(candidate(1), candidate(2), candidate(3))
			mockStorage.listBlobs.mockImplementation(() => blobs(pathOf(2)))

			await reconcile()

			expect(mockTransfer.download).toHaveBeenCalledTimes(2)
			expect(mockTransfer.download).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: LEADER.internalUrl, storagePath: pathOf(1), expectedSize: 10 }))
			expect(mockTransfer.download).toHaveBeenCalledWith(expect.objectContaining({ storagePath: pathOf(3), expectedSize: 30 }))
			expect(service.status).toEqual({ missingBlobs: 0, oldestMissingAt: null, lastReconcileAt: expect.any(Date) })
			expect(service['publishStatus']).toHaveBeenCalledWith(true, '2026-06-01 10:00:00.123456+00')
		})

		it('skips a blob the leader answers 404 for, and does not count it as missing', async () => {
			referenced(candidate(1))
			mockTransfer.download.mockResolvedValue(ReplicationTypes.TransferResult.notFound)

			await reconcile()

			expect(service.status.missingBlobs).toBe(0)
		})

		it('keeps a blob missing when the transfer fails, with the oldest row time', async () => {
			referenced(candidate(1, new Date('2026-03-01')), candidate(2, new Date('2026-02-01')), candidate(3))
			mockTransfer.download.mockImplementation(({ storagePath }) => {
				if (storagePath === pathOf(3)) return Promise.resolve(ReplicationTypes.TransferResult.stored)
				return Promise.reject(storagePath === pathOf(1) ? new StorageTypes.BlobSizeMismatchError() : new ReplicationTypes.TransferFailedError('boom'))
			})

			await reconcile()

			expect(service.status.missingBlobs).toBe(2)
			expect(service.status.oldestMissingAt).toEqual(new Date('2026-02-01'))
		})

		it('retries what is still missing on the next incremental pass', async () => {
			referenced(candidate(1))
			mockTransfer.download.mockRejectedValueOnce(new ReplicationTypes.TransferFailedError('boom'))
			await reconcile()
			expect(service.status.missingBlobs).toBe(1)

			jest.spyOn(service as never, 'scanSince').mockResolvedValue([] as never)
			await service['incremental'](LEADER.internalUrl, signal)

			expect(mockTransfer.download).toHaveBeenCalledTimes(2)
			expect(service.status.missingBlobs).toBe(0)
		})

		it('respects the pull concurrency', async () => {
			referenced(candidate(1), candidate(2), candidate(3), candidate(4))
			let active = 0
			let peak = 0
			mockTransfer.download.mockImplementation(async () => {
				peak = Math.max(peak, ++active)
				await new Promise((resolve) => setTimeout(resolve, 5))
				active -= 1
				return ReplicationTypes.TransferResult.stored
			})

			await reconcile()

			expect(peak).toBe(2)
		})
	})

	describe('incremental pass', () => {
		const row = (n: number, text = `2026-01-0${n} 00:00:00+00`) => ({
			storage_path: pathOf(n), size: String(10 * n), created_ms: new Date(2026, 0, n).getTime(), created_at_text: text,
		})

		it('does nothing before the first reconcile has set a cursor', async () => {
			const scan = jest.spyOn(service as never, 'scanSince')

			await service['incremental'](LEADER.internalUrl, signal)

			expect(scan).not.toHaveBeenCalled()
		})

		it('downloads rows whose blob is not local and advances the cursor to the newest row', async () => {
			referenced()
			await reconcile()
			mockStorage.exists.mockImplementation((storagePath: string) => Promise.resolve(storagePath === pathOf(1)))
			jest.spyOn(service as never, 'scanSince').mockImplementation((({ table }: { table: string }) =>
				Promise.resolve(table === 'object_version' ? [row(1), row(2)] : [row(3, '2026-01-03 00:00:00+00')])) as never)

			await service['incremental'](LEADER.internalUrl, signal)

			expect(mockTransfer.download).toHaveBeenCalledTimes(2)
			expect(mockTransfer.download).toHaveBeenCalledWith(expect.objectContaining({ storagePath: pathOf(2), expectedSize: 20 }))
			expect(mockTransfer.download).toHaveBeenCalledWith(expect.objectContaining({ storagePath: pathOf(3), expectedSize: 30 }))
			expect(service['cursor']).toBe('2026-01-03 00:00:00+00')
			expect(service['publishStatus']).toHaveBeenLastCalledWith(false)
		})

		it('pages through a full batch before stopping', async () => {
			referenced()
			await reconcile()
			const full = Array.from({ length: 1000 }, () => row(1))
			const scan = jest.spyOn(service as never, 'scanSince')
				.mockResolvedValueOnce(full as never)
				.mockResolvedValue([] as never)

			await service['incremental'](LEADER.internalUrl, signal)

			// object_version: full page then an empty one; multipart_part: one empty page.
			expect(scan).toHaveBeenCalledTimes(3)
			expect(scan).toHaveBeenNthCalledWith(2, expect.objectContaining({ table: 'object_version', after: full[999] }))
		})
	})

	describe('role', () => {
		const loopRounds = () => new Promise((resolve) => setTimeout(resolve, 20))

		it('starts when it is a follower at boot and reacts to role changes', () => {
			const start = jest.spyOn(service, 'start').mockImplementation(() => undefined)
			const stop = jest.spyOn(service, 'stop').mockResolvedValue(undefined)

			service.onApplicationBootstrap()
			expect(start).toHaveBeenCalledTimes(1)

			const listener = mockRole.onRoleChange.mock.calls[0][0]
			listener({ role: ReplicationTypes.Role.leader })
			expect(stop).toHaveBeenCalledTimes(1)
			listener({ role: ReplicationTypes.Role.follower })
			expect(start).toHaveBeenCalledTimes(2)
		})

		it('does not start as leader or when replication is off', () => {
			const start = jest.spyOn(service, 'start').mockImplementation(() => undefined)
			mockRole.role = ReplicationTypes.Role.leader
			service.onApplicationBootstrap()
			expect(start).not.toHaveBeenCalled()

			const off = new ReplicationFollowerService(
				ReplicationTypes.DISABLED_CONFIG, { core: {} } as unknown as DbProvider, mockRole as unknown as ReplicationRoleService,
				mockStorage as unknown as StorageService, mockTransfer as unknown as ReplicationTransferService,
			)
			off.onApplicationBootstrap()
			expect(mockRole.onRoleChange).toHaveBeenCalledTimes(1)
		})

		it('skips a round when this node is the leader or there is none', async () => {
			const find = jest.spyOn(service as never, 'findLeader')
				.mockResolvedValueOnce({ id: 'node-b', internalUrl: 'http://node-b' } as never)
				.mockResolvedValue(null as never)

			service.start()
			await loopRounds()
			await service.stop()

			expect(find).toHaveBeenCalled()
			expect(mockTransfer.download).not.toHaveBeenCalled()
			expect(service['publishStatus']).not.toHaveBeenCalled()
		})

		it('aborts an in-flight download promptly when it stops', async () => {
			jest.spyOn(service as never, 'findLeader').mockResolvedValue(LEADER as never)
			referenced(candidate(1))
			let aborted = false
			mockTransfer.download.mockImplementation(({ signal: downloadSignal }: { signal: AbortSignal }) =>
				new Promise((_resolve, reject) => downloadSignal.addEventListener('abort', () => {
					aborted = true
					reject(new Error('aborted'))
				})))

			service.start()
			await loopRounds()
			expect(service.running).toBe(true)
			await service.stop()

			expect(aborted).toBe(true)
			expect(service.running).toBe(false)
			// An aborted pass publishes nothing: its numbers would describe a half-finished pull.
			expect(service['publishStatus']).not.toHaveBeenCalled()
		})
	})
})
