/**
 * RoutingPanel — router decisions + why[] (v1) and governance (v2).
 *
 * v1 data comes from arth-router's OTEL spans (already in the local DB);
 * v2 (budgets, pool burn-pace, kill-tests) is fetched live from the router's
 * /usage/summary when ARTH_ROUTER_URL is set. The panel renders nothing when
 * there are no decisions AND no governance — router absent means invisible.
 */

import {
  getRouterDecisions,
  getRouterGovernance,
  type RouterDecision,
} from "@/lib/queries-routing";

function DecisionRow({ d }: { d: RouterDecision }) {
  return (
    <li className="text-xs text-zinc-400">
      <details>
        <summary className="cursor-pointer list-none flex items-center gap-2">
          <span
            className={`inline-block w-1.5 h-1.5 rounded-full ${d.denied ? "bg-red-500" : "bg-emerald-500"}`}
          />
          <span className="text-zinc-200 font-mono">
            {d.denied ? "denied" : d.llm}
          </span>
          {d.harness ? <span className="text-zinc-500">via {d.harness}</span> : null}
          {d.estimatedCostUsd != null ? (
            <span className="text-zinc-500">~${d.estimatedCostUsd.toFixed(3)}</span>
          ) : null}
          {d.taskType ? (
            <span className="text-[10px] uppercase tracking-wide text-zinc-600">
              {d.taskType}
            </span>
          ) : null}
          {d.at ? (
            <span className="ml-auto text-[10px] text-zinc-600">
              {d.at.toLocaleTimeString()}
            </span>
          ) : null}
        </summary>
        {d.why.length > 0 ? (
          <ul className="mt-1 ml-4 space-y-0.5">
            {d.why.map((w, i) => (
              <li key={i} className="text-[11px] text-zinc-500">
                · {w}
              </li>
            ))}
          </ul>
        ) : null}
      </details>
    </li>
  );
}

export async function RoutingPanel({ projectId }: { projectId: string }) {
  const [decisions, governance] = await Promise.all([
    getRouterDecisions(projectId),
    getRouterGovernance(),
  ]);
  if (decisions.length === 0 && !governance) return null;

  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4 space-y-4">
      <h2 className="text-sm font-semibold text-zinc-200">Routing</h2>

      {decisions.length > 0 ? (
        <ul className="space-y-1.5">
          {decisions.map((d, i) => (
            <DecisionRow key={d.decisionId || i} d={d} />
          ))}
        </ul>
      ) : (
        <p className="text-xs text-zinc-500">No routing decisions yet.</p>
      )}

      {governance ? (
        <div className="border-t border-zinc-800 pt-3 space-y-2">
          <div className="text-[11px] uppercase tracking-wide text-zinc-500">
            Governance
          </div>
          <div className="text-xs text-zinc-400">
            {governance.decisions} decisions · {governance.denials} denials · $
            {governance.totalActualCostUsd.toFixed(2)} actual
          </div>
          {governance.pools.map((p) => (
            <div key={p.id} className="text-xs text-zinc-400">
              <span className="font-mono text-zinc-300">{p.id}</span>{" "}
              <span
                className={
                  p.state === "exhausted" || p.state === "tight"
                    ? "text-amber-400"
                    : "text-emerald-400"
                }
              >
                {p.state}
              </span>
              <span className="ml-2 text-zinc-600">{p.rationale}</span>
            </div>
          ))}
          {governance.killTests ? (
            <div className="text-[11px] text-zinc-500">
              kill-tests: override{" "}
              <span
                className={
                  governance.killTests.overrideRate.breached
                    ? "text-red-400"
                    : "text-zinc-400"
                }
              >
                {governance.killTests.overrideRate.value ?? "—"}
              </span>{" "}
              (≤{governance.killTests.overrideRate.threshold}) · bias{" "}
              <span
                className={
                  governance.killTests.estimateBias.breached
                    ? "text-red-400"
                    : "text-zinc-400"
                }
              >
                {governance.killTests.estimateBias.value ?? "—"}
              </span>{" "}
              (≤{governance.killTests.estimateBias.threshold})
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
