import { DynamicModule, Module } from '@nestjs/common'
import { DbProvider } from '@storage/database'

import { StorageService } from '../storage/storage.service'
import { ReplicationAuthService } from './replication.auth.service'
import { ReplicationFollowerService } from './replication.follower.service'
import { ReplicationHandoverService } from './replication.handover.service'
import { ReplicationKubernetesLabelService } from './replication.kubernetes-label.service'
import { ReplicationPeerFetchService } from './replication.peer-fetch.service'
import { ReplicationRoleService } from './replication.role.service'
import { ReplicationStatusService } from './replication.status.service'
import { ReplicationTransferService } from './replication.transfer.service'
import { ReplicationTypes } from './replication.types'

/** Global, like `StorageModule`: `ObjectsService` and both health services need the role, and
 *  every app registers this module exactly once.
 *
 *  `follower` adds the services only `apps/api` runs: the blob pull, the handover and the
 *  Kubernetes pod label. */
@Module({})
export class ReplicationModule {
	static forRoot({ replication, follower = false }: { replication: ReplicationTypes.Config, follower?: boolean }): DynamicModule {
		return {
			module: ReplicationModule,
			providers: [
				{
					provide: ReplicationRoleService,
					inject: [DbProvider],
					useFactory: (db: DbProvider) => new ReplicationRoleService(replication, db),
				},
				{
					provide: ReplicationAuthService,
					useFactory: () => new ReplicationAuthService(replication.secret),
				},
				{
					provide: ReplicationTransferService,
					inject: [ReplicationAuthService, StorageService],
					useFactory: (auth: ReplicationAuthService, storage: StorageService) => new ReplicationTransferService(auth, storage),
				},
				{
					provide: ReplicationPeerFetchService,
					inject: [DbProvider, ReplicationTransferService],
					useFactory: (db: DbProvider, transfer: ReplicationTransferService) => new ReplicationPeerFetchService(replication, db, transfer),
				},
				{
					provide: ReplicationStatusService,
					inject: [DbProvider, StorageService],
					useFactory: (db: DbProvider, storage: StorageService) => new ReplicationStatusService(replication, db, storage),
				},
				...(follower
					? [{
						provide: ReplicationFollowerService,
						inject: [DbProvider, ReplicationRoleService, StorageService, ReplicationTransferService],
						useFactory: (db: DbProvider, role: ReplicationRoleService, storage: StorageService, transfer: ReplicationTransferService) =>
							new ReplicationFollowerService(replication, db, role, storage, transfer),
					}, {
						// Hands the lease over when the leader shuts down; like the follower, api only.
						provide: ReplicationHandoverService,
						inject: [DbProvider, ReplicationRoleService],
						useFactory: (db: DbProvider, role: ReplicationRoleService) => new ReplicationHandoverService(replication, db, role),
					}, {
						// Mirrors the role onto the pod label a Service selects on; api only, off by default.
						provide: ReplicationKubernetesLabelService,
						inject: [ReplicationRoleService],
						useFactory: (role: ReplicationRoleService) => new ReplicationKubernetesLabelService(replication, role),
					}]
					: []),
			],
			exports: [
				ReplicationRoleService,
				ReplicationAuthService,
				ReplicationTransferService,
				ReplicationPeerFetchService,
				ReplicationStatusService,
				...(follower ? [ReplicationFollowerService] : []),
			],
			global: true,
		}
	}
}
