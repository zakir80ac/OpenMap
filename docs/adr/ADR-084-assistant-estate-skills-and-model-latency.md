# ADR-084 — Assistant skills for end of support, vulnerabilities, warranties and CI records; rack power from PDUs; shorter model paths

Status: Accepted · Date: 2026-12-02 · Tracker: REQ-AI-007 · Amends: ADR-028, ADR-082 · Contracts: assistant 0.5.0, GraphQL 1.54.0

## Context

ADR-082 recorded a live audit of the assistant (130 questions in English and Arabic). Its fixes left these gaps open
(ADR-082 §7, "Not fixed here"):

- No skill answered questions about end of life, vulnerabilities or warranties. They went to the model's NL→Cypher,
  which cannot see the lifecycle catalogue, the asset register or a CVE's reach.
- "Show me X" and "what is X" went to the model's Cypher, although the CI record is one indexed read away.
- A rack's or a site's power read samples on the rack or the site itself. Power is sampled on PDUs, so the answer was
  "no samples".
- The model-backed paths took 5–20 s on the CPU profile.

Measured before this change on the compose stack's CPU profile (llama.cpp, Qwen2.5-Coder-1.5B, 4 slots, unified KV):

- The server already caches the system prompt as a prefix: the NL→Cypher prompt is 2,680 tokens and a warm call evaluates
  about 10 new prompt tokens in 0.1–0.25 s.
- The cost is generation, at 13–25 tokens a second. A query is 50–80 tokens, of which a third is the
  `x.tenantId = $tenantId AND x.validTo IS NULL` the model writes for every node.
- The pipeline adds that scope itself (`scopeToTenant`), and the limit too (`enforceLimit`).
- A rewording of a deterministic answer costs 4–10 s.

Two scale defects surfaced while answering these questions on the scale-1 tenant (550k CIs):

- `CiRepository.findByIds` and `relationshipsOfMany` bound every id of an `in` list. 61,895 software instances exceed
  Postgres's 32,767 bind variables, so `SoftwareService` (the Vulnerabilities screen's service) failed at scale 1.
- Once batched, the screen's vulnerability summary still loaded every instance and host as a record: 17–20 s.

## Decision

1. **Three intents and four skills** (assistant contract 0.5.0, `AssistantIntent` in GraphQL 1.54.0).
   - `end_of_life` → `lifecycle.support`.
     - It reads what the Lifecycle screen reads: `LifecycleService.releases` over `lifecycle_entries`, and
       `LifecycleService.hardware` over `asset_records.endOfLife`.
     - Without a name: the CIs in each state, the releases past end of support and those reaching it within
       `LIFECYCLE.endingDays`, and the hardware dates.
     - With a name: the CI's own release (a host's are the operating systems `installed_on` it) and its asset's date.
     - Release kinds come from the types the question names: OS for hosts and operating systems, hypervisor, network OS.
     - Hardware is read for hardware types or when no type is named.
     - "Already", "out of support" or "ended" asks for `ended`; "soon", "next" or "within" for `ending`.
   - `vulnerabilities` → `security.vulnerabilities`. It reads the Vulnerabilities screen's model (software
     `affected_by` vulnerability, hosts through `member_of`/`installed_on`), counted in Postgres
     (`SoftwareService.vulnerabilityCounts`, `affectedBy`).
     - Without a name: counts by severity, the exploited count (exploited in the wild or on the KEV list), and the worst
       first (CVSS, severity, hosts).
     - A severity or "exploited" in the question narrows the list.
     - A CVE id gives that CVE: the software it affects, the hosts running it, and the business services it reaches.
       The services come from the screen's own blast-radius walk (`servicesReached`, extracted from
       `SoftwareService.vulnerability`).
     - Another name gives the CVEs affecting that CI, with estate-wide host counts.
   - `warranty` → `assets.warranty`, over `asset_records.warranty`.
     - Covered, expired, ending within the named horizon (`horizonDaysOf`: "next 30 days", "within 6 months",
       "خلال 90 يوما", "this year"; `ASSETS.defaultWarrantyHorizonDays` otherwise), and assets without cover.
     - The nearest endings are listed, or the latest expiries for a question about expired ones.
     - With a name: that CI's warranty. A name a host and its hypervisor share settles on the CI that carries a warranty
       (`resolveNames` with a preference). It is asked back only when nothing tells the two apart.
   - `lookup` with a name → `cmdb.lookup`: the record without the model.
     - It gives the type, code, layer, lifecycle stage, live health (Memgraph), the attribute families the CI carries
       (`ASSISTANT.lookupAttributes`) and its relationship count.
     - "Show me", "what is", "tell me about" and the Arabic forms (`LOOKUP_TERMS`) make a named lookup confident, so
       the model is not asked to classify it.
     - An unmarked name ("What is AML Monitoring?") is found by `EntityResolver.namesIn` before the model is consulted.
     - A question naming a second type ("hosts in rack X") lists other CIs and stays with the graph query, which the
       skill delegates to.
2. **Reading fixes.**
   - The new markers come before `impact` and `history`: "hosts affected by CVE-…" is a vulnerability question, and
     "متى ينتهي دعم" (when does support end) an end-of-support one.
   - A type word inside a code-like name ("app" in `ryd-app-01`) is part of the name, not a second subject.
   - The three intents carry over in follow-ups ("and for network devices?").
3. **Container power.**
   - `metrics.latest` for `dcim.power.watts` keeps a rack, row, room, building or site as its subject
     (`POWER_CONTAINER_TYPES`).
   - The skill walks `located_in` down the facility tree to the PDUs (`SITE_FACILITY_CI_TYPES` and `pdu` only, never
     through the 40k hosts in racks), reads their latest samples in batches and sums them per container.
   - A named container answers with its sum and how many of its PDUs report. A type ranks its containers by that sum.
4. **Deterministic answers.**
   - Records, power, end of support, vulnerabilities, CVEs and warranties are never reworded by the model
     (`proseRequirements` null). They are dated lists, ids and sums with their counts.
   - A rewording dropped exactly those counts and dates in the audit, and cost 4–10 s.
   - A container's power offers no series chip: a series over a container is not summed.
5. **Shorter model paths.**
   - The NL→Cypher prompt teaches scope-free examples and rules. The model writes no tenant or validity filter and no
     LIMIT; `prepareCypher` adds all three as before, and the validator still rejects an unscoped query.
   - Every call carries `max_tokens`: `ASSISTANT.intentMaxTokens`, `cypherMaxTokens` and `proseMaxTokens`. A reply cut
     at the cap fails its parser, and the deterministic answer stands.
   - Asking the 1.5B model for compact, null-free verdict JSON made no difference (40–60 tokens either way), so the
     verdict path gains only the cap.
6. **Scale.**
   - `findByIds` and `relationshipsOfMany` read in batches of `CI_READS.idBatch` (10,000).
   - The assistant's vulnerability reads are aggregates.

## Consequences

- The evaluation set (T-143) gains 14 questions, 6 of them in Arabic. It passes 55 of 55 on the scale-1 tenant with the
  CPU model (`docs/evidence/assistant-eval.json`). Whole turns on that tenant:
  - end of support: 1.3–2.5 s;
  - vulnerabilities: 2.0–3.5 s, and 4.1 s for one CVE with its blast-radius walk, down from 17–20 s (and a failure
    before batching);
  - warranties: 0.6–0.8 s;
  - records: 0.7–1.1 s;
  - a rack's power: 0.6 s, and the racks ranked by power: 1.0 s.
  - A site's power is the sum of its PDUs: 1,854 of 1,854 report for the Riyadh primary data centre.
- `SoftwareService.vulnerabilityCounts` returns the screen's figures CVE for CVE (T-142 integration).
- The golden NL→Cypher set (T-113) still passes 12/12. Its 11 warm questions took 41.9 s together, down from 78.5 s
  (−47%). The median question went from 5.0 s to 2.4 s.
  - The first question after the prompt changes pays one cache miss for the new prefix (about 15 s).
- The Vulnerabilities screen's own summary (`vulnerabilitySummaries`) still loads records. It now works at scale 1,
  where it failed before, but takes the 17 s measured above. Moving it to `vulnerabilityCounts` is a follow-up for the
  screen's workstream.
- Not done here:
  - a container's power over a window (`metrics.series`) still reads samples on the container itself;
  - the model-backed paths that remain (NL→Cypher for open-ended lookups, English prose for counts and measurements)
    are bounded by the caps, not removed.
