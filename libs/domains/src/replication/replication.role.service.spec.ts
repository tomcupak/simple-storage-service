import { coreSchema, DbProvider } from '@storage/database'
import { TestDatabase } from '@storage/database/testing'
import { sql } from 'drizzle-orm'

import { ReplicationRoleService } from './replication.role.service'
import { ReplicationTypes } from './replication.types'

const makeConfig = (overrides: Partial<ReplicationTypes.Config> = {}): ReplicationTypes.Config => ({
	...ReplicationTypes.DISABLED_CONFIG,
	enabled: true,
	nodeId: 'node-a',
	internalUrl: 'http://node-a:10420',
	secret: 'x'.repeat(32),
	leaseTtlSeconds: 15,
	...overrides,
})

/** The pieces of Drizzle the service touches: one insert chain and `execute`. */
const mockInsertChain = { values: jest.fn(), onConflictDoUpdate: jest.fn() }
const mockCore = { insert: jest.fn(), execute: jest.fn() }
const mockDb = { core: mockCore } as unknown as DbProvider

describe('ReplicationRoleService', () => {
	let clock: number

	const makeService = (overrides: Partial<ReplicationTypes.Config> = {}) => {
		const service = new ReplicationRoleService(makeConfig(overrides), mockDb)
		jest.spyOn(service as never, 'now').mockImplementation((() => clock) as never)
		return service
	}

	beforeEach(() => {
		jest.clearAllMocks()
		clock = 1_000
		mockCore.insert.mockReturnValue(mockInsertChain)
		mockInsertChain.values.mockReturnValue(mockInsertChain)
		mockInsertChain.onConflictDoUpdate.mockResolvedValue(undefined)
		mockCore.execute.mockResolvedValue({ rows: [{ holder_node_id: 'node-a', epoch: '1' }] })
	})

	describe('disabled', () => {
		it('is always allowed to write and touches nothing', async () => {
			const service = new ReplicationRoleService(ReplicationTypes.DISABLED_CONFIG, mockDb)

			await service.onApplicationBootstrap()

			expect(service.role).toBe(ReplicationTypes.Role.disabled)
			expect(service.isLeader()).toBe(true)
			expect(() => service.assertLocalLeader()).not.toThrow()
			await expect(service.assertLeaderInTransaction({ execute: jest.fn() } as never)).resolves.toBeUndefined()
			expect(mockCore.insert).not.toHaveBeenCalled()
			expect(mockCore.execute).not.toHaveBeenCalled()
		})
	})

	describe('lease', () => {
		afterEach(() => jest.useRealTimers())

		it('starts as follower and becomes leader once the lease is acquired', async () => {
			const service = makeService()
			expect(service.role).toBe(ReplicationTypes.Role.follower)
			expect(service.isLeader()).toBe(false)
			expect(() => service.assertLocalLeader()).toThrow(ReplicationTypes.NotLeaderError)

			await service.tick()

			expect(service.role).toBe(ReplicationTypes.Role.leader)
			expect(service.epoch).toBe(1)
			expect(mockInsertChain.values).toHaveBeenCalledWith(expect.objectContaining({ id: 'node-a', internalUrl: 'http://node-a:10420' }))
			expect(() => service.assertLocalLeader()).not.toThrow()
		})

		it('stays follower when another node holds the lease', async () => {
			mockCore.execute.mockResolvedValue({ rows: [] })
			const service = makeService()

			await service.tick()

			expect(service.role).toBe(ReplicationTypes.Role.follower)
		})

		it('keeps the epoch on renewal and fires no second transition', async () => {
			const service = makeService()
			const listener = jest.fn()
			service.onRoleChange(listener)

			await service.tick()
			await service.tick()

			expect(service.epoch).toBe(1)
			expect(listener).toHaveBeenCalledTimes(1)
			expect(listener).toHaveBeenCalledWith({ role: ReplicationTypes.Role.leader, previous: ReplicationTypes.Role.follower, epoch: 1 })
		})

		it('reports a takeover epoch from the database', async () => {
			mockCore.execute.mockResolvedValue({ rows: [{ holder_node_id: 'node-a', epoch: '7' }] })
			const service = makeService()

			await service.tick()

			expect(service.epoch).toBe(7)
		})

		it('fences itself before the lease can expire when renewals keep failing', async () => {
			const service = makeService({ leaseTtlSeconds: 15 })
			const listener = jest.fn()
			await service.tick()
			service.onRoleChange(listener)

			mockCore.execute.mockRejectedValue(new Error('connection refused'))
			// margin = max(2s, 3s) = 3s, so trusted until 1_000 + 15_000 - 3_000 = 13_000
			clock = 12_999
			await service.tick()
			expect(service.isLeader()).toBe(true)

			clock = 13_000
			await service.tick()
			expect(service.isLeader()).toBe(false)
			expect(service.role).toBe(ReplicationTypes.Role.follower)
			expect(listener).toHaveBeenCalledWith(expect.objectContaining({ role: ReplicationTypes.Role.follower }))
			expect(() => service.assertLocalLeader()).toThrow(ReplicationTypes.NotLeaderError)
		})

		it('drops to follower on read even when no tick ran', async () => {
			const service = makeService()
			await service.tick()

			clock = 1_000 + 15_000
			expect(service.isLeader()).toBe(false)
		})

		it('uses a margin of at least two seconds', async () => {
			const service = makeService({ leaseTtlSeconds: 5 })
			await service.tick()

			clock = 1_000 + 2_999
			expect(service.isLeader()).toBe(true)
			clock = 1_000 + 3_000
			expect(service.isLeader()).toBe(false)
		})

		it('survives a failed tick and keeps renewing on the timer', async () => {
			jest.useFakeTimers()
			const service = makeService({ leaseTtlSeconds: 15 })
			mockCore.execute.mockRejectedValueOnce(new Error('boom'))

			await service.onApplicationBootstrap()
			expect(service.isLeader()).toBe(false)

			await jest.advanceTimersByTimeAsync(5_000)
			expect(service.role).toBe(ReplicationTypes.Role.leader)

			service.onModuleDestroy()
			const calls = mockCore.execute.mock.calls.length
			await jest.advanceTimersByTimeAsync(30_000)
			expect(mockCore.execute.mock.calls.length).toBe(calls)
		})

		it('lets a listener unsubscribe', async () => {
			const service = makeService()
			const listener = jest.fn()
			const unsubscribe = service.onRoleChange(listener)
			unsubscribe()

			await service.tick()

			expect(listener).not.toHaveBeenCalled()
		})
	})

	describe('draining', () => {
		it('stops reporting leader (and refuses local writes) once the renewal says draining, role stays leader', async () => {
			mockCore.execute.mockResolvedValue({ rows: [{ holder_node_id: 'node-a', epoch: '1', draining: true }] })
			const service = makeService()

			await service.tick()

			expect(service.role).toBe(ReplicationTypes.Role.leader)
			expect(service.isDraining).toBe(true)
			expect(service.isLeader()).toBe(false)
			expect(() => service.assertLocalLeader()).toThrow(ReplicationTypes.NotLeaderError)
		})

		it('begins a drain only as leader, and fences itself immediately', async () => {
			const service = makeService()
			await expect(service.beginDrain()).resolves.toBe(false)

			await service.tick()
			mockCore.execute.mockResolvedValue({ rows: [{ epoch: '1' }] })
			await expect(service.beginDrain()).resolves.toBe(true)
			expect(service.isLeader()).toBe(false)

			// A renewal that raced the start and still says "not draining" does not reopen it.
			mockCore.execute.mockResolvedValue({ rows: [{ holder_node_id: 'node-a', epoch: '1', draining: false }] })
			await service.tick()
			expect(service.isLeader()).toBe(false)
		})

		it('notifies drain listeners when a drain begins, not when it is refused', async () => {
			const service = makeService()
			const listener = jest.fn()
			service.onDrainStart(listener)
			await service.beginDrain()
			expect(listener).not.toHaveBeenCalled()

			await service.tick()
			mockCore.execute.mockResolvedValue({ rows: [{ epoch: '1' }] })
			await service.beginDrain()

			expect(listener).toHaveBeenCalledTimes(1)
		})

		it('does not begin a drain when the update matches no row', async () => {
			const service = makeService()
			await service.tick()
			mockCore.execute.mockResolvedValue({ rows: [] })

			await expect(service.beginDrain()).resolves.toBe(false)
			expect(service.isDraining).toBe(false)
		})

		it('drops to follower right away on relinquish and fires the listeners', async () => {
			const service = makeService()
			await service.tick()
			const listener = jest.fn()
			service.onRoleChange(listener)

			service.relinquish()

			expect(service.role).toBe(ReplicationTypes.Role.follower)
			expect(listener).toHaveBeenCalledWith(expect.objectContaining({ role: ReplicationTypes.Role.follower }))
		})
	})

	describe('assertLeaderInTransaction', () => {
		it('throws when no row says this node holds the lease', async () => {
			const tx = { execute: jest.fn().mockResolvedValue({ rows: [] }) }
			await expect(makeService().assertLeaderInTransaction(tx as never)).rejects.toThrow(ReplicationTypes.NotLeaderError)
		})

		it('passes when the lease row is held', async () => {
			const tx = { execute: jest.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] }) }
			await expect(makeService().assertLeaderInTransaction(tx as never)).resolves.toBeUndefined()
		})
	})
})

describe('DB', () => {
	let testDb: TestDatabase
	const provider = () => ({ core: testDb.db }) as unknown as DbProvider
	const node = (nodeId: string, overrides: Partial<ReplicationTypes.Config> = {}) =>
		new ReplicationRoleService(makeConfig({ nodeId, internalUrl: `http://${nodeId}:10420`, ...overrides }), provider())

	beforeAll(async () => {
		testDb = await TestDatabase.connect()
	})

	afterAll(async () => {
		await testDb.close()
	})

	beforeEach(async () => {
		await testDb.truncate()
	})

	const expireLease = () => testDb.db.execute(sql`UPDATE storage_leader SET expires_at = now() - interval '1 second'`)

	it('registers the node and lets exactly one of two nodes lead', async () => {
		const a = node('node-a')
		const b = node('node-b')

		await a.tick()
		await b.tick()

		expect(a.role).toBe(ReplicationTypes.Role.leader)
		expect(b.role).toBe(ReplicationTypes.Role.follower)
		expect(a.epoch).toBe(1)
		const nodes = await testDb.db.select().from(coreSchema.storageNode)
		expect(nodes.map((row) => row.id).sort()).toEqual(['node-a', 'node-b'])
	})

	it('lets two processes of the same node renew concurrently without moving the epoch', async () => {
		const first = node('node-a')
		const second = node('node-a')

		await Promise.all([first.tick(), second.tick()])
		await Promise.all([first.tick(), second.tick(), first.tick()])

		expect(first.role).toBe(ReplicationTypes.Role.leader)
		expect(second.role).toBe(ReplicationTypes.Role.leader)
		expect(first.epoch).toBe(1)
		expect(second.epoch).toBe(1)
	})

	it('does not move the lease while it is valid, then lets the other node take over with epoch + 1', async () => {
		const a = node('node-a')
		const b = node('node-b')
		await a.tick()

		await b.tick()
		expect(b.isLeader()).toBe(false)

		await expireLease()
		await b.tick()

		expect(b.role).toBe(ReplicationTypes.Role.leader)
		expect(b.epoch).toBe(2)
		const [leader] = await testDb.db.select().from(coreSchema.storageLeader)
		expect(leader).toEqual(expect.objectContaining({ holderNodeId: 'node-b', epoch: 2, draining: false }))
	})

	it('clears draining on a takeover but keeps it on the holder\'s own renewal', async () => {
		const a = node('node-a')
		const b = node('node-b')
		await a.tick()
		await testDb.db.execute(sql`UPDATE storage_leader SET draining = true, draining_since = now()`)

		await a.tick()
		expect((await testDb.db.select().from(coreSchema.storageLeader))[0].draining).toBe(true)

		await expireLease()
		await b.tick()
		expect((await testDb.db.select().from(coreSchema.storageLeader))[0].draining).toBe(false)
	})

	it('fences a commit: passes for the holder, throws for the other node and after expiry', async () => {
		const a = node('node-a')
		const b = node('node-b')
		await a.tick()

		await testDb.db.transaction(async (tx) => {
			await expect(a.assertLeaderInTransaction(tx)).resolves.toBeUndefined()
		})
		await testDb.db.transaction(async (tx) => {
			await expect(b.assertLeaderInTransaction(tx)).rejects.toThrow(ReplicationTypes.NotLeaderError)
		})

		await expireLease()
		await testDb.db.transaction(async (tx) => {
			await expect(a.assertLeaderInTransaction(tx)).rejects.toThrow(ReplicationTypes.NotLeaderError)
		})
	})

	it('makes a takeover wait for a transaction holding the fence', async () => {
		const a = node('node-a')
		await a.tick()

		let release!: () => void
		const hold = new Promise<void>((resolve) => { release = resolve })
		let entered!: () => void
		const inside = new Promise<void>((resolve) => { entered = resolve })

		const holder = testDb.db.transaction(async (tx) => {
			await a.assertLeaderInTransaction(tx)
			entered()
			await hold
		})
		await inside

		// A second connection from the same pool tries to move the lease: it needs a row lock
		// that `FOR SHARE` conflicts with.
		let takenOver = false
		const takeover = testDb.db
			.execute(sql`UPDATE storage_leader SET holder_node_id = 'node-b', epoch = epoch + 1`)
			.then(() => { takenOver = true })

		await new Promise((resolve) => setTimeout(resolve, 300))
		expect(takenOver).toBe(false)

		release()
		await holder
		await takeover
		expect(takenOver).toBe(true)
	})

	describe('handover', () => {
		const leaderRow = async () => (await testDb.db.select().from(coreSchema.storageLeader))[0]

		it('refuses the fence on the draining leader and on a draining row, for every node', async () => {
			const a = node('node-a')
			await a.tick()

			await expect(a.beginDrain()).resolves.toBe(true)

			expect(a.isLeader()).toBe(false)
			expect((await leaderRow()).drainingSince).toBeInstanceOf(Date)
			await testDb.db.transaction(async (tx) => {
				await expect(a.assertLeaderInTransaction(tx)).rejects.toThrow(ReplicationTypes.NotLeaderError)
			})
			// The s3 process of the same node learns it from its own renewal.
			const sibling = node('node-a')
			await sibling.tick()
			expect(sibling.role).toBe(ReplicationTypes.Role.leader)
			expect(sibling.isLeader()).toBe(false)
		})

		it('keeps renewing the lease during the drain without ending it', async () => {
			const a = node('node-a')
			await a.tick()
			await a.beginDrain()

			await a.tick()
			await a.tick()

			expect(await leaderRow()).toEqual(expect.objectContaining({ holderNodeId: 'node-a', draining: true, epoch: 1 }))
		})

		it('clears a stale draining row on the holder\'s first renewal after a restart', async () => {
			await testDb.db.insert(coreSchema.storageLeader).values({
				id: 1, holderNodeId: 'node-a', expiresAt: new Date(Date.now() + 60_000), epoch: 3, draining: true, drainingSince: new Date(Date.now() - 3600_000),
			})
			const restarted = node('node-a')

			await restarted.tick()

			expect(restarted.role).toBe(ReplicationTypes.Role.leader)
			expect(restarted.isLeader()).toBe(true)
			expect(await leaderRow()).toEqual(expect.objectContaining({ draining: false, drainingSince: null, epoch: 3 }))
		})

		it('treats a draining row without a start time as stale too', async () => {
			await testDb.db.insert(coreSchema.storageLeader).values({
				id: 1, holderNodeId: 'node-a', expiresAt: new Date(Date.now() + 60_000), epoch: 1, draining: true,
			})
			const restarted = node('node-a')

			await restarted.tick()

			expect(restarted.isLeader()).toBe(true)
			expect((await leaderRow()).draining).toBe(false)
		})

		it('lets the lease expire as before when a draining leader crashes: the other node takes it over', async () => {
			const a = node('node-a')
			const b = node('node-b')
			await a.tick()
			await a.beginDrain()
			await expireLease()

			await b.tick()

			expect(b.isLeader()).toBe(true)
			expect(await leaderRow()).toEqual(expect.objectContaining({ holderNodeId: 'node-b', draining: false, drainingSince: null, epoch: 2 }))
		})
	})
})
