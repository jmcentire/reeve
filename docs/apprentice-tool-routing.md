# Apprentice Tool Routing — Decomposition Pattern (#97)

This document answers a real architectural question: can apprentice learn tool selection and tool-argument generation, or does its single-shot `{skill, context} → {output}` protocol fundamentally preclude learning the receptionist's behavior?

**Answer: yes, apprentice can learn it, by decomposing the receptionist into sequential single-shot skill calls.** Tool selection and tool-argument generation are both learnable mappings; what apprentice doesn't natively support is multi-turn tool-use loops. The two concepts are different.

## Current shape (Claude tool-use loop)

`runReceptionist()` calls Claude with three tool definitions:
- `propose_email_reply` — args: `to`, `subject`, `body`, `reasoning`
- `propose_sms_reply` — args: `to`, `body`, `reasoning`
- `flag_for_human_review` — args: `reason`

Claude returns a `tool_use` block selecting one of the three with populated arguments. The receptionist persists the action with `action_type` matching the selected tool.

This is one Claude call but encodes two distinct decisions: **which tool** (a 3-way classification) and **what to put in it** (a per-tool generation task). Both are learnable behaviors.

## Decomposed shape (apprentice-trainable)

Two sequential apprentice skills replace the single Claude turn.

### Skill 1: `route_inbound_message` (new)

```yaml
- name: route_inbound_message
  description: |
    Reeve receptionist classifies an inbound customer message into one of the
    three response shapes the receptionist supports.
  inputs:
    - name: tenant_id
    - name: customer_id
    - name: inbound_from
    - name: inbound_subject  # email only
    - name: inbound_body
    - name: channel          # 'email' | 'sms' | 'voice'
    - name: recent_timeline
  outputs:
    - name: tool_name
      type: string
      enum: [propose_email_reply, propose_sms_reply, flag_for_human_review]
    - name: reasoning
      type: string
  outcomes:
    - operator_approved        # operator approved an action whose action_type matched tool_name
    - operator_overrode_route  # operator created an action of a different type (route was wrong)
    - operator_rejected        # operator rejected; route may or may not have been wrong
```

Labeled examples for training: every `action_proposed` event in the audit log carries the `action_type` the receptionist actually chose. The (input, action_type) pair is exactly the routing skill's labeled corpus, generated at zero additional cost.

### Skill 2: per-tool drafting skills

Already in `apprentice.conf.d/skill-package.yaml`:
- `send_email_reply` (a.k.a. `propose_email_reply`)
- `send_sms_reply` (a.k.a. `propose_sms_reply`)
- `flag_for_human_review`

These already get labeled examples from the operator's approve/edit decisions in the review queue. Apprentice already trains them independently per tenant.

### Orchestrator (TS code in `runReceptionist`)

```ts
async function runReceptionist(args) {
  // Step 1: routing decision
  const routing = await apprentice.run('route_inbound_message', {
    tenant_id, customer_id, inbound_from, inbound_subject, inbound_body,
    channel, recent_timeline
  });
  const toolName = routing.output.tool_name;

  // Step 2: per-tool drafting
  const drafted = await apprentice.run(toolName, {
    tenant_id, customer_id, inbound_from, inbound_body, recent_timeline,
    ...(channel === 'email' ? { inbound_subject } : {})
  });

  // Step 3: persist as action (existing path)
  return persistAction(args, toolName, drafted.output);
}
```

The receptionist becomes a thin orchestrator. Each apprentice call is a single-shot input→output that fits apprentice's protocol exactly.

## Why this is better than the Claude-tool-use approach for v1+

**Per-skill phase progression.** Today's tool-use loop is a single skill from apprentice's POV — confidence and phase apply to "the receptionist as a whole." Decomposed, routing and per-tool drafting graduate independently. The routing decision may hit Phase 3 long before email-drafting does, because routing is a bounded classification with cleaner labels.

**Routing failures are observable.** If apprentice consistently picks the wrong tool, that's a routing failure, distinguishable from a drafting failure. Today both flow through the same correlation metric and a regression in one obscures the other.

**Cheaper per-decision.** Two apprentice calls cost less than one Claude tool-use call once the routing skill graduates to Phase 3 — apprentice's local model serves it for ~free, leaving frontier-model budget for the drafting calls that actually need it.

**Independent fallback.** When apprentice is unreachable, the orchestrator falls back to the Claude tool-use loop (current path) for both decisions. When apprentice is reachable but only the routing skill is local-ready, the orchestrator routes via apprentice and drafts via Claude. Mixed-mode operation is cheap.

## What blocks shipping the refactor today

**Apprentice's per-tenant tracking caveat.** Reeve sends task names of the shape `${tenantId}:${skillName}` (`src/apprentice/types.ts` → `skillNameFor`). Apprentice's `ConfidenceEngine.record_comparison` rejects task IDs not in the static `tasks` registry from `apprentice.yaml`. Per-tenant names hit the warn-and-continue path; the failure is swallowed but per-tenant confidence trails silently fail.

This is the same caveat that affects today's `/v1/feedback` calls — well-documented in `apprentice.conf.d/README.md` and tracked in kindex watch `07cfd2dfd74d`. Adding `/v1/run` calls compounds it but doesn't make it worse.

**Two viable fixes (apprentice-side):**

1. **Pattern-based task registration.** Apprentice's registry accepts wildcards: `*:route_inbound_message`. Per-tenant names match the pattern, confidence aggregates per (tenant, skill). Cleanest from reeve's POV; minor change to apprentice's `TaskRegistry.get_task`.

2. **Tenant-as-context.** Reeve drops the `${tenantId}:` prefix. Apprentice's request body grows a `tenant_id` field. Confidence engine maintains a per-(skill, tenant) state map keyed by the tenant_id from the request rather than from the task_name. More invasive to apprentice but matches its existing per-`organization_id` field on `WOSEvent`.

Either works. Path 1 is mechanically smaller; path 2 is structurally cleaner. Both are apprentice repo changes — out of scope for reeve.

## What we ship today

- This doc, formalizing the architecture.
- The `route_inbound_message` skill registered in `apprentice.conf.d/skill-package.yaml` so apprentice's registry knows the schema. Reeve doesn't call it yet; the registration is forward-looking.
- A follow-up task for the receptionist refactor itself, gated on the per-tenant tracking fix landing in apprentice.

## What we don't ship today

- The receptionist refactor itself. Premature without the per-tenant fix; would silently produce no useful confidence data.
- An `ApprenticeTransport` shim for the existing tool-use path. Wrong abstraction — the right path is decomposition, not transport substitution.

## Follow-up checklist (when the per-tenant fix lands)

1. Reeve: build `runReceptionistViaApprentice` as a parallel implementation behind `REEVE_RECEPTIONIST_VIA_APPRENTICE=1`.
2. Reeve: route a small percentage of inbound messages through the new path, measure routing accuracy + drafting quality vs. Claude tool-use baseline.
3. Apprentice: confirm per-tenant confidence accumulates correctly under real load.
4. Reeve: ramp percentage as confidence builds; cut Claude tool-use loop when apprentice path proves equivalent or better.
5. Operator dashboard: surface per-skill phase progression so operators see when each skill graduates from shadow to autonomous.

## Cross-references

- `apprentice.conf.d/skill-package.yaml` — registered skill schemas
- `apprentice.conf.d/README.md` — per-tenant tracking caveat documented
- `src/apprentice/types.ts` → `skillNameFor` — current per-tenant naming
- `src/agents/receptionist.ts` → `runReceptionist` — the function to refactor
- kindex watch `07cfd2dfd74d` — per-tenant tracking issue
- kindex decision `5646d1a7d480` — Exemplar integration plans
