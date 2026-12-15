import { DbProvider, DbTypes } from '@storage/database'
import { ReplicationRoleService, ReplicationTypes } from '@storage/domains/replication'
import { StorageService } from '@storage/domains/storage'

import { HealthService } from './health.service'
import { HealthTypes } from './health.types'

const mockDb = { health: jest.fn() }
const mockStorage = { assertWritable: jest.fn() }
const mockReplication = {
	role: ReplicationTypes.Role.disabled,
	draining: false,
	get isDraining() { return this.draining },
	isLeader() { return this.role !== ReplicationTypes.Role.follower && !this.draining },
}

const makeService = () => new HealthService(mockDb as unknown as DbProvider, mockStorage as unknown as StorageService, mockReplication as unknown as ReplicationRoleService)

describe('HealthService', () => {
	beforeEach(() => {
		jest.clearAllMocks()
		mockDb.health.mockResolvedValue(DbTypes.Health.ok)
		mockStorage.assertWritable.mockResolvedValue(undefined)
		mockReplication.role = ReplicationTypes.Role.disabled
		mockReplication.draining = false
	})

	it('is ready when the database is writable and the blob directory is writable', async () => {
		await expect(makeService().ready()).resolves.toEqual({
			status: HealthTypes.Status.ok, database: HealthTypes.Status.ok, storage: HealthTypes.Status.ok,
			role: ReplicationTypes.Role.disabled,
		})
	})

	it('is ready on the leader and reports the role', async () => {
		mockReplication.role = ReplicationTypes.Role.leader
		await expect(makeService().ready()).resolves.toEqual(expect.objectContaining({
			status: HealthTypes.Status.ok, role: ReplicationTypes.Role.leader,
		}))
	})

	it('is ready on a follower: readiness is about health, not about the role', async () => {
		mockReplication.role = ReplicationTypes.Role.follower
		await expect(makeService().ready()).resolves.toEqual(expect.objectContaining({
			status: HealthTypes.Status.ok, role: ReplicationTypes.Role.follower,
		}))
	})

	it('is ready on a leader that is handing over (draining)', async () => {
		mockReplication.role = ReplicationTypes.Role.leader
		mockReplication.draining = true
		await expect(makeService().ready()).resolves.toEqual(expect.objectContaining({ status: HealthTypes.Status.ok }))
	})

	it.each([
		['replication is off', ReplicationTypes.Role.disabled, false, true],
		['the node leads', ReplicationTypes.Role.leader, false, true],
		['the node is a follower', ReplicationTypes.Role.follower, false, false],
		['the leader is draining', ReplicationTypes.Role.leader, true, false],
	])('answers the leader probe when %s', (_name, role, draining, leading) => {
		mockReplication.role = role
		mockReplication.draining = draining
		expect(makeService().leader()).toEqual({ leading, body: { role, draining } })
	})

	it('is not ready on a read-only database and says so', async () => {
		mockDb.health.mockResolvedValue(DbTypes.Health.readOnly)

		await expect(makeService().ready()).resolves.toEqual(expect.objectContaining({
			status: HealthTypes.Status.failing, database: HealthTypes.Status.readOnly,
		}))
	})

	it('is not ready when the database is failing', async () => {
		mockDb.health.mockResolvedValue(DbTypes.Health.failing)

		await expect(makeService().ready()).resolves.toEqual(expect.objectContaining({
			status: HealthTypes.Status.failing, database: HealthTypes.Status.failing,
		}))
	})

	it('is not ready when the blob directory is not writable', async () => {
		mockStorage.assertWritable.mockRejectedValue(new Error('EROFS'))

		await expect(makeService().ready()).resolves.toEqual(expect.objectContaining({
			status: HealthTypes.Status.failing, storage: HealthTypes.Status.failing,
		}))
	})

	it('is always live', () => {
		expect(makeService().live()).toEqual({ status: HealthTypes.Status.ok })
	})
})
