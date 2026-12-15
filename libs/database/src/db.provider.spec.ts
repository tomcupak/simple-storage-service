import { DbProvider } from './db.provider'
import { DbTypes } from './db.types'
import { TestDatabase } from './testing'

const mockExecute = jest.fn()
const makeProvider = () => new DbProvider({}) as DbProvider & { core: { execute: jest.Mock } }

describe('DbProvider.health', () => {
	beforeEach(() => {
		jest.clearAllMocks()
	})

	it('reports ok on a writable primary', async () => {
		const provider = makeProvider()
		provider.core = { execute: mockExecute } as never
		mockExecute.mockResolvedValue({ rows: [{ read_only: false }] })

		await expect(provider.health()).resolves.toBe(DbTypes.Health.ok)
	})

	it('reports readOnly on a standby or a demoted primary', async () => {
		const provider = makeProvider()
		provider.core = { execute: mockExecute } as never
		mockExecute.mockResolvedValue({ rows: [{ read_only: true }] })

		await expect(provider.health()).resolves.toBe(DbTypes.Health.readOnly)
	})

	it('reports failing instead of throwing when the query fails', async () => {
		const provider = makeProvider()
		provider.core = { execute: mockExecute } as never
		mockExecute.mockRejectedValue(new Error('Connection terminated unexpectedly'))

		await expect(provider.health()).resolves.toBe(DbTypes.Health.failing)
	})
})

describe('DB', () => {
	let testDb: TestDatabase

	beforeAll(async () => {
		testDb = await TestDatabase.connect()
	})

	afterAll(async () => {
		await testDb.close()
	})

	it('reports ok against the writable test database', async () => {
		const provider = new DbProvider({})
		provider.core = testDb.db

		await expect(provider.health()).resolves.toBe(DbTypes.Health.ok)
	})
})
