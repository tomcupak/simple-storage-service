import { Logger } from '@nestjs/common'
import { sql } from 'drizzle-orm'
import * as path from 'path'
import { Client } from 'pg'

import { TestDatabase } from './testing'
import { DrizzleErrorCode, drizzleErrorCode, getDb, isDbUnavailable, isUniqueViolation, migrateDb } from './utils'

/** Shape of what Drizzle throws: the driver's error is kept as `cause`, not re-exposed.
 *  (`Error.cause` only entered the lib in ES2022, and this project targets ES2021.) */
const wrapped = (cause: unknown) => Object.assign(new Error('Failed query'), { cause })

const pgError = (code: string) => Object.assign(new Error('duplicate key value violates unique constraint'), { code })

describe('drizzleErrorCode', () => {
	it('reads the code off a plain driver error', () => {
		expect(drizzleErrorCode(pgError('23505'))).toBe('23505')
	})

	it('reaches the code through the wrapper Drizzle throws', () => {
		expect(drizzleErrorCode(wrapped(pgError('23505')))).toBe('23505')
	})

	it('walks more than one level of wrapping', () => {
		expect(drizzleErrorCode(wrapped(wrapped(pgError('23505'))))).toBe('23505')
	})

	it('gives up rather than looping on a self-referencing cause', () => {
		const looping = Object.assign(new Error('boom'), { cause: null })
		looping.cause = looping

		expect(drizzleErrorCode(looping)).toBeUndefined()
	})

	it('returns undefined for errors that carry no code', () => {
		expect(drizzleErrorCode(new Error('plain'))).toBeUndefined()
		expect(drizzleErrorCode(undefined)).toBeUndefined()
		expect(drizzleErrorCode('not an object')).toBeUndefined()
	})
})

describe('isUniqueViolation', () => {
	it('recognises a wrapped unique constraint violation', () => {
		expect(isUniqueViolation(wrapped(pgError(DrizzleErrorCode.UNIQUE_CONSTRAINT_VIOLATION)))).toBe(true)
	})

	it('does not treat another postgres error as one', () => {
		// 23503 is a foreign key violation - a different failure with a different answer.
		expect(isUniqueViolation(wrapped(pgError('23503')))).toBe(false)
	})
})

describe('isDbUnavailable', () => {
	it.each(['25006', '57P01', '57P02', '57P03', '08000', '08006', '08P01'])('treats postgres code %s as unavailable', (code) => {
		expect(isDbUnavailable(pgError(code))).toBe(true)
	})

	it('reaches the code through the Drizzle wrapper', () => {
		expect(isDbUnavailable(wrapped(pgError('25006')))).toBe(true)
	})

	it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'])('treats network error %s as unavailable', (code) => {
		expect(isDbUnavailable(wrapped(pgError(code)))).toBe(true)
	})

	it.each([
		'Connection terminated unexpectedly',
		'Connection terminated',
		'timeout exceeded when trying to connect',
	])('treats the pg message "%s" as unavailable', (message) => {
		expect(isDbUnavailable(new Error(message))).toBe(true)
		expect(isDbUnavailable(wrapped(new Error(message)))).toBe(true)
	})

	it('does not treat ordinary failures as unavailable', () => {
		expect(isDbUnavailable(pgError('23505'))).toBe(false)
		expect(isDbUnavailable(wrapped(pgError('23503')))).toBe(false)
		expect(isDbUnavailable(new Error('plain'))).toBe(false)
		expect(isDbUnavailable(undefined)).toBe(false)
		expect(isDbUnavailable('ECONNREFUSED')).toBe(false)
	})

	it('gives up rather than looping on a self-referencing cause', () => {
		const looping = Object.assign(new Error('boom'), { cause: null })
		looping.cause = looping

		expect(isDbUnavailable(looping)).toBe(false)
	})
})

describe('DB', () => {
	const credentials = {
		host: process.env.TEST_POSTGRES_HOST || process.env.POSTGRES_HOST || 'localhost',
		port: Number(process.env.TEST_POSTGRES_PORT || process.env.POSTGRES_PORT || 10400),
		user: process.env.TEST_POSTGRES_USER || process.env.POSTGRES_USER || 'postgres',
		password: process.env.TEST_POSTGRES_PASSWORD || process.env.POSTGRES_PASSWORD || 'postgres',
		database: process.env.TEST_POSTGRES_DB || 'core_test',
	}
	let testDb: TestDatabase

	beforeAll(async () => {
		testDb = await TestDatabase.connect()
	})

	afterAll(async () => {
		await testDb.close()
	})

	it('keeps working after the server kills the pool\'s idle connections', async () => {
		const db = await getDb({ credentials: { ...credentials, pool: 2 }, schema: {} })
		const pool = (db as unknown as { $client: { end(): Promise<void> } }).$client

		try {
			// Open both connections at once and learn their backend pids, so only this pool's
			// connections are killed - not the ones other suites in this worker hold.
			const opened = await Promise.all([1, 2].map(() =>
				db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid, pg_sleep(0.1)`)))
			const pids = opened.map((result) => result.rows[0].pid)

			const admin = new Client(credentials)
			await admin.connect()
			try {
				await admin.query('SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid', [pids])
			} finally {
				await admin.end()
			}
			await new Promise((resolve) => setTimeout(resolve, 300))

			const result = await db.execute<{ one: number }>(sql`SELECT 1 AS one`)
			expect(result.rows[0].one).toBe(1)
		} finally {
			await pool.end()
		}
	})

	it('lets two instances migrate at the same time', async () => {
		const run = () => migrateDb({
			logger: new Logger('test'),
			dbCredentials: credentials,
			dbMigrationsPath: path.resolve(__dirname, 'core/migrations'),
		})

		await expect(Promise.all([run(), run()])).resolves.toBeDefined()
	})
})
