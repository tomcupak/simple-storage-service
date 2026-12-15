import { coreSchema, DbProvider } from '@storage/database'
import { TestDatabase, TestSeed } from '@storage/database/testing'
import { sql } from 'drizzle-orm'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'

import { StorageService } from '../storage/storage.service'
import { ReplicationStatusService } from './replication.status.service'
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

describe('ReplicationStatusService', () => {
	it('answers disabled without touching the database', async () => {
		const mockDb = { core: { execute: jest.fn() } }
		const service = new ReplicationStatusService(ReplicationTypes.DISABLED_CONFIG, mockDb as unknown as DbProvider, {} as StorageService)

		await expect(service.status()).resolves.toEqual({ enabled: false, thisNodeId: '', leader: null, nodes: [] })
		expect(mockDb.core.execute).not.toHaveBeenCalled()
	})

	it('lists missing blobs in batches and flags truncation', async () => {
		const row = (n: number) => ({
			kind: 'version', sort_key: String(n).padStart(4, '0'), storage_path: `p/${n}`, bucket: 'b', key: `k${n}`,
			version_id: 'null', size: '5', created_at: '2026-01-01T00:00:00Z',
		})
		const execute = jest.fn()
			.mockResolvedValueOnce({ rows: [row(1), row(2), row(3)] })
			.mockResolvedValueOnce({ rows: [] })
			.mockResolvedValueOnce({ rows: [] })
		const exists = jest.fn((p: string) => Promise.resolve(p === 'p/2'))
		const service = new ReplicationStatusService(makeConfig(), { core: { execute } } as unknown as DbProvider, { exists } as unknown as StorageService)

		const result = await service.checkMissingBlobs({ limit: 1 })

		expect(result).toEqual(expect.objectContaining({ truncated: true, checked: 3 }))
		expect(result.items).toEqual([expect.objectContaining({ key: 'k1', size: 5 })])

		execute.mockReset()
			.mockResolvedValueOnce({ rows: [row(1), row(2)] })
			.mockResolvedValueOnce({ rows: [] })
			.mockResolvedValueOnce({ rows: [] })
		const all = await service.checkMissingBlobs({ limit: 5 })
		expect(all).toEqual(expect.objectContaining({ truncated: false, checked: 2 }))
		expect(all.items).toHaveLength(1)
	})
})

describe('DB', () => {
	let testDb: TestDatabase
	let seed: TestSeed
	let dataPath: string
	let storage: StorageService
	const provider = () => ({ core: testDb.db }) as unknown as DbProvider

	beforeAll(async () => {
		testDb = await TestDatabase.connect()
		seed = new TestSeed(testDb.db)
	})

	afterAll(async () => {
		await testDb.close()
	})

	beforeEach(async () => {
		await testDb.truncate()
		dataPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'status-test-'))
		storage = new StorageService({ dataPath, encryption: { enabled: false, masterKey: '' } })
	})

	afterEach(async () => {
		await fs.promises.rm(dataPath, { recursive: true, force: true })
	})

	const service = () => new ReplicationStatusService(makeConfig(), provider(), storage)

	it('reports leader, nodes and who is alive by the database clock', async () => {
		await seed.storageNode({ id: 'node-a' })
		await seed.storageNode({ id: 'node-b', missingBlobs: 3, oldestMissingAt: new Date(), lastReconcileAt: new Date() })
		await seed.storageNode({ id: 'node-c' })
		await testDb.db.execute(sql`UPDATE storage_node SET heartbeat_at = now() - interval '46 seconds' WHERE id = 'node-c'`)
		await seed.storageLeader({ holderNodeId: 'node-b', epoch: 4, draining: true })

		const status = await service().status()

		expect(status).toEqual(expect.objectContaining({
			enabled: true,
			thisNodeId: 'node-a',
			leader: expect.objectContaining({ nodeId: 'node-b', epoch: 4, draining: true }),
		}))
		expect(status.nodes.map((n) => [n.id, n.alive, n.isLeader, n.isThisNode])).toEqual([
			['node-a', true, false, true],
			['node-b', true, true, false],
			['node-c', false, false, false],
		])
		expect(status.nodes[1]).toEqual(expect.objectContaining({ missingBlobs: 3 }))
		expect(status.nodes[1].lastReconcileAt).toBeInstanceOf(Date)
	})

	it('has no leader before the first election', async () => {
		await seed.storageNode({ id: 'node-a' })
		await expect(service().status()).resolves.toEqual(expect.objectContaining({ leader: null }))
	})

	it('finds referenced blobs that are not on this disk', async () => {
		const user = await seed.user()
		const bucket = await seed.bucket({ ownerUserGuid: user.guid, name: 'photos' })

		const present = await storage.write(Readable.from([Buffer.from('hello')]))
		await seed.object({ bucketGuid: bucket.guid, key: 'here.txt', storagePath: present.storagePath, size: 5 })
		await seed.object({ bucketGuid: bucket.guid, key: 'gone.txt', storagePath: 'ab/cd/abcd0000-0000-0000-0000-000000000000', size: 7 })
		await seed.object({ bucketGuid: bucket.guid, key: 'marker', storagePath: null, isDeleteMarker: true })

		const [upload] = await testDb.db.insert(coreSchema.multipartUpload)
			.values({ uploadId: 'up-1', bucketGuid: bucket.guid, key: 'big.bin' })
			.returning()
		await testDb.db.insert(coreSchema.multipartPart)
			.values({ uploadGuid: upload.guid, partNumber: 1, size: 9, etag: 'e', storagePath: 'not-a-valid-path' })

		const result = await service().checkMissingBlobs({ limit: 10 })

		expect(result).toEqual(expect.objectContaining({ checked: 3, truncated: false }))
		expect(result.items.map((i) => [i.bucket, i.key, i.versionId, i.isMultipartPart, i.size])).toEqual([
			['photos', 'gone.txt', 'null', false, 7],
			['photos', 'big.bin', 'up-1', true, 9],
		])

		const limited = await service().checkMissingBlobs({ limit: 1 })
		expect(limited.items).toHaveLength(1)
		expect(limited.truncated).toBe(true)
	})
})
