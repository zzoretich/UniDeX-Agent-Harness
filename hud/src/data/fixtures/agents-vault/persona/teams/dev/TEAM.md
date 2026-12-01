---
type: team
id: dev
name: Dev
lead: lead
gates: [discuss, ship]
notify: [gate, blocker]
budget: {mode: per-phase, default: 10}
updated: 2026-11-27
members:
  - id: lead
    name: Lead
    role: Team lead
    agent: dev-lead
    provider: claude
    model: inherit
    effort: inherit
    stage: [all]
    skills: []
    voice: ''
    paused: false
  - id: builder
    name: Builder
    role: Builds the work
    agent: dev-builder
    provider: claude
    model: inherit
    effort: high
    stage: [discuss, plan, execute]
    skills: []
    voice: ''
    paused: false
---

# Dev team

A team led by an agent, not the Chief of Staff: the Agents list folds it under its name, lead first.
