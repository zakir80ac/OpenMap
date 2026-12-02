# ADR-082 — What-if propagation: every component takes the state its dependencies give it; the assistant audit

Status: Accepted · Date: 2026-12-02 · Tracker: REQ-BSM-003, REQ-BSM-004, REQ-AI-004, REQ-AI-007 · Amends: ADR-019, ADR-028, ADR-047

## Context

Syed reported that what-if scenarios gave wrong results and that the assistant's suggestions on the What-if screen were
flawed. An audit against the estate found these defects:

- **A failed database reached nothing.** A database is joined to its cluster by `member_of`, which the impact closure
  does not traverse. So failing `aml_aml` predicted no affected service at all.
- **With redundancy honoured, only the failed components changed state.** Everything between them and the services
  kept its live health, mostly `unknown`, and `unknown` mapped to "degraded". The result:
  - an application whose only database cluster failed was predicted degraded, not down;
  - a service reached through any path at all was predicted degraded.
- **Observed traffic counted as a hard need.** Discovery records thousands of `depends_on` edges from hosts to the
  listening services they talk to: DNS, the monitoring server's agent port, a database listener. Losing one of these
  took the whole host, and everything on it, down.
- **A clustered database counted as living on one node.** The database was discovered on the node where it was
  primary. Losing that node failed the database, even though the cluster runs it on its other node.
- **Display defects:**
  - "0 users" and "None per hour" appeared when no affected service records its users or revenue;
  - services predicted to keep running were listed under "Affected services";
  - "applications affected" counted every application reached, whether affected or not.
- **The accuracy measure had two flaws:**
  - incidents that hit no service and for which the model predicted none counted as exact predictions. On the
    synthetic estate these are 40 readiness incidents, and the table showed them as rows of "None";
  - validations were never re-measured, so changing the model left the old model's accuracy on screen.
- **The assistant read the wrong thing.** The What-if screen asked it a free-text question. The assistant read the
  quoted condition ("Failed") as the name of a CI and answered "I could not find an item named Failed. Did you mean
  one of these?" with no choices.

## Decision

1. **Closure.**
   - The engine walks from every failed component, as before.
   - It also walks from the cluster of a failed database (`GRAPH.impactContentMemberTypes` → `impactContentGroupTypes`
     over `impactContentEdgeType`), and the path starts at the database.
   - `scenarioClosure` does this walk once; the API reuses its result.
2. **States** (`apps/bsm-engine/src/core/scenario-states.ts`, pure).
   - Every component of the closure takes the state its dependencies give it. The dependencies are read in one pass:
     `dependencyEdgesQueries`, three index-hinted reads of `from`, `to`, `type` and `toType`.
   - **Alternatives.** Several targets of a type in `GRAPH.impactRedundantEdgeTypes` (hosted_on, runs_on, power, cooling,
     uplinks, cabling) are alternatives: down only when every target is down, degraded while any is.
   - **Everything else is needed:** `depends_on`, `backed_by`, a container's parts and a cluster's databases.
   - **Observed connections.** A dependency on a target in `GRAPH.impactObservedTargetTypes` (a listening service)
     makes the dependant degraded at worst, never down.
   - **Clustered databases.** A member of a content group may run on any of its group's hosts: its own `hosted_on` and
     `runs_on` targets are joined by the group's.
   - **Outside the closure.** A dependency the scenario does not reach keeps its live state when that is down or
     degraded, and otherwise counts as serving. The API reads the live state of these targets (`loadHealth`), so a
     cluster whose other node is already down is predicted down.
   - States are iterated to a fixed point, so cycles settle.
   - With redundancy not honoured, every reached component takes the condition, as before.
3. **Services.**
   - A service with a redundancy model takes its groups' state over those component states.
   - Any dependency the model leaves out is needed on its own.
   - A service without a model takes the state its dependencies give it.
   - `unknown` no longer appears in a prediction.
4. **Totals.**
   - Revenue at risk comes only from services predicted down (all of it) or degraded (`BSM.degradedRevenueFactor`), in
     one currency.
   - The applications counted as affected are those left down or degraded; under an at-risk condition, every one
     reached.
   - The console says "Not recorded" rather than 0 or "None" when no affected service records users or revenue, and
     lists only services that change state. It counts the spared ones.
   - Every CI on a propagation path is named (`ImpactSimulation.pathCis`). Before, a host, VM or cluster in a chain
     showed as its id.
   - Recommendations carry their kind (`runbook`, `recover`, `redundancy`) and subject, so the console words them in
     the reader's language. The runbook's steps and a service's recovery procedure stay as their owners wrote them.
   - Redundancy is advised for a service none of whose groups has a member to spare, which is the case that needs it.
     Before, it was advised only for a service with no groups at all.
5. **Accuracy** (amends ADR-047).
   - `impact_validations.modelVersion` records the model (`IMPACT.modelVersion`, now 2). A validation by an older
     model is pending again, so the sweep re-measures every incident after a model change.
   - Incidents that neither hit nor were predicted to hit any business service are counted apart, as
     `ImpactAccuracy.withoutServiceImpact`. They are left out of `validated`, `meanAccuracy`, `exact` and `recent`.
6. **Assistant briefing** (REQ-AI-004).
   - `askAssistant` takes an optional `simulationId`. With it, the answer is the `scenario` intent's `impact.scenario`
     skill: a deterministic briefing on the saved simulation. It reads the simulation and does not run one.
   - The briefing contains:
     - the failed component to restore first: the one with the most services down, then the best tier, then the most
       degraded;
     - each failed component with the services it reaches;
     - the components that two or more services fail through (the shared cause);
     - the attached runbook;
     - how many services are spared.
   - The model does not reword it, because a rewording may lose the order.
   - States are worded through `impact.predicted.*`, never as raw enum values. That also fixes the Arabic impact
     answers.

7. **The assistant audit** (REQ-AI-007). A read-only audit asked the live assistant 130 questions in English and
   Arabic and checked the answers against Postgres, Memgraph and ClickHouse. These defects are fixed:
   - A grouping value that is not set ("no site") no longer breaks the turn with a GraphQL error. It is a group named
     "(not set)" (`assistant.answer.notSet`).
   - **Dependency direction.** "Which services depend on X" walks upstream. "What does X depend on" walks downstream.
     A dependency verb counts as downstream only at the end of the question. "rely on" is an impact marker.
   - **Open incidents.** "Which incidents are open?" lists every open incident. It now includes those that name no
     service, such as a site's DR readiness.
   - **Incident windows.** A window the question names ("resolved last week") filters the incidents. The count is the
     total, not the rows shown.
   - **Prose rewording.** The model rewords only answers whose summaries allow it (`proseRequirements`). Breakdowns,
     series, rows, impact lists, health and briefings stay as composed. A rewording must keep the subject noun and every
     name listed; otherwise the composed text stands.
   - **Unmarked names.** A name the question does not mark ("availability of Mobile Banking", "what does Card Issuing
     depend on") is found among the tenant's CI names and display names. Word runs of `ASSISTANT.nameRunMinWords` to
     `nameRunMaxWords` are matched through the lower-case indexes of migration 0056, before the question is read as a
     follow-up.
     - An address or prefix is a name.
     - "What happens if X fails" is an impact question.
     - "Hosts affected by vulnerabilities" is not.
   - **Clarifications.** "Did you mean one of these?" appears only with choices. Without any, the answer says that
     nothing matched (`assistant.clarify.noMatchNone`). Choosing an option replaces the name whatever case it was
     typed in.
   - **Follow-up chips.** A chip is offered only when the subject supports it: "per site", operating system and memory
     for hosts and VMs; CPU where a CPU measurement exists. A grouping the type does not carry is said as such
     (`missingAttribute`), never answered with a plain count. A health word makes a question stand alone rather than
     a follow-up.
   - **Health.** The new `health` intent and skill answer from the live graph health, the state the Services screen
     shows. This covers "Is SWIFT Payments healthy?", "Which business services are down?" and "How many hosts are
     down?". Before, these were answered as availability or through the model's Cypher.
   - **Rankings.** "Which PDUs power the most hosts", "which subnets hold the most IP addresses" and "which racks hold
     the most hosts" count the second type per the first and list the groups holding the most. Two of these are
     examples the screen offers. Before, "power" was read as a measurement, and the others went to the model's Cypher.
   - **Types.**
     - Load balancers, database clusters, DNS records, rooms and rack rows have type terms.
     - Measurements are read on the text with the type terms masked, so "load balancers" is not the "load" metric.
     - Every CI type has an answer label in both locales.
   - **Arabic.**
     - "أعلى 5" is read after normalisation.
     - A term with the article matches after a clitic that absorbs it ("للمعالج").
     - Incident severities and states, predicted states and health states are worded through the catalogue.
     - A failed step says so in the answer's language, with the technical reason left to the evidence.
     - An empty series no longer reads "for 0 PDUs".

   Not fixed here, and recorded as follow-ups:
   - name lookups ("show me X") still go to the model's Cypher;
   - questions about end of life, vulnerabilities and warranties have no skill;
   - a rack's or site's power is not the sum of its PDUs;
   - the model-backed paths take seconds on the CPU profile.

## Consequences

- The model now makes these predictions on the synthetic estate:
  - one AML database node failing degrades ATM Network, Mobile Banking and Money Markets;
  - both nodes failing, or the `aml_aml` database itself, takes them down.
  
  Before, the first case predicted degraded for every reached service, and the last predicted nothing.
- A component that many applications declare they need still reaches many services: every application component
  `depends_on` the monitoring service, for example. These services come out degraded, not down, when one of the
  service's two nodes fails. That is the graph's statement; the path shows it, and the briefing names it as the shared
  cause.
- The dependency read went from 2.4 s to 0.23 s on a 3,944-node closure. A hint-free `UNION` or an `IN` filter lets
  the planner scan the tenant.
- Contracts:
  - GraphQL 1.52.0: `ImpactAccuracy.withoutServiceImpact`, `AssistantIntent.scenario`, `askAssistant(simulationId)`;
  - assistant 0.4.0: intent `scenario`, skill `impact.scenario`;
  - Postgres migrations 0055 (`impact_validations.modelVersion`) and 0056 (case-insensitive CI name indexes);
  - assistant 0.4.0 also adds the `health` intent and skill (GraphQL `AssistantIntent.health`).
