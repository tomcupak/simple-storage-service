import { coreSchema, DbProvider } from '@storage/database'
import { TestDatabase, TestSeed } from '@storage/database/testing'
import { sql } from 'drizzle-orm'

import { ReplicationFollowerService } from './replication.follower.service'
import { ReplicationHandoverService } from './replication.handover.service'
import { ReplicationRoleService } from './replication.role.service'
import { ReplicationTypes } from './replication.types'

const makeConfig = (overrides: Partial<ReplicationTypes.Config> = {}): ReplicationTypes.Config => ({
	...ReplicationTypes.DISABLED_CONFIG,
	enabled: true,
	nodeId: 'node-a',
	internalUrl: 'http://node-a:10420',
	secret: 'x'.repeat(32),
	leaseTtlSeconds: 15,
	handoverTimeoutSeconds: 30,
	...overrides,
})

const mockCore = { execute: jest.fn() }
const mockDb = { core: mockCore } as unknown as DbProvider
const mockRole = {
	role: ReplicationTypes.Role.leader,
	beginDrain: jest.fn(),
	tick: jest.fn(),
	relinquish: jest.fn(),
}

const rows = (...items: object[]) => ({ rows: items })
const Outcome = ReplicationTypes.HandoverOutcome

describe('ReplicationHandoverService', () => {
	let service: ReplicationHandoverService
	let sleep: jest.SpyInstance

	const makeService = (overrides: Partial<ReplicationTypes.Config> = {}) => {
		service = new ReplicationHandoverService(makeConfig(overrides), mockDb, mockRole as unknown as ReplicationRoleService)
		sleep = jest.spyOn(service as never, 'sleep').mockResolvedValue(undefined as never)
		return service
	}

	beforeEach(() => {
		jest.clearAllMocks()
		mockRole.role = ReplicationTypes.Role.leader
		mockRole.beginDrain.mockResolvedValue(true)
		mockRole.tick.mockResolvedValue(undefined)
	})

	it('does nothing when replication is off', async () => {
		makeService({ enabled: false })

		await service.beforeApplicationShutdown()

		expect(mockRole.beginDrain).not.toHaveBeenCalled()
		expect(mockCore.execute).not.toHaveBeenCalled()
	})

	it('does nothing extra on a follower', async () => {
		mockRole.role = ReplicationTypes.Role.follower
		makeService()

		await expect(service.handOver()).resolves.toBe(Outcome.notLeader)

		expect(mockRole.beginDrain).not.toHaveBeenCalled()
		expect(mockCore.execute).not.toHaveBeenCalled()
	})

	it('does nothing when the drain could not be started (lease already gone)', async () => {
		mockRole.beginDrain.mockResolvedValue(false)
		makeService()

		await expect(service.handOver()).resolves.toBe(Outcome.notLeader)
		expect(mockCore.execute).not.toHaveBeenCalled()
	})

	it('hands over to the caught-up follower, waiting for it while it reconciles', async () => {
		mockCore.execute
			.mockResolvedValueOnce(rows())
			.mockResolvedValueOnce(rows({ id: 'node-b', missing_blobs: 0 }))
			.mockResolvedValueOnce(rows({ epoch: '4' }))
		makeService()

		await expect(service.handOver()).resolves.toBe(Outcome.handedOver)

		expect(sleep).toHaveBeenCalledTimes(1)
		expect(mockRole.tick).toHaveBeenCalledTimes(2)
		expect(mockRole.relinquish).toHaveBeenCalledTimes(1)
		expect(mockCore.execute).toHaveBeenCalledTimes(3)
	})

	it('hands over to the least-behind follower when the wait times out', async () => {
		mockCore.execute
			.mockResolvedValueOnce(rows())
			.mockResolvedValueOnce(rows({ id: 'node-c', missing_blobs: 7 }))
			.mockResolvedValueOnce(rows({ epoch: '2' }))
		makeService({ handoverTimeoutSeconds: 0 })
		const warn = jest.spyOn(service['logger'], 'warn').mockImplementation()

		await expect(service.handOver()).resolves.toBe(Outcome.handedOverLagging)

		expect(warn).toHaveBeenCalledWith(expect.stringContaining('node-c which still misses 7 blobs'))
		expect(mockRole.relinquish).toHaveBeenCalled()
	})

	it('releases the lease on timeout when there is no live follower', async () => {
		mockCore.execute
			.mockResolvedValueOnce(rows())
			.mockResolvedValueOnce(rows())
			.mockResolvedValueOnce(rows({ epoch: '2' }))
		makeService({ handoverTimeoutSeconds: 0 })
		jest.spyOn(service['logger'], 'warn').mockImplementation()

		await expect(service.handOver()).resolves.toBe(Outcome.released)

		expect(mockRole.relinquish).toHaveBeenCalled()
	})

	it('reports lost when the lease moved away under the drain', async () => {
		mockCore.execute
			.mockResolvedValueOnce(rows({ id: 'node-b', missing_blobs: 0 }))
			.mockResolvedValueOnce(rows())
		makeService()
		jest.spyOn(service['logger'], 'warn').mockImplementation()

		await expect(service.handOver()).resolves.toBe(Outcome.lost)
	})

	it('gives up the wait when a renewal shows the lease is gone', async () => {
		mockRole.tick.mockImplementation(() => {
			mockRole.role = ReplicationTypes.Role.follower
			return Promise.resolve()
		})
		makeService()
		jest.spyOn(service['logger'], 'warn').mockImplementation()

		await expect(service.handOver()).resolves.toBe(Outcome.lost)
		expect(mockCore.execute).not.toHaveBeenCalled()
	})

	it('never lets a failure stop the shutdown', async () => {
		mockCore.execute.mockRejectedValue(new Error('db down'))
		makeService()
		const error = jest.spyOn(service['logger'], 'error').mockImplementation()

		await expect(service.beforeApplicationShutdown()).resolves.toBeUndefined()
		expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'))
	})
})

describe('DB', () => {
	let testDb: TestDatabase
	let seed: TestSeed
	const provider = () => ({ core: testDb.db }) as unknown as DbProvider

	const node = (nodeId: string, overrides: Partial<ReplicationTypes.Config> = {}) =>
		new ReplicationRoleService(makeConfig({ nodeId, internalUrl: `http://${nodeId}:10420`, ...overrides }), provider())
	const handover = (role: ReplicationRoleService, overrides: Partial<ReplicationTypes.Config> = {}) => {
		const instance = new ReplicationHandoverService(makeConfig({ nodeId: role.nodeId, ...overrides }), provider(), role)
		jest.spyOn(instance as never, 'sleep').mockResolvedValue(undefined as never)
		jest.spyOn(instance['logger'], 'log').mockImplementation()
		jest.spyOn(instance['logger'], 'warn').mockImplementation()
		jest.spyOn(instance['logger'], 'error').mockImplementation()
		return instance
	}
	const leaderRow = async () => (await testDb.db.select().from(coreSchema.storageLeader))[0]

	beforeAll(async () => {
		testDb = await TestDatabase.connect()
		seed = new TestSeed(testDb.db)
	})

	afterAll(async () => {
		await testDb.close()
	})

	beforeEach(async () => {
		await testDb.truncate()
	})

	/** What a follower's reconcile does to its `storage_node` row once it has seen the drain. */
	const reconciled = (id: string, missingBlobs = 0) => testDb.db.execute(sql`
		UPDATE storage_node SET missing_blobs = ${missingBlobs}, last_reconcile_at = now() + interval '1 second' WHERE id = ${id}
	`)

	it('moves the lease to a follower that reconciled after the drain began; it leads at its next tick with epoch + 1', async () => {
		const a = node('node-a')
		const b = node('node-b')
		await a.tick()
		await b.tick()
		// Reconciled *before* the drain: does not count.
		await testDb.db.execute(sql`UPDATE storage_node SET last_reconcile_at = now() - interval '1 minute' WHERE id = 'node-b'`)

		let waits = 0
		const instance = handover(a)
		jest.spyOn(instance as never, 'sleep').mockImplementation((async () => {
			if (++waits === 2) await reconciled('node-b')
		}) as never)

		await expect(instance.handOver()).resolves.toBe(Outcome.handedOver)

		expect(waits).toBe(2)
		expect(await leaderRow()).toEqual(expect.objectContaining({ holderNodeId: 'node-b', epoch: 2, draining: false, drainingSince: null }))
		expect(a.role).toBe(ReplicationTypes.Role.follower)

		const listener = jest.fn()
		b.onRoleChange(listener)
		await b.tick()

		expect(b.role).toBe(ReplicationTypes.Role.leader)
		expect(b.isLeader()).toBe(true)
		expect(b.epoch).toBe(2)
		expect(listener).toHaveBeenCalledWith(expect.objectContaining({ role: ReplicationTypes.Role.leader, epoch: 2 }))
	})

	it('does not pick a follower that is behind or silent, and falls back to the least-behind live one on timeout', async () => {
		const a = node('node-a')
		await a.tick()
		await seed.storageNode({ id: 'node-b', missingBlobs: 9, lastReconcileAt: new Date(Date.now() + 60_000) })
		await seed.storageNode({ id: 'node-c', missingBlobs: 3 })
		await seed.storageNode({ id: 'node-d', missingBlobs: 0, heartbeatAt: new Date(Date.now() - 3600_000), lastReconcileAt: new Date(Date.now() + 60_000) })

		await expect(handover(a, { handoverTimeoutSeconds: 0 }).handOver()).resolves.toBe(Outcome.handedOverLagging)

		expect(await leaderRow()).toEqual(expect.objectContaining({ holderNodeId: 'node-c', epoch: 2, draining: false }))
	})

	it('releases the lease on timeout without a live follower, and the other node takes it on its next tick', async () => {
		const a = node('node-a')
		const b = node('node-b')
		await a.tick()
		await seed.storageNode({ id: 'node-b', heartbeatAt: new Date(Date.now() - 3600_000) })

		await expect(handover(a, { handoverTimeoutSeconds: 0 }).handOver()).resolves.toBe(Outcome.released)

		expect(await leaderRow()).toEqual(expect.objectContaining({ holderNodeId: 'node-a', draining: false, drainingSince: null }))
		await b.tick()
		expect(b.role).toBe(ReplicationTypes.Role.leader)
		expect(b.epoch).toBe(2)
	})

	it('refuses writes on every node from the drain on', async () => {
		const a = node('node-a')
		await a.tick()
		const instance = handover(a)
		jest.spyOn(instance as never, 'sleep').mockImplementation((async () => {
			await testDb.db.transaction(async (tx) => {
				await expect(a.assertLeaderInTransaction(tx)).rejects.toThrow(ReplicationTypes.NotLeaderError)
			})
			expect(a.isLeader()).toBe(false)
			throw new Error('stop waiting')
		}) as never)

		await instance.beforeApplicationShutdown()

		// The failed wait leaves the drain in place: the lease then runs out by itself.
		expect((await leaderRow()).draining).toBe(true)
	})

	it('lets the follower service see the drain with its start time, and the handover itself', async () => {
		const a = node('node-a')
		await a.tick()
		await seed.storageNode({ id: 'node-b' })
		await a.beginDrain()
		const follower = new ReplicationFollowerService(makeConfig({ nodeId: 'node-b' }), provider(), null, null, null)

		const seen = await follower['findLeader']()

		expect(seen).toEqual({ id: 'node-a', internalUrl: 'http://node-a:10420', drainingSince: expect.any(Number) })
	})
})

