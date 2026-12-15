import { Logger } from '@nestjs/common'
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import * as path from 'path'
import { Client, Pool } from 'pg'

export type DrizzleCredentials = {
	host: string
	port?: number
	user?: string
	password?: string
	database: string
	pool?: number
	/** Seconds a pooled connection may live before it is retired and replaced. Behind one
	 *  endpoint that follows the primary, this is what drops connections to a demoted server. */
	maxLifetimeSeconds?: number
	/** Milliseconds an idle pooled connection is kept before it is closed. */
	idleTimeoutMillis?: number
}

/** Fixed key of the advisory lock that serialises schema migrations across instances. */
export const MIGRATION_ADVISORY_LOCK_ID = 7_283_461_920_115n

const DEFAULT_MAX_LIFETIME_SECONDS = 60
const DEFAULT_IDLE_TIMEOUT_MILLIS = 30_000

export async function getDb<Schema extends Record<string, unknown>>({ credentials, schema }: { credentials: DrizzleCredentials; schema: Schema }) {
	const postgresClient = new Pool({
		host: credentials.host,
		port: credentials.port,
		user: credentials.user,
		password: credentials.password,
		database: credentials.database,
		max: credentials.pool || 4,
		maxLifetimeSeconds: credentials.maxLifetimeSeconds ?? DEFAULT_MAX_LIFETIME_SECONDS,
		idleTimeoutMillis: credentials.idleTimeoutMillis ?? DEFAULT_IDLE_TIMEOUT_MILLIS,
	})

	// An idle client whose connection dies (restart, failover, pg_terminate_backend) is reported
	// here; the pool has already discarded it, and an unhandled 'error' event would kill the process.
	const logger = new Logger('DB')
	postgresClient.on('error', (err) => {
		logger.warn(`Idle database connection lost: ${err.message}`)
	})

	// Fail fast at startup when the database is unreachable; the query returns its client to the pool.
	await postgresClient.query('SELECT 1')

	return drizzle(postgresClient, { schema }) as NodePgDatabase<Schema>
}

/** Runs the migrations while holding a session-level advisory lock, so several instances
 *  starting at once migrate one after another; the later ones find nothing left to apply. */
export async function migrateDb({ logger, dbCredentials, dbMigrationsPath } : {
	logger: Logger
	dbCredentials: DrizzleCredentials
	dbMigrationsPath: string
}) {
	const postgresClient = new Client({
		host: dbCredentials.host,
		port: dbCredentials.port,
		user: dbCredentials.user,
		password: dbCredentials.password,
		database: dbCredentials.database,
	})
	logger.log('[DB] migrating')
	await postgresClient.connect()
	
	try {
		await postgresClient.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_ID.toString()])
		const migrationsFolder = path.isAbsolute(dbMigrationsPath)
			? dbMigrationsPath
			: path.resolve(__dirname, dbMigrationsPath)
		await migrate(drizzle(postgresClient), { migrationsFolder })
		logger.log('[DB] migration done')
	} finally {
		try {
			await postgresClient.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID.toString()])
		} catch {
			// The lock dies with the session anyway; end() below closes it.
		}
		await postgresClient.end()
	}
}

export function boolEnv(key: string): boolean {
	const v = process.env[key]
	return v === 'yes' || v === 'true' || v === '1'
}

export const DrizzleErrorCode = {
	UNIQUE_CONSTRAINT_VIOLATION: '23505',
}

/** Postgres error code behind a failed query.
 *
 *  Drizzle wraps query failures in a `DrizzleQueryError` and keeps the driver's error as
 *  `cause`, so the `code` is one level down - reading it off the thrown error alone silently
 *  turns every constraint violation into a 500. */
export function drizzleErrorCode(err: unknown): string | undefined {
	for (let current: unknown = err, depth = 0; current && depth < 5; depth += 1) {
		if (typeof current !== 'object') return undefined

		const code = (current as { code?: unknown }).code
		if (typeof code === 'string') return code

		current = (current as { cause?: unknown }).cause
	}

	return undefined
}

export function isUniqueViolation(err: unknown): boolean {
	return drizzleErrorCode(err) === DrizzleErrorCode.UNIQUE_CONSTRAINT_VIOLATION
}

const UNAVAILABLE_PG_CODES = new Set(['25006', '57P01', '57P02', '57P03'])
const UNAVAILABLE_NET_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'])
const UNAVAILABLE_MESSAGES = ['Connection terminated', 'timeout exceeded when trying to connect']

/** True when the failure means the database could not serve the query right now - a failover,
 *  a restart, a demoted primary or a dead connection - and a retry may well succeed.
 *
 *  The cause chain is walked because Drizzle wraps the driver's error. */
export function isDbUnavailable(err: unknown): boolean {
	for (let current: unknown = err, depth = 0; current && depth < 5; depth += 1) {
		if (typeof current !== 'object') return false

		const { code, message, cause } = current as { code?: unknown, message?: unknown, cause?: unknown }
		if (typeof code === 'string') {
			if (UNAVAILABLE_PG_CODES.has(code) || code.startsWith('08') || UNAVAILABLE_NET_CODES.has(code)) return true
		}
		if (typeof message === 'string' && UNAVAILABLE_MESSAGES.some((m) => message.includes(m))) return true

		current = cause
	}

	return false
}
