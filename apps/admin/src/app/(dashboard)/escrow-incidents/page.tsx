import { db } from "@/lib/db";
import { getEscrowIncidents, getRecordedPenaltyBalances } from "@/lib/queries";

export default async function EscrowIncidentsPage({ searchParams }: { searchParams: Promise<{ subSolver?: string }> }) {
 const { subSolver } = await searchParams;
 const [incidents, balances] = await Promise.all([getEscrowIncidents(db, subSolver), getRecordedPenaltyBalances(db, subSolver)]);
 return <div className="space-y-6">
  <h1 className="text-[13px] font-semibold text-ink">Escrow incidents</h1>
  <p className="text-sm text-muted">Recorded collection shortfalls and operator failures. Pause responses are historical confirmations. Unpause is manual; bidding continues under normal collateral checks.</p>
  <form className="flex gap-3"><label className="text-sm">Sub-solver <input name="subSolver" defaultValue={subSolver} className="border border-line rounded px-2 py-1" /></label><button type="submit" className="text-sm text-accent">Filter</button></form>
  <h2 className="text-sm font-semibold">Recorded pending penalties</h2>
  <table className="w-full text-left text-xs"><thead><tr><th>Sub-solver</th><th>Pending (native-token wei)</th><th>Sources</th></tr></thead><tbody>
   {balances.map((balance) => <tr key={balance.subSolver} className="border-t border-line"><td className="font-mono py-3">{balance.subSolver}</td><td>{balance.amount}</td><td>{balance.sources}</td></tr>)}
  </tbody></table>
  <h2 className="text-sm font-semibold">Incident history</h2>
  <table className="w-full text-left text-xs"><thead><tr><th>Time</th><th>Sub-solver</th><th>Incident</th><th>Response</th><th>Evidence</th></tr></thead><tbody>
   {incidents.map((incident) => <tr key={incident.id} className="border-t border-line align-top">
    <td className="py-3">{incident.createdAt.toISOString()}</td><td className="font-mono break-all">{incident.subSolver}</td>
    <td>{incident.kind}<br />Operation {incident.operationId}</td><td>{incident.status}{incident.pauseOperationId !== null && <><br />Pause operation {incident.pauseOperationId}</>}</td>
    <td><details><summary>Show amounts and transaction</summary><pre className="whitespace-pre-wrap break-all">{JSON.stringify(incident.details, null, 2)}</pre></details></td>
   </tr>)}
  </tbody></table>
  {!incidents.length && <p className="text-sm text-muted">No recorded incidents.</p>}
 </div>;
}
