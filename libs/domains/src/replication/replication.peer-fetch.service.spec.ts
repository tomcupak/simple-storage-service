import { DbProvider } from '@storage/database'

import { ReplicationPeerFetchService } from './replication.peer-fetch.service'
import { ReplicationTransferService } from './replication.transfer.service'
import { ReplicationTypes } from './replication.types'

const mockQuery = { from: jest.fn(), where: jest.fn(), orderBy: jest.fn() }
const mockDb = { core: { select: jest.fn() } } as unknown as DbProvider
const mockTransfer = { download: jest.fn() }

const config: ReplicationTypes.Config = { ...ReplicationTypes.DISABLED_CONFIG, enabled: true, nodeId: 'node-a' }
const PATH = 'aa/bb/aabb0000-0000-0000-0000-000000000000'

describe('ReplicationPeerFetchService', () => {
	let service: ReplicationPeerFetchService

	beforeEach(() => {
		jest.clearAllMocks()
		;(mockDb.core.select as jest.Mock).mockReturnValue(mockQuery)
		mockQuery.from.mockReturnValue(mockQuery)
		mockQuery.where.mockReturnValue(mockQuery)
		mockQuery.orderBy.mockResolvedValue([
			{ id: 'node-b', internalUrl: 'http://node-b:10420' },
			{ id: 'node-c', internalUrl: 'http://node-c:10420' },
		])
		service = new ReplicationPeerFetchService(config, mockDb, mockTransfer as unknown as ReplicationTransferService)
	})

	it('stores the blob from the first peer that has it and stops asking', async () => {
		mockTransfer.download.mockResolvedValueOnce(ReplicationTypes.TransferResult.stored)

		await expect(service.fetchFromPeers(PATH, 10)).resolves.toBe(true)

		expect(mockTransfer.download).toHaveBeenCalledTimes(1)
		expect(mockTransfer.download).toHaveBeenCalledWith({ baseUrl: 'http://node-b:10420', storagePath: PATH, expectedSize: 10 })
	})

	it('falls through a peer that has no copy and one that fails', async () => {
		mockQuery.orderBy.mockResolvedValue([
			{ id: 'node-b', internalUrl: 'http://node-b:10420' },
			{ id: 'node-c', internalUrl: 'http://node-c:10420' },
			{ id: 'node-d', internalUrl: 'http://node-d:10420' },
		])
		mockTransfer.download
			.mockResolvedValueOnce(ReplicationTypes.TransferResult.notFound)
			.mockRejectedValueOnce(new ReplicationTypes.TransferFailedError('boom'))
			.mockResolvedValueOnce(ReplicationTypes.TransferResult.stored)

		await expect(service.fetchFromPeers(PATH, 10)).resolves.toBe(true)

		expect(mockTransfer.download).toHaveBeenCalledTimes(3)
	})

	it('returns false when no peer has it', async () => {
		mockTransfer.download.mockResolvedValue(ReplicationTypes.TransferResult.notFound)

		await expect(service.fetchFromPeers(PATH, 10)).resolves.toBe(false)
	})

	it('returns false when there are no peers or they cannot be listed', async () => {
		mockQuery.orderBy.mockResolvedValueOnce([])
		await expect(service.fetchFromPeers(PATH, 10)).resolves.toBe(false)

		mockQuery.orderBy.mockRejectedValueOnce(new Error('db down'))
		await expect(service.fetchFromPeers(PATH, 10)).resolves.toBe(false)
		expect(mockTransfer.download).not.toHaveBeenCalled()
	})

	it('shares one download between concurrent reads of the same blob', async () => {
		let release!: (value: ReplicationTypes.TransferResult) => void
		mockTransfer.download.mockReturnValue(new Promise((resolve) => { release = resolve }))

		const first = service.fetchFromPeers(PATH, 10)
		const second = service.fetchFromPeers(PATH, 10)
		await new Promise((resolve) => setImmediate(resolve))
		release(ReplicationTypes.TransferResult.stored)

		await expect(Promise.all([first, second])).resolves.toEqual([true, true])
		expect(mockTransfer.download).toHaveBeenCalledTimes(1)
	})

	it('forgets a finished fetch, so a later read asks again', async () => {
		mockTransfer.download.mockResolvedValue(ReplicationTypes.TransferResult.notFound)

		await service.fetchFromPeers(PATH, 10)
		await service.fetchFromPeers(PATH, 10)

		expect(mockTransfer.download).toHaveBeenCalledTimes(4)
	})
})
