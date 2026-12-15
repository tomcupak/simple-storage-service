import { Module } from '@nestjs/common'

import { ReplicationControllerV1 } from './replication.controller.v1'

/** `ReplicationStatusService` comes from the global `ReplicationModule.forRoot(...)` in `AppModule`. */
@Module({
	controllers: [ReplicationControllerV1],
})
export class ApiReplicationModule {}
