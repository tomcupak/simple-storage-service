import { DynamicModule, Module } from '@nestjs/common'
import { ReplicationAuthService, ReplicationTypes } from '@storage/domains/replication'
import { StorageConfig, StorageModule } from '@storage/domains/storage'

import { ReplicationInternalController } from './replication.internal.controller'
import { ReplicationInternalGuard } from './replication.internal.guard'

/** The whole second application, deliberately small: the blob endpoint, the signature check and
 *  the blob store. No database, no JWT guard, no audit, no rate limit, no Swagger - it listens
 *  on its own port (`REPLICATION_PORT`) and is meant to be reachable only by the other nodes. */
@Module({})
export class ReplicationInternalModule {
	static forRoot({ storage, replication }: { storage: StorageConfig, replication: ReplicationTypes.Config }): DynamicModule {
		return {
			module: ReplicationInternalModule,
			imports: [StorageModule.forRoot(storage)],
			controllers: [ReplicationInternalController],
			providers: [
				ReplicationInternalGuard,
				{ provide: ReplicationAuthService, useFactory: () => new ReplicationAuthService(replication.secret) },
			],
		}
	}
}
