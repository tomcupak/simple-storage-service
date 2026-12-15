import { Injectable, Logger } from '@nestjs/common'
import { coreSchema, DbTypes, DrizzleCredentials, getDb } from '@storage/database'
import { sql } from 'drizzle-orm'
import { NodePgDatabase } from 'drizzle-orm/node-postgres'

@Injectable()
export class DbProvider {
	private logger = new Logger(DbProvider.name)

	public core!: NodePgDatabase<typeof coreSchema>

	constructor(
		private config: DbProviderConfig,
	) {}

	async onApplicationBootstrap() {
		if (this.config.core) {
			this.core = await getDb({
				credentials: this.config.core,
				schema: coreSchema,
			})
		}
	}

	/** Whether the database can take writes right now. Never throws: a probe wants an answer. */
	async health(): Promise<DbTypes.Health> {
		try {
			const result = await this.core.execute<{ read_only: boolean }>(sql`
				SELECT (pg_is_in_recovery() OR current_setting('transaction_read_only') = 'on') AS read_only
			`)

			return result.rows[0]?.read_only ? DbTypes.Health.readOnly : DbTypes.Health.ok
		} catch (err) {
			this.logger.warn(`Database health check failed: ${err instanceof Error ? err.message : 'unknown error'}`)
			return DbTypes.Health.failing
		}
	}
}

export interface DbProviderConfig {
	core?: DrizzleCredentials
}
