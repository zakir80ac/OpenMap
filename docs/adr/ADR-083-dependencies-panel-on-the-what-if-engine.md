# ADR-083 — The Dependencies impact panel predicts through the What-if engine

Status: Accepted · Date: 2026-12-02 · Tracker: REQ-DEP-001, REQ-PERF-002 · Amends: ADR-082, ADR-019

## Context

ADR-082 rewrote what-if propagation: every component of a scenario's closure takes the state its dependencies give it
(alternatives such as `hosted_on`, power feeds and uplinks are down only when all are; a listening service degrades its
dependants at worst; a clustered database fails over; a failed database reaches its cluster). The What-if screen and the
assistant's "what happens if X fails" both ask `ImpactService.predict`.

The Dependencies screen's impact panel (`GraphQueryService.impact`, the `impact` GraphQL query, `ImpactPanel.tsx`) did
not. It predicted every node upstream of the focus CI down, a bidirectional walk "at risk", and the business services
through `BsmFactsService.predictServices`, which failed every upstream component at once. For the same root, the map
showed every service down where the What-if showed most of them degraded or spared. It was left alone in ADR-082
because of its budget: REQ-PERF-002, impact query p95 under 1 s on the 100k-node estate.

## Decision

1. **One model.** `GraphQueryService.impact` builds an unsaved scenario (`panelScenario`: the focus CI `failed`,
   redundancy honoured, the asked depth and time) and asks `ImpactService.predictStates`, the same path the What-if run
   and the assistant take. `simulateWithStates` returns the simulation and `predictedOf(ciId)`, the state the engine gives
   any component. `BsmFactsService.predictServices` and `predictNode` are removed.
   - **Upstream** (the default): the nodes are the engine's own closure, including what a failed database reaches
     through its cluster. The services are the simulation's, with the What-if's SLA arithmetic (budget left after the
     outage for a service predicted down).
   - **Both ways**: the walk is joined with the closure. A node off the closure does not depend on the root and is
     unaffected; a service the walk reaches only that way is listed as unaffected with its figures.
   - **Downstream**: the nodes are what the root depends on. A failure does not travel to them, so the engine is not
     asked; the root is down and the rest unaffected. A dependency cycle through the root is not shown this way; the
     upstream view shows it.
2. **The panel shows what changes.** The blast radius counts the services, applications and hosts the engine leaves
   down, degraded or at risk; the list holds those services; the services whose redundancy covers the loss are counted
   apart (`dependencies.panel.spared`), as on the What-if screen.
3. **The engine made cheaper.** On the scale estate the widest closure (a PDU feeding two core switches: 31,355 CIs,
   171,656 dependency edges) degrades every one of its nodes, so a lazy walk that stops at healthy nodes would visit them
   all anyway. The cost was in the dependency read and the work around it:
   - **Grouped, chunked reads** (`dependencyEdgeGroupsQueries`, `dependencyEdges`): one row per dependant with its
     dependencies collected, read in up to `GRAPH.dependencyReadParallelism` (8) id chunks of at least
     `GRAPH.dependencyReadChunk` (2,000) side by side. 1.0–1.1 s as one statement became 0.25–0.5 s.
   - **Each read starts only where it applies**: a service's parts from the business services, a group's members from
     the content groups. They used to start from all 31k ids.
   - **Health rides along**: each dependency carries its target's live health, so the dependencies outside the closure
     need no second read (it was an un-hinted `UNWIND … MATCH` over about 120k ids). The services and their model
     members are the only health read; the closure's own live health comes with the edges that point at it.
   - **The read runs while the service facts load.**
   - **The fixpoint skips unchanged components**: a pass re-evaluates a component only when one of its dependencies
     changed since it was last worked out. Same order, same result as full passes (checked on the widest closure with
     live health: no difference over 31,356 states).
   - A server-side filter of edges to healthy targets outside the closure was tried and rejected: Memgraph timed out
     testing membership against a 31k-entry list or map parameter.
4. **Bounded inline, the rest on request.** Even so, the widest closure takes 1.1–1.4 s in the API on its own and 3–5 s
   four at a time; with it among the budget's roots the impact query measured p95 3.1 s. So the impact query predicts
   inline only a closure of up to `GRAPH.impactPanelInlineMaxNodes` (5,000) CIs. A wider one comes back `deferred`: the
   closure is drawn, the root is down, every other node and service reads `at_risk` (a state the panel's `failed`
   condition never predicts, so it cannot be mistaken for a prediction), and the services carry their figures. The
   console then asks again with `predictWide: true` and replaces the result when the engine's states arrive, saying
   meanwhile that it is predicting them. The two requests answer the same question, so the panel never shows a state
   the What-if would contradict; it shows "not predicted yet" for a moment instead. REST `GET /cis/{id}/impact`, the
   vulnerability blast radius and the assistant always predict in full.

## Consequences

- The Dependencies map, the What-if screen and the assistant predict the same states for the same root. The API
  integration test (T-032) runs a saved What-if and the panel on one root and compares their services and affected
  applications; the e2e test (T-152) fails the AML database on the Dependencies screen and finds the three services the
  What-if test (T-122) finds down.
- GraphQL 1.53.0: `ImpactResult.deferred`, `impact(predictWide)`.
- REQ-PERF-002 is measured on the inline path (`pnpm --filter @openmap/perf impact-budget`, scale-1 tenant, 20 roots, the
  widest PDU among them, 8 virtual users, 60 s). The full prediction of the widest closure is the panel's second request;
  its time is recorded with the budget run in REQ-PERF-002's evidence, not held to the 1 s budget.
- The panel's query is heavier than the old walk for closures under the bound: the engine reads every dependency of the
  closure. That is the price of one model; the walk alone cannot say which services redundancy spares.
- The vulnerability blast radius (`SoftwareService.vulnerability`) walks through the same method, in full, so a host's
  exploit predicts what the What-if would for that host failing, at the engine's cost per host (up to
  `VULNERABILITY.maxBlastRadiusHosts`).
