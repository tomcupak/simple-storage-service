import { useCallback, useEffect, useState } from 'react'

import { api, type MissingBlobsResult, type ReplicationStatus } from '../api/client'
import { EmptyState } from '../components/EmptyState'
import { ErrorText } from '../components/ErrorText'
import { useI18n } from '../i18n'
import { formatAge, formatDate, formatSize } from '../lib/format'

const REFRESH_INTERVAL_MS = 5_000

export function ReplicationPage() {
	const { t } = useI18n()
	const [status, setStatus] = useState<ReplicationStatus | null>(null)
	const [error, setError] = useState<unknown>(null)

	const load = useCallback(async () => {
		try {
			setStatus(await api.replicationStatus())
			setError(null)
		} catch (err) {
			setError(err)
		}
	}, [])

	useEffect(() => {
		void load()
		const timer = setInterval(() => void load(), REFRESH_INTERVAL_MS)
		return () => clearInterval(timer)
	}, [load])

	return (
		<>
			<div className="page-header">
				<h1>{t('replication.title')}</h1>
			</div>

			<ErrorText error={error} />

			{status && !status.enabled && <p className="muted">{t('replication.off')}</p>}
			{status?.enabled && <Overview status={status} />}
		</>
	)
}

function Overview({ status }: { status: ReplicationStatus }) {
	const { t } = useI18n()
	const { leader } = status

	return (
		<>
			<div className="card section">
				<h2>{t('replication.leader')}</h2>
				{leader ? (
					<>
						<div>
							<strong>{leader.nodeId}</strong>
							<span className="badge">{t('replication.epoch', { epoch: leader.epoch })}</span>
							{leader.draining && <span className="badge">{t('replication.draining')}</span>}
						</div>
						<p className="muted">{t('replication.leaderLease', { time: formatDate(leader.expiresAt) })}</p>
					</>
				) : <p className="muted">{t('replication.noLeader')}</p>}
			</div>

			<h2>{t('replication.nodes')}</h2>
			<div className="card">
				<table>
					<thead>
						<tr>
							<th>{t('replication.node')}</th>
							<th>{t('replication.state')}</th>
							<th>{t('replication.heartbeat')}</th>
							<th>{t('replication.missing')}</th>
							<th>{t('replication.oldestMissing')}</th>
							<th>{t('replication.lastReconcile')}</th>
						</tr>
					</thead>
					<tbody>
						{status.nodes.map((node) => (
							<tr key={node.id}>
								<td>
									{node.id}
									{node.isLeader && <span className="badge success">{t('replication.badgeLeader')}</span>}
									{node.isThisNode && <span className="badge">{t('replication.badgeThis')}</span>}
									<div className="muted">{node.internalUrl}</div>
								</td>
								<td className={node.alive ? 'success' : 'error'}>{node.alive ? t('replication.alive') : t('replication.dead')}</td>
								<td>{ago(node.heartbeatAt)}</td>
								<td>{node.missingBlobs}</td>
								<td>{node.oldestMissingAt ? ago(node.oldestMissingAt) : '—'}</td>
								<td>{node.lastReconcileAt ? ago(node.lastReconcileAt) : '—'}</td>
							</tr>
						))}
					</tbody>
				</table>
				{status.nodes.length === 0 && <EmptyState icon="🖧" title={t('replication.noNodes')} />}
			</div>
			<p className="muted">{t('replication.refreshing')}</p>

			<MissingBlobsCheck thisNodeId={status.thisNodeId} />
		</>
	)

	function ago(value: string) {
		return t('replication.ago', { age: formatAge(value) })
	}
}

function MissingBlobsCheck({ thisNodeId }: { thisNodeId: string }) {
	const { t } = useI18n()
	const [running, setRunning] = useState(false)
	const [result, setResult] = useState<MissingBlobsResult | null>(null)
	const [error, setError] = useState<unknown>(null)

	const run = async () => {
		setRunning(true)
		setError(null)
		try {
			setResult(await api.checkMissingBlobs())
		} catch (err) {
			setResult(null)
			setError(err)
		} finally {
			setRunning(false)
		}
	}

	return (
		<>
			<div className="row space-between">
				<p className="muted">{t('replication.checkHint', { node: thisNodeId })}</p>
				<button className="primary" disabled={running} onClick={() => void run()}>
					{running ? t('replication.checking') : t('replication.check')}
				</button>
			</div>

			<ErrorText error={error} />

			{result && (
				<>
					<p>{t('replication.checkResult', { checked: result.checked, missing: result.items.length })}</p>
					{result.truncated && <p className="muted">{t('replication.checkTruncated', { limit: result.items.length })}</p>}
					{result.items.length === 0
						? <p className="success">{t('replication.checkNone')}</p>
						: (
							<div className="card">
								<table>
									<thead>
										<tr>
											<th>{t('replication.bucket')}</th>
											<th>{t('replication.key')}</th>
											<th>{t('replication.version')}</th>
											<th>{t('common.size')}</th>
										</tr>
									</thead>
									<tbody>
										{result.items.map((item) => (
											<tr key={`${item.bucket}|${item.key}|${item.versionId}|${item.isMultipartPart}`}>
												<td>{item.bucket}</td>
												<td className="ellipsis">{item.key}</td>
												<td>
													{item.versionId}
													{item.isMultipartPart && <span className="badge">{t('replication.part')}</span>}
												</td>
												<td>{formatSize(item.size)}</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						)}
				</>
			)}
		</>
	)
}
